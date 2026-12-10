use super::*;
use scan::tests::{run_missing_page, run_serial};

async fn generate_messages(f: &Fixture, seed: Uuid, count: i64) {
    sqlx::query(
        "WITH added AS (
            INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq)
            SELECT m.organization_id,gen_random_uuid(),m.channel_id,m.sender,gen_random_uuid(),m.body,
                   (SELECT max(seq) FROM messages WHERE organization_id=$1 AND channel_id=m.channel_id)+n
            FROM messages m CROSS JOIN generate_series(1,$3::bigint) n
            WHERE m.organization_id=$1 AND m.id=$2
            RETURNING organization_id,channel_id,id,created_at,body
         )
         INSERT INTO message_search_terms (organization_id,channel_id,message_id,created_at,term)
         SELECT organization_id,channel_id,id,created_at,term
         FROM added CROSS JOIN LATERAL public.fukulow_search_terms(body) AS term",
    )
    .bind(f.org)
    .bind(seed)
    .bind(count)
    .execute(&f.pools.admin)
    .await
    .unwrap();
}

async fn damage(f: &Fixture, live: &Value, dead: &Value) {
    f.extra(live, "zz").await;
    f.extra(dead, "xy").await;
    f.remove(live, "ba").await;
    sqlx::query(
        "UPDATE message_search_terms SET created_at='infinity'
         WHERE organization_id=$1 AND message_id=$2 AND term='ab'",
    )
    .bind(f.org)
    .bind(id(live))
    .execute(&f.pools.admin)
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn batched_missing_matches_serial_across_pages_and_in_repair(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let live = f.post(f.channel, "Ａbaba").await;
    let dead = f.post(f.channel, "xy").await;
    let invalid = f.post(f.channel, "界").await;
    let expanded = (0x20000..0x20000 + 4_000)
        .map(|n| char::from_u32(n).unwrap())
        .collect::<String>();
    f.post(f.channel, &expanded).await;
    generate_messages(&f, id(&live), storage::MESSAGE_PAGE).await;
    let count = storage::MESSAGE_PAGE as u64 + 4;

    let mut oracle = Report::default();
    run_serial(&f.pools.app, f.org, &mut oracle, None)
        .await
        .unwrap();
    assert_eq!(
        oracle,
        Report {
            messages_scanned: count,
            ..Report::default()
        }
    );
    assert_eq!(verify(&f.pools.app, f.org).await, Ok(oracle));

    assert_eq!(f.delete(&dead).await, StatusCode::OK);
    sqlx::query("UPDATE messages SET body=repeat('x',4001) WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(id(&invalid))
        .execute(&f.pools.admin)
        .await
        .unwrap();
    damage(&f, &live, &dead).await;
    let mut mixed = Report::default();
    run_missing_page(
        &f.pools.app,
        f.org,
        &[id(&live), id(&dead), id(&invalid)],
        &mut mixed,
    )
    .await
    .unwrap();
    assert_eq!(mixed.messages_scanned, 3);
    assert_eq!(mixed.missing, 2);
    assert_eq!(
        mixed.failures.samples,
        [(id(&invalid), Failure::InvalidBody)]
    );
    let mut oracle = Report::default();
    let mut serial_changes = Changes::default();
    run_serial(&f.pools.app, f.org, &mut oracle, Some(&mut serial_changes))
        .await
        .unwrap();
    assert_eq!(
        oracle,
        Report {
            messages_scanned: count,
            extra: 2,
            wrong_created_at: 1,
            missing: 2,
            left_after_delete: 1,
            failures: Failures {
                total: 1,
                samples: vec![(id(&invalid), Failure::InvalidBody)]
            }
        }
    );
    let key_values = |rows: Vec<(Uuid, Uuid, String, String, String)>| {
        rows.into_iter()
            .map(|(channel, message, term, date, _)| (channel, message, term, date))
            .collect::<Vec<_>>()
    };
    let repaired = key_values(f.rows().await);
    damage(&f, &live, &dead).await;
    assert_eq!(verify(&f.pools.app, f.org).await, Ok(oracle));
    let RepairOutcome::Verified {
        changes,
        failures,
        report,
    } = repair(&f.pools.app, f.org).await.unwrap()
    else {
        panic!("expected completed repair passes");
    };
    assert_eq!(changes, serial_changes);
    assert_eq!(key_values(f.rows().await), repaired);
    let mut oracle = Report::default();
    run_serial(&f.pools.app, f.org, &mut oracle, None)
        .await
        .unwrap();
    assert_eq!(report, oracle);
    assert_eq!(failures, report.failures);
}

async fn probe_messages(f: &Fixture, count: i64) -> Vec<Uuid> {
    let seed = f.post(f.channel, "abcd").await;
    generate_messages(f, id(&seed), count - 1).await;
    remove_probe_terms(f).await;
    sqlx::query_scalar("SELECT id FROM messages WHERE organization_id=$1 ORDER BY id")
        .bind(f.org)
        .fetch_all(&f.pools.admin)
        .await
        .unwrap()
}

async fn remove_probe_terms(f: &Fixture) {
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND term='ab'")
        .bind(f.org)
        .execute(&f.pools.admin)
        .await
        .unwrap();
}

async fn fail_probe(f: &Fixture, bad: Uuid, batch_code: &str, serial_code: Option<&str>) {
    let serial_failure =
        serial_code.map_or(String::new(), |code| format!("RAISE SQLSTATE '{code}';"));
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION public.test_search_probe(msg uuid) RETURNS boolean LANGUAGE plpgsql AS $$
         BEGIN
             IF msg = '{bad}' AND current_query() LIKE '%unnest%' THEN
                 IF current_query() LIKE '%GROUP BY key.message_id%' THEN
                     RAISE SQLSTATE '{batch_code}';
                 END IF;
                 {serial_failure}
             END IF;
             RETURN true;
         END $$;
         CREATE POLICY test_search_probe ON public.message_search_terms
             AS RESTRICTIVE FOR SELECT USING (public.test_search_probe(message_id));"
    ))
    .execute(&f.pools.admin)
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn batched_missing_splits_recoverable_probe_failure_to_serial_fallback(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let ids = probe_messages(&f, 8).await;
    let bad = ids[3];
    // Distinct recoverable errors show that the split reaches the single-Message probe.
    fail_probe(&f, bad, "57014", Some("22000")).await;
    let mut oracle = Report::default();
    run_serial(&f.pools.app, f.org, &mut oracle, None)
        .await
        .unwrap();
    assert_eq!(oracle.messages_scanned, 8);
    assert_eq!(oracle.missing, 7);
    assert_eq!(oracle.failures.samples, [(bad, Failure::Database)]);
    assert_eq!(verify(&f.pools.app, f.org).await, Ok(oracle));
}

async fn check_fatal_probe_failure(pool: PgPool, count: i64, position: usize) {
    let f = Fixture::new(pool).await;
    let ids = probe_messages(&f, count).await;
    let bad = ids[position];
    fail_probe(&f, bad, "08006", Some("08006")).await;

    let mut oracle = Report::default();
    let result = run_serial(&f.pools.app, f.org, &mut oracle, None).await;
    assert_eq!(result, Err(Failure::Connection));
    assert_eq!(oracle.messages_scanned, position as u64 + 1);
    assert_eq!(oracle.missing, position as u64);
    assert_eq!(oracle.failures.total, 1);
    assert_eq!(oracle.failures.samples, [(bad, Failure::Connection)]);
    assert_eq!(
        verify(&f.pools.app, f.org).await,
        Err(VerifyError {
            reason: Failure::Connection,
            partial: Some(oracle),
        })
    );

    let mut serial_report = Report::default();
    let mut serial_changes = Changes::default();
    let result = run_serial(
        &f.pools.app,
        f.org,
        &mut serial_report,
        Some(&mut serial_changes),
    )
    .await;
    assert_eq!(result, Err(Failure::Connection));
    assert_eq!(serial_changes.inserted, position as u64);
    let restored = |rows: Vec<(Uuid, Uuid, String, String, String)>| {
        rows.into_iter()
            .filter(|row| row.2 == "ab")
            .map(|row| row.1)
            .collect::<Vec<_>>()
    };
    let serial_restored = restored(f.rows().await);
    assert_eq!(serial_restored, ids[..position]);
    remove_probe_terms(&f).await;

    assert_eq!(
        repair(&f.pools.app, f.org).await,
        Ok(RepairOutcome::Aborted {
            changes: serial_changes,
            failures: serial_report.failures,
            verification: None,
            reason: Failure::Connection,
        })
    );
    assert_eq!(restored(f.rows().await), serial_restored);
}

#[fukulow_test::test]
async fn batched_missing_stops_on_nonrecoverable_probe_failure(pool: PgPool) {
    check_fatal_probe_failure(pool, 8, 0).await;
}

#[fukulow_test::test]
async fn batched_missing_matches_serial_on_fatal_probe_in_page_middle(pool: PgPool) {
    check_fatal_probe_failure(pool, 8, 3).await;
}

#[fukulow_test::test]
async fn batched_missing_matches_serial_on_fatal_probe_at_page_end(pool: PgPool) {
    check_fatal_probe_failure(
        pool,
        storage::MESSAGE_PAGE + 1,
        storage::MESSAGE_PAGE as usize - 1,
    )
    .await;
}

#[fukulow_test::test]
async fn batched_missing_matches_serial_on_fatal_probe_in_second_page(pool: PgPool) {
    check_fatal_probe_failure(
        pool,
        storage::MESSAGE_PAGE + 8,
        storage::MESSAGE_PAGE as usize + 3,
    )
    .await;
}

#[fukulow_test::test]
async fn batched_missing_uses_serial_results_after_batch_only_fatal_probe(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let ids = probe_messages(&f, 8).await;
    fail_probe(&f, ids[3], "08006", None).await;

    let mut oracle = Report::default();
    run_serial(&f.pools.app, f.org, &mut oracle, None)
        .await
        .unwrap();
    assert_eq!(oracle.messages_scanned, 8);
    assert_eq!(oracle.missing, 8);
    assert_eq!(verify(&f.pools.app, f.org).await, Ok(oracle));
}

#[fukulow_test::test]
async fn batched_missing_scopes_body_reads_and_exact_probes_with_or_without_rls(pool: PgPool) {
    let a = Fixture::new(pool).await;
    let live = a.post(a.channel, "ababa").await;
    let peer = a.post(a.channel, "xy").await;
    let other = organization(&a.pools.admin).await;
    let author = Uuid::new_v4();
    member(&a.pools.admin, other, author).await;
    channel(&a.pools.admin, other, a.channel, author, false).await;
    let foreign_only = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq,created_at)
         SELECT $2,id,channel_id,$3,client_message_id,body,seq,created_at
         FROM messages WHERE organization_id=$1
         UNION ALL
         SELECT $2,$4,channel_id,$3,gen_random_uuid(),'zz',3,created_at
         FROM messages WHERE organization_id=$1 AND id=$5",
    )
    .bind(a.org)
    .bind(other)
    .bind(author)
    .bind(foreign_only)
    .bind(id(&live))
    .execute(&a.pools.admin)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO message_search_terms
         SELECT $2,channel_id,term,created_at,message_id FROM message_search_terms
         WHERE organization_id=$1",
    )
    .bind(a.org)
    .bind(other)
    .execute(&a.pools.admin)
    .await
    .unwrap();
    a.remove(&live, "ab").await;
    sqlx::query("UPDATE messages SET body=repeat('x',4001) WHERE organization_id=$1")
        .bind(other)
        .execute(&a.pools.admin)
        .await
        .unwrap();

    for pool in [&a.pools.app, &a.pools.admin] {
        let mut oracle = Report::default();
        run_serial(pool, a.org, &mut oracle, None).await.unwrap();
        assert_eq!(
            oracle,
            Report {
                messages_scanned: 2,
                missing: 1,
                ..Report::default()
            }
        );
        assert_eq!(verify(pool, a.org).await, Ok(oracle));

        let mut report = Report::default();
        run_missing_page(
            pool,
            a.org,
            &[id(&live), id(&peer), foreign_only],
            &mut report,
        )
        .await
        .unwrap();
        assert_eq!(report.messages_scanned, 3);
        assert_eq!(report.missing, 1);
        assert_eq!(
            report.failures.samples,
            [(foreign_only, Failure::InconsistentStorage)]
        );
    }
}

#[fukulow_test::test]
async fn batched_missing_uses_full_lookup_index_key_in_both_plan_modes(pool: PgPool) {
    use sqlx::Row as _;

    let f = Fixture::new(pool).await;
    f.post(f.channel, "ab").await;
    f.post(f.channel, "xy").await;
    let rows = f.rows().await;
    let mut tx = storage::snapshot(&f.pools.app, f.org).await.unwrap();
    let custom = format!("EXPLAIN (COSTS OFF) {}", storage::COUNT_MISSING_BATCH);
    let custom_plan = sqlx::query_scalar::<_, String>(&custom)
        .bind(f.org)
        .bind(rows.iter().map(|row| row.0).collect::<Vec<_>>())
        .bind(rows.iter().map(|row| row.1).collect::<Vec<_>>())
        .bind(rows.iter().map(|row| row.3.as_str()).collect::<Vec<_>>())
        .bind(rows.iter().map(|row| row.2.as_str()).collect::<Vec<_>>())
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    let generic = format!(
        "EXPLAIN (GENERIC_PLAN, COSTS OFF) {}",
        storage::COUNT_MISSING_BATCH
    );
    let generic_plan = sqlx::raw_sql(&generic)
        .fetch_all(&mut *tx)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get::<String, _>(0))
        .collect::<Vec<_>>();
    for plan in [custom_plan, generic_plan] {
        let plan = plan.join("\n");
        assert!(
            plan.contains("Index Only Scan using message_search_terms_lookup"),
            "{plan}"
        );
        let cond = plan
            .lines()
            .find(|line| line.contains("Index Cond:"))
            .unwrap();
        for column in [
            "organization_id",
            "channel_id",
            "message_id",
            "term",
            "created_at",
        ] {
            assert!(cond.contains(&format!("{column} =")), "{plan}");
        }
    }
}
