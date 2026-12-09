use super::*;
use crate::messages::unread::snapshot_gc;
use crate::test_support::{Blocked, Count, poll_until, wait_blocked};
use std::time::Duration;
use tokio::sync::oneshot;

async fn attach(
    tx: &mut PgConnection,
    f: &Shared,
    frontier: i64,
    snapshot: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO channel_read_positions
        (organization_id,channel_id,member_id,membership_revision,initial_seq,read_seq,snapshot_id,snapshot_has_own)
        VALUES ($1,$2,$3,0,$4,$4,$5,false)",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(f.viewer)
    .bind(frontier)
    .bind(snapshot)
    .execute(tx)
    .await?;
    Ok(())
}

#[fukulow_test::test]
async fn snapshot_gc_preserves_live_and_replacement_references(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let (frontier, old, _) = f.pointer(&pool, f.viewer).await.unwrap();
    let cursor = (f.channel, frontier, old);

    // A committed live reference pins the header, even if its row is locked.
    let mut live = scoped(&pool, f.org).await;
    sqlx::query("SELECT 1 FROM channel_read_positions WHERE (organization_id,channel_id,member_id)=($1,$2,$3) FOR UPDATE")
        .bind(f.org).bind(f.channel).bind(f.viewer).execute(&mut *live).await.unwrap();
    snapshot_gc::batch(&f.runtime, f.org, None).await.unwrap();
    assert_eq!(header(&pool, &f, old).await, Some(false));
    live.rollback().await.unwrap();

    let mut loss = scoped(&f.runtime, f.org).await;
    visibility(&mut loss, f.org, f.channel, false).await;
    assert_eq!(
        snapshot_gc::batch(&f.runtime, f.org, None).await.unwrap(),
        None
    );
    loss.rollback().await.unwrap();
    assert_eq!(f.pointer(&pool, f.viewer).await.unwrap().1, old);
    f.set_visibility(false).await;

    // Simulate an uncommitted owner reference. Its FK key-share lock forces
    // SKIP LOCKED even though the candidate is invisible to the reference query.
    let mut pending = scoped(&pool, f.org).await;
    attach(&mut pending, &f, frontier, old).await.unwrap();
    assert_eq!(
        snapshot_gc::batch(&f.runtime, f.org, None).await.unwrap(),
        Some(cursor)
    );
    assert_eq!(header(&pool, &f, old).await, Some(false));
    pending.rollback().await.unwrap();

    f.set_visibility(true).await;
    let next = f.pointer(&pool, f.viewer).await.unwrap();
    assert_eq!(next.0, frontier);
    assert_ne!(next.1, old);

    let (one, two) = tokio::join!(
        snapshot_gc::batch(&f.runtime, f.org, None),
        snapshot_gc::batch(&f.runtime, f.org, None),
    );
    assert!(one.unwrap().is_some() || two.unwrap().is_some());
    assert_eq!(header(&pool, &f, old).await, None);
    snapshot_gc::batch(&f.runtime, f.org, Some(cursor))
        .await
        .unwrap();
    assert_eq!(header(&pool, &f, next.1).await, Some(false));
    assert_eq!(f.pointer(&pool, f.viewer).await.unwrap(), next);
    f.counts_check(&pool).await;
}

async fn header(pool: &PgPool, f: &Shared, id: Uuid) -> Option<bool> {
    sqlx::query_scalar("SELECT retired_at IS NOT NULL FROM unread_snapshots WHERE (organization_id,channel_id,snapshot_id)=($1,$2,$3)")
        .bind(f.org).bind(f.channel).bind(id).fetch_optional(pool).await.unwrap()
}

#[fukulow_test::test]
async fn snapshot_gc_retires_in_bounded_chunks(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    sqlx::query(
        "INSERT INTO topics(organization_id,channel_id,id,name,message_count)
        SELECT $1,$2,gen_random_uuid(),'Empty '||n,0 FROM generate_series(1,4097) n",
    )
    .bind(f.org)
    .bind(f.channel)
    .execute(&pool)
    .await
    .unwrap();
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let (frontier, old, _) = f.pointer(&pool, f.viewer).await.unwrap();
    f.set_visibility(false).await;

    let mut gc = scoped(&pool, f.org).await;
    let gc_pid = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gc)
        .await
        .unwrap();
    sqlx::query("SELECT * FROM public.unread_snapshot_gc($1,NULL,NULL,NULL)")
        .bind(f.org)
        .execute(&mut *gc)
        .await
        .unwrap();
    let mut pending = scoped(&pool, f.org).await;
    let (rejected, ()) = tokio::join!(attach(&mut pending, &f, frontier, old), async {
        // The insert sees the old header but must wait for GC before attaching.
        wait_blocked(
            &pool,
            Blocked::LockQueryBehind("%INSERT INTO channel_read_positions%", gc_pid),
            Count::Exactly(1),
            Duration::from_secs(5),
        )
        .await;
        gc.commit().await.unwrap();
    });
    assert_eq!(
        rejected
            .unwrap_err()
            .as_database_error()
            .unwrap()
            .code()
            .as_deref(),
        Some("23514")
    );
    pending.rollback().await.unwrap();

    assert_eq!(header(&pool, &f, old).await, Some(true));
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM unread_snapshot_totals WHERE organization_id=$1")
            .bind(f.org)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, 1);
    snapshot_gc::batch(&f.runtime, f.org, None).await.unwrap();
    assert_eq!(header(&pool, &f, old).await, None);
}

#[fukulow_test::test]
async fn snapshot_gc_worker_counts_checkouts_and_cancels_blocked_batch(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;

    let mut holder = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE channel_read_positions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let (cancel, cancelled) = oneshot::channel();
    let ((), count) = crate::database::test_acquisitions(async {
        let worker = tokio::spawn(crate::database::test_inherit_acquisitions(
            snapshot_gc::run(f.runtime.clone(), async { cancelled.await.unwrap() }),
        ));
        wait_blocked(
            &pool,
            Blocked::LockQuery("SELECT * FROM public.unread_snapshot_gc(%"),
            Count::Exactly(1),
            Duration::from_secs(5),
        )
        .await;
        cancel.send(()).unwrap();
        tokio::time::timeout(Duration::from_millis(500), worker)
            .await
            .unwrap()
            .unwrap();
    })
    .await;
    assert_eq!(
        count, 2,
        "one measured checkout for discovery and one for the batch"
    );
    holder.rollback().await.unwrap();
}

#[fukulow_test::test]
async fn snapshot_gc_worker_drains_disabled_organization_after_conversion(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let (_, snapshot, _) = f.pointer(&pool, f.viewer).await.unwrap();
    switch(&pool, f.org, false).await;

    snapshot_gc::batch(&f.runtime, f.org, None).await.unwrap();
    assert_eq!(header(&pool, &f, snapshot).await, Some(false));
    for member in std::iter::once(f.viewer).chain(f.cohort.iter().copied()) {
        let mut tx = scoped(&pool, f.org).await;
        let converted: bool = sqlx::query_scalar("SELECT unread_snapshot_convert($1,$2,$3)")
            .bind(f.org)
            .bind(f.channel)
            .bind(member)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(converted);
        tx.commit().await.unwrap();
    }
    assert_eq!(header(&pool, &f, snapshot).await, Some(false));
    let (cancel, cancelled) = oneshot::channel();
    tokio::join!(
        snapshot_gc::run(f.runtime.clone(), async { cancelled.await.unwrap() }),
        async {
            poll_until(Duration::from_secs(5), async || {
                header(&pool, &f, snapshot).await.is_none().then_some(())
            })
            .await
            .unwrap();
            cancel.send(()).unwrap();
        }
    );
    assert!(
        physical(&pool, f.org).await.as_array().unwrap()[2..]
            .iter()
            .all(Value::is_null)
    );
    f.counts_check(&pool).await;
}

#[fukulow_test::test]
async fn snapshot_positions_survive_binary_copy_restore_and_grant_reapply(pool: PgPool) {
    use futures_util::TryStreamExt;

    let f = Shared::private(&pool, 100).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    let topic = f.reader_post(Some("Shared")).await;
    roles::revoke(&pool, f.org, f.channel, f.viewer).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    f.post(Some("Shared")).await;
    f.mark(Some(&topic), 2).await;
    let before = physical(&pool, f.org).await;

    // Copy the five related tables in one transaction. FK order matters on restore.
    let tables = [
        "unread_snapshots",
        "unread_snapshot_totals",
        "unread_snapshot_own",
        "channel_read_positions",
        "topic_read_positions",
    ];
    let mut restore = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *restore)
        .await
        .unwrap();
    let mut copies = Vec::new();
    for name in tables {
        let rows = restore
            .copy_out_raw(&format!("COPY {name} TO STDOUT (FORMAT binary)"))
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        copies.push(rows);
    }
    for name in tables.into_iter().rev() {
        sqlx::query(&format!("DELETE FROM {name} WHERE organization_id=$1"))
            .bind(f.org)
            .execute(&mut *restore)
            .await
            .unwrap();
    }
    for (name, rows) in tables.into_iter().zip(copies) {
        let mut copy = restore
            .copy_in_raw(&format!("COPY {name} FROM STDIN (FORMAT binary)"))
            .await
            .unwrap();
        for row in rows {
            copy.send(row).await.unwrap();
        }
        copy.finish().await.unwrap();
    }
    restore.commit().await.unwrap();
    sqlx::raw_sql(
        &include_str!("../../../../../../deploy/db-grants.sql")
            .replace("fukulow_app", "fukulow_sqlx_test_app"),
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(physical(&pool, f.org).await, before);
    assert_eq!(f.list().await["unread_count"], 0);
    f.counts_check(&pool).await;
}
