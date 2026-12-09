use super::*;
use crate::messages::{topics::projection::page_sql_in_direction, unread::LIST_COUNTS_SQL};

#[fukulow_test::test(migrations = false)]
async fn snapshot_upgrade_and_default_off_preserve_eager_row_bytes(pool: PgPool) {
    let mut legacy = sqlx::migrate!();
    legacy
        .migrations
        .to_mut()
        .retain(|m| m.version < 202612090001);
    legacy.run(&pool).await.unwrap();
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Topic")).await;
    let topic_id = topic["topic_id"].as_str().unwrap().parse::<Uuid>().unwrap();
    sqlx::query(
        "INSERT INTO topic_read_positions(organization_id,channel_id,member_id,topic_id,read_seq)
        VALUES ($1,$2,$3,$4,1)",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(f.owner)
    .bind(topic_id)
    .execute(&pool)
    .await
    .unwrap();
    f.post(None).await;
    let existing = eager_bytes(&pool, f.org).await;
    let mut before = scoped(&f.runtime, f.org).await;
    visibility(&mut before, f.org, f.channel, true).await;
    let expected = eager_bytes(&mut *before, f.org).await;
    before.rollback().await.unwrap();

    f.runtime.close().await;
    sqlx::migrate!().run(&pool).await.unwrap();
    assert_eq!(eager_bytes(&pool, f.org).await, existing);
    let app = crate::test_app_pool(pool.clone()).await;
    let mut after = scoped(&app, f.org).await;
    visibility(&mut after, f.org, f.channel, true).await;
    assert_eq!(eager_bytes(&mut *after, f.org).await, expected);
    let rows = physical(&mut *after, f.org).await;
    assert!(rows.as_array().unwrap()[2..].iter().all(Value::is_null));
    after.commit().await.unwrap();
}

async fn eager_bytes<'e>(tx: impl sqlx::PgExecutor<'e>, org: Uuid) -> Vec<Vec<u8>> {
    sqlx::query_scalar(
        "SELECT record_send(ROW(organization_id,channel_id,member_id,membership_revision,initial_seq,
                                read_seq,read_ordinal,read_own_ordinal))
         FROM channel_read_positions WHERE organization_id=$1
         UNION ALL
         SELECT record_send(ROW(organization_id,channel_id,member_id,topic_id,read_seq,read_ordinal,read_own_ordinal))
         FROM topic_read_positions WHERE organization_id=$1 ORDER BY 1",
    )
    .bind(org).fetch_all(tx).await.unwrap()
}

#[fukulow_test::test]
async fn snapshot_routes_at_member_and_stored_own_density_thresholds(pool: PgPool) {
    for (admitted, own_pairs, expect_shared) in [(99, 0, false), (100, 5, true), (100, 6, false)] {
        let f = Shared::private(&pool, admitted).await;
        f.post(Some("Topic")).await;
        for author in &f.cohort[..own_pairs] {
            historical_post(&pool, f.org, *author, f.channel, Some("Topic")).await;
        }
        switch(&pool, f.org, true).await;
        f.set_visibility(true).await;
        assert_eq!(f.pointer(&pool, f.viewer).await.is_some(), expect_shared);
        for author in &f.cohort[..own_pairs] {
            assert_eq!(
                f.pointer(&pool, *author).await.map(|p| p.2),
                expect_shared.then_some(true)
            );
        }
        let expected_own: i64 = if expect_shared { 5 } else { 0 };
        let own: i64 =
            sqlx::query_scalar("SELECT count(*) FROM unread_snapshot_own WHERE organization_id=$1")
                .bind(f.org)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(own, expected_own);
        f.counts_check(&pool).await;
    }
}

#[fukulow_test::test]
async fn lagging_counter_routes_to_exact_eager_baseline(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Topic")).await;
    historical_post(&pool, f.org, f.viewer, f.channel, Some("Topic")).await;
    sqlx::query(
        "UPDATE channel_message_sequences SET seq=1 WHERE (organization_id,channel_id)=($1,$2)",
    )
    .bind(f.org)
    .bind(f.channel)
    .execute(&pool)
    .await
    .unwrap();
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    let baseline: (i64, i64, i64) = sqlx::query_as(
        "SELECT read_seq,read_ordinal,read_own_ordinal FROM topic_read_positions
         WHERE (organization_id,channel_id,member_id)=($1,$2,$3)",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(f.viewer)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(baseline, (1, 1, 0));
}

async fn effective(t: &mut PgConnection, f: &Shared) -> Value {
    sqlx::query_scalar(
        "SELECT jsonb_build_array(
           (SELECT jsonb_agg(to_jsonb(p) - 'snapshot_id' - 'snapshot_has_own' ORDER BY p.channel_id,p.member_id)
            FROM channel_read_positions p WHERE p.organization_id=$1 AND p.member_id=$2),
           (SELECT jsonb_agg(jsonb_build_array(t.id,COALESCE(r.read_seq,p.initial_seq),
                    COALESCE(r.read_ordinal,s.total_ordinal,0),COALESCE(r.read_own_ordinal,a.own_ordinal,0))
                    ORDER BY t.channel_id,t.id)
            FROM channel_read_positions p JOIN topics t USING (organization_id,channel_id)
            LEFT JOIN topic_read_positions r ON (r.organization_id,r.channel_id,r.member_id,r.topic_id)
                 =(p.organization_id,p.channel_id,p.member_id,t.id)
            LEFT JOIN unread_snapshot_totals s ON (s.organization_id,s.channel_id,s.frontier,s.snapshot_id,s.topic_id)
                 =(p.organization_id,p.channel_id,p.initial_seq,p.snapshot_id,t.id)
            LEFT JOIN unread_snapshot_own a ON (a.organization_id,a.channel_id,a.frontier,a.snapshot_id,a.topic_id,a.member_id)
                 =(s.organization_id,s.channel_id,s.frontier,s.snapshot_id,s.topic_id,p.member_id)
            WHERE p.organization_id=$1 AND p.member_id=$2))"
    ).bind(f.org).bind(f.viewer).fetch_one(t).await.unwrap()
}

async fn reads(
    tx: &mut PgConnection,
    f: &Shared,
    legacy_channel: Uuid,
    tip: i64,
    floor: i64,
) -> Vec<Value> {
    let mut result: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(r) FROM ({LIST_COUNTS_SQL}) r ORDER BY r.channel_id"
    ))
    .bind(f.org)
    .bind(f.viewer)
    .bind(0_i64)
    .bind([legacy_channel, f.channel].as_slice())
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    for w in [tip, floor] {
        for newer in [false, true] {
            for limit in [1_i64, 30] {
                let sql = page_sql_in_direction(newer);
                let page: Vec<Value> =
                    sqlx::query_scalar(&format!("SELECT to_jsonb(r) FROM ({sql}) r"))
                        .bind(f.org)
                        .bind(f.viewer)
                        .bind(0_i64)
                        .bind(f.channel)
                        .bind(w)
                        .bind(if newer { 0 } else { w + 1 })
                        .bind(limit)
                        .bind(true)
                        .bind(Option::<Uuid>::None)
                        .fetch_all(&mut *tx)
                        .await
                        .unwrap();
                result.push(json!(page));
            }
        }
    }
    result
}

async fn convert(tx: &mut PgConnection, f: &Shared) {
    sqlx::query("DELETE FROM unread_snapshot_enabled WHERE organization_id=$1")
        .bind(f.org)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(convert_batch(tx, f).await);
}

async fn convert_batch(tx: &mut PgConnection, f: &Shared) -> bool {
    sqlx::query_scalar("SELECT unread_snapshot_convert($1,$2,$3)")
        .bind(f.org)
        .bind(f.channel)
        .bind(f.viewer)
        .fetch_one(tx)
        .await
        .unwrap()
}

async fn compare_eager(pool: &PgPool, f: &Shared, legacy_channel: Uuid, commit: bool) {
    let (tip, floor): (i64, i64) = sqlx::query_as(
        "SELECT seq,mutation_seq FROM channel_message_sequences WHERE (organization_id,channel_id)=($1,$2)"
    ).bind(f.org).bind(f.channel).fetch_one(pool).await.unwrap();
    let mut app = scoped(&f.runtime, f.org).await;
    let expected = (
        effective(&mut app, f).await,
        reads(&mut app, f, legacy_channel, tip, floor).await,
    );
    app.rollback().await.unwrap();
    let mut tx = scoped(pool, f.org).await;
    convert(&mut tx, f).await;
    assert_eq!(effective(&mut tx, f).await, expected.0);
    sqlx::query("SET LOCAL ROLE fukulow_sqlx_test_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        reads(&mut tx, f, legacy_channel, tip, floor).await,
        expected.1
    );
    if commit {
        tx.commit().await.unwrap();
    } else {
        tx.rollback().await.unwrap();
    }
    f.counts_check(pool).await;
}

async fn move_to(f: &Shared, message: &Value, dest: &str) {
    let response = request(&f.app, "POST", &format!("/api/v1/channels/{}/messages/{}/move",
        f.channel, message["id"].as_str().unwrap()), &f.sender,
        json!({"operation_id":Uuid::new_v4(),"expected_version":message["version"],"topic_name":dest})).await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        body(response).await
    );
}

async fn delete(f: &Shared, message: &Value) {
    let response = request(
        &f.app,
        "POST",
        &format!(
            "/api/v1/channels/{}/messages/{}/delete",
            f.channel,
            message["id"].as_str().unwrap()
        ),
        &f.sender,
        json!({"operation_id":Uuid::new_v4(),"expected_version":message["version"]}),
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        body(response).await
    );
}

async fn private_with_delete(pool: &PgPool) -> Shared {
    let mut f = Shared::private(pool, 100).await;
    f.app = crate::app(
        AppState::for_test(pool.clone()).await,
        crate::ServeOptions {
            delete_writes: true,
            ..Default::default()
        },
    );
    f
}

#[fukulow_test::test]
async fn snapshot_density_falls_back_to_eager_after_pre_admission_delete(pool: PgPool) {
    let f = private_with_delete(&pool).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    let deleted = f.reader_post(Some("Topic")).await;
    for author in &f.cohort[..5] {
        historical_post(&pool, f.org, *author, f.channel, Some("Topic")).await;
    }
    delete(&f, &deleted).await;
    roles::revoke(&pool, f.org, f.channel, f.viewer).await;

    // One Topic and 100 newly eligible Members give 5% live and 6% stored density.
    let topic_id = deleted["topic_id"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    let (live_pairs, stored_pairs): (i64, i64) = sqlx::query_as(
        "SELECT
            (SELECT count(DISTINCT sender) FROM messages
             WHERE (organization_id,channel_id,topic_id)=($1,$2,$3) AND NOT deleted),
            (SELECT count(*) FROM message_append_counts
             WHERE (organization_id,channel_id,scope_id)=($1,$2,$3)
               AND member_id <> $4 AND appended > 0)",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(topic_id)
    .bind(Uuid::nil())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((live_pairs, stored_pairs), (5, 6));

    let mut eager = scoped(&f.runtime, f.org).await;
    visibility(&mut eager, f.org, f.channel, true).await;
    let expected = eager_bytes(&mut *eager, f.org).await;
    eager.rollback().await.unwrap();

    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let rows = physical(&pool, f.org).await;
    assert!(rows.as_array().unwrap()[2..].iter().all(Value::is_null));
    assert_eq!(eager_bytes(&pool, f.org).await, expected);
    f.counts_check(&pool).await;
}

#[fukulow_test::test]
async fn snapshot_matches_eager_after_pre_admission_deletes_and_moves(pool: PgPool) {
    let f = private_with_delete(&pool).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    let deleted = f.reader_post(Some("Deleted")).await;
    let into_topic = f.reader_post(None).await;
    let out_of_topic = f.reader_post(Some("Source")).await;
    let between_topics = f.post(Some("Between")).await;
    f.post(Some("Destination")).await;
    delete(&f, &deleted).await;
    move_to(&f, &into_topic, "Destination").await;
    move_to(&f, &out_of_topic, "New destination").await;
    move_to(&f, &between_topics, "Destination").await;
    roles::revoke(&pool, f.org, f.channel, f.viewer).await;

    let tip = f.post(Some("Destination")).await["created_seq"]
        .as_i64()
        .unwrap();
    let floor: i64 = sqlx::query_scalar(
        "SELECT mutation_seq FROM channel_message_sequences WHERE (organization_id,channel_id)=($1,$2)",
    )
    .bind(f.org)
    .bind(f.channel)
    .fetch_one(&pool)
    .await
    .unwrap();
    let mut eager = scoped(&f.runtime, f.org).await;
    visibility(&mut eager, f.org, f.channel, true).await;
    let expected_positions = effective(&mut eager, &f).await;
    let expected_reads = reads(&mut eager, &f, f.channel, tip, floor).await;
    eager.rollback().await.unwrap();

    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    assert!(f.pointer(&pool, f.viewer).await.is_some());
    let mut shared = scoped(&f.runtime, f.org).await;
    assert_eq!(effective(&mut shared, &f).await, expected_positions);
    assert_eq!(
        reads(&mut shared, &f, f.channel, tip, floor).await,
        expected_reads
    );
    shared.rollback().await.unwrap();

    f.post(Some("Deleted")).await;
    f.post(Some("Source")).await;
    f.reader_post(Some("Destination")).await;
    assert_eq!(f.list().await["unread_count"], 2);
    compare_eager(&pool, &f, f.channel, true).await;
    assert!(f.pointer(&pool, f.viewer).await.is_none());
}

#[fukulow_test::test]
async fn snapshot_matches_eager_tuples_counts_pages_and_forward_conversion(pool: PgPool) {
    let f = private_with_delete(&pool).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    let emptied = f.reader_post(Some("Empty then revived")).await;
    f.reader_post(None).await;
    let tombstone = f.post(Some("Deleted")).await;
    let moving = f.post(None).await;
    let inherit = f.reader_post(Some("Inherited")).await;
    move_to(&f, &emptied, "Existing destination").await;
    roles::revoke(&pool, f.org, f.channel, f.viewer).await;

    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let position = f.pointer(&pool, f.viewer).await.unwrap();
    assert!(position.2);
    let legacy = Uuid::new_v4();
    super::super::super::channel(&pool, f.org, legacy, f.owner, false).await;
    post(&f.app, &f.sender, legacy, Some("Eager")).await;

    move_to(&f, &moving, "Later Topic by Move").await;
    delete(&f, &tombstone).await;
    f.post(Some("Empty then revived")).await;
    let mention = sent(
        &f.app,
        &f.sender,
        f.channel,
        json!({
            "client_message_id":Uuid::new_v4(), "topic_name":"Inherited",
            "body":format!("@{{member:{}}}", f.viewer)
        }),
    )
    .await;
    assert_eq!(mention["mentions"][0]["member_id"], json!(f.viewer));
    f.reader_post(Some("Inherited")).await;
    f.post(None).await;
    f.post(Some("Later Create")).await;
    compare_eager(&pool, &f, legacy, false).await;
    assert_eq!(f.list().await["mention_unread_count"], 1);
    let before_noop = physical(&pool, f.org).await;
    assert_eq!(f.mark(Some(&inherit), 0).await["read_seq"], position.0);
    assert_eq!(physical(&pool, f.org).await, before_noop);

    f.mark(Some(&inherit), mention["created_seq"].as_i64().unwrap())
        .await;
    f.mark(None, i64::MAX).await;
    let marked = physical(&pool, f.org).await;
    for archived in [true, false] {
        let response = request(
            &f.app,
            "PATCH",
            &format!("/api/v1/channels/{}", f.channel),
            &f.sender,
            json!({"archived":archived}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(physical(&pool, f.org).await, marked);
    }
    compare_eager(&pool, &f, legacy, true).await;
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    assert!(f.pointer(&pool, f.cohort[0]).await.is_some());
    assert_eq!(f.list().await["mention_unread_count"], 0);
}

#[fukulow_test::test]
async fn snapshot_forward_conversion_retries_in_bounded_chunks(pool: PgPool) {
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
    let mut tx = scoped(&pool, f.org).await;
    let expected = effective(&mut tx, &f).await;
    tx.rollback().await.unwrap();
    switch(&pool, f.org, false).await;
    let mut chunk = scoped(&pool, f.org).await;
    assert!(convert_batch(&mut chunk, &f).await);
    assert_eq!(effective(&mut chunk, &f).await, expected);
    chunk.commit().await.unwrap();
    assert!(f.pointer(&pool, f.viewer).await.is_some());
    assert_eq!(
        roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .len(),
        4096
    );
    let mut last = scoped(&pool, f.org).await;
    assert!(convert_batch(&mut last, &f).await);
    assert_eq!(effective(&mut last, &f).await, expected);
    last.commit().await.unwrap();
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    let mut done = scoped(&pool, f.org).await;
    assert!(!convert_batch(&mut done, &f).await);
    done.rollback().await.unwrap();
}
