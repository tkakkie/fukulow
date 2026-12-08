use super::*;

#[fukulow_test::test]
async fn search_term_scan_retries_the_same_extra_page_after_two_timeouts(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ab").await;
    let extras = storage::TERM_PAGE as i64 + 1;
    sqlx::query(
        "INSERT INTO message_search_terms (organization_id,channel_id,message_id,created_at,term)
         SELECT organization_id,channel_id,id,created_at,lpad(to_hex(n),3,'0')
         FROM messages CROSS JOIN generate_series(1,$3::bigint) n
         WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&m))
    .bind(extras)
    .execute(&f.pools.admin)
    .await
    .unwrap();

    let page = AFTER_EXTRAS_PAGE.register(f.org);
    let first_retry = PAGE_RETRY.register(f.org);
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { verify(&pool, org).await }
    });
    page.entered().await;
    let mut blocker = f.pools.admin.begin().await.unwrap();
    sqlx::query("LOCK TABLE message_search_terms IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    page.release();
    first_retry.entered().await;
    let second_retry = PAGE_RETRY.register(f.org);
    first_retry.release();
    second_retry.entered().await;
    blocker.rollback().await.unwrap();
    second_retry.release();

    assert_eq!(
        task.await.unwrap().unwrap(),
        Report {
            messages_scanned: 1,
            extra: extras as u64,
            ..Report::default()
        }
    );
}

#[fukulow_test::test]
async fn search_term_scan_retries_message_ids_after_a_timeout(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "x").await;
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq)
         SELECT organization_id,gen_random_uuid(),channel_id,sender,gen_random_uuid(),'ab',n+1
         FROM messages CROSS JOIN generate_series(1,$3::bigint) n
         WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&m))
    .bind(storage::MESSAGE_PAGE)
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let boundary = sqlx::query_scalar(
        "SELECT id FROM messages WHERE organization_id=$1 ORDER BY id OFFSET $2 LIMIT 1",
    )
    .bind(f.org)
    .bind(storage::MESSAGE_PAGE - 1)
    .fetch_one(&f.pools.admin)
    .await
    .unwrap();
    let page = AFTER_MISSING_MESSAGE.register(boundary);
    let retry = PAGE_RETRY.register(f.org);
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { verify(&pool, org).await }
    });
    page.entered().await;
    let mut blocker = f.pools.admin.begin().await.unwrap();
    sqlx::query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    page.release();
    retry.entered().await;
    blocker.rollback().await.unwrap();
    retry.release();

    assert_eq!(
        task.await.unwrap().unwrap(),
        Report {
            messages_scanned: storage::MESSAGE_PAGE as u64 + 1,
            missing: storage::MESSAGE_PAGE as u64,
            ..Report::default()
        }
    );
}

#[fukulow_test::test]
async fn search_term_scan_counts_sampled_failures_once_across_pages(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let text: String = (0x20000..0x20000 + 700)
        .filter_map(char::from_u32)
        .collect();
    let large = f.post(f.channel, &text).await;
    assert!(f.rows().await.len() > 2 * storage::TERM_PAGE);
    let others = [f.post(f.channel, "aa").await, f.post(f.channel, "bb").await];
    sqlx::query("UPDATE messages SET body=repeat('x',4001) WHERE organization_id=$1")
        .bind(f.org)
        .execute(&f.pools.admin)
        .await
        .unwrap();

    let report = verify(&f.pools.app, f.org).await.unwrap();
    assert!(!report.consistent());
    assert_eq!(report.failures.total, 3);
    let mut samples = report.failures.samples;
    samples.sort_by_key(|sample| sample.0);
    let mut wanted = [id(&large), id(&others[0]), id(&others[1])];
    wanted.sort();
    assert_eq!(samples, wanted.map(|id| (id, Failure::InvalidBody)));
}

#[fukulow_test::test]
async fn repair_rolls_back_on_failure_and_interruption_then_retries(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.remove(&m, "ab").await;
    f.remove(&m, "ba").await;
    let before = f.rows().await;
    sqlx::raw_sql(
        "CREATE FUNCTION fail_repair() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.term = 'ba' THEN RAISE EXCEPTION 'injected repair insert failure'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_repair BEFORE INSERT ON message_search_terms
        FOR EACH ROW EXECUTE FUNCTION fail_repair();",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let RepairOutcome::Verified {
        failures, report, ..
    } = repair(&f.pools.app, f.org).await.unwrap()
    else {
        panic!("expected incomplete repair");
    };
    assert_eq!(failures.samples, [(id(&m), Failure::Database)]);
    assert_eq!(report.missing, 2);
    assert_eq!(f.rows().await, before);
    sqlx::raw_sql("DROP TRIGGER fail_repair ON message_search_terms")
        .execute(&f.pools.admin)
        .await
        .unwrap();

    f.extra(&m, "zz").await;
    let before = f.rows().await;
    let gate = AFTER_DELETE.register(id(&m));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await }
    });
    gate.entered().await;
    assert_eq!(f.rows().await, before);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(f.rows().await, before);
    assert_eq!(
        fixed(&f.pools.app, f.org).await,
        Changes {
            batches: 2,
            inserted: 2,
            removed: 1
        }
    );
}

#[fukulow_test::test]
async fn repair_timeout_is_incomplete_and_safe_to_retry(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.extra(&m, "zz").await;
    let before = f.rows().await;
    let mut blocker = f.pools.admin.begin().await.unwrap();
    crate::messages::commit::lock_exclusive(&mut blocker, f.org, f.channel)
        .await
        .unwrap();
    let Err(error) = storage::lock(&f.pools.app, f.org, f.channel).await else {
        panic!("expected lock timeout");
    };
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("55P03")
    );
    let RepairOutcome::Verified {
        failures, report, ..
    } = repair(&f.pools.app, f.org).await.unwrap()
    else {
        panic!("expected incomplete repair");
    };
    assert_eq!(failures.samples, [(id(&m), Failure::Timeout)]);
    assert_eq!(report.extra, 1);
    blocker.rollback().await.unwrap();
    assert_eq!(f.rows().await, before);
    assert_eq!(fixed(&f.pools.app, f.org).await.removed, 1);
}
#[fukulow_test::test]
async fn repair_continues_after_a_message_statement_timeout(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut messages = [f.post(f.channel, "aa").await, f.post(f.channel, "bb").await];
    messages.sort_by_key(id);
    for message in &messages {
        f.remove(message, message["body"].as_str().unwrap()).await;
    }
    let blocker = block_repair_inserts(&f, id(&messages[0])).await;

    let RepairOutcome::Verified {
        changes,
        failures,
        report,
    } = repair(&f.pools.app, f.org).await.unwrap()
    else {
        panic!("expected incomplete repair with final verification");
    };
    assert_eq!(failures.samples, [(id(&messages[0]), Failure::Timeout)]);
    assert_eq!(changes.inserted, 1);
    assert_eq!(report.missing, 1);
    assert_eq!(f.rows().await[0].1, id(&messages[1]));

    blocker.rollback().await.unwrap();
    assert_eq!(fixed(&f.pools.app, f.org).await.inserted, 1);
}

async fn block_repair_inserts(
    f: &Fixture,
    message: Uuid,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION time_out_one_repair() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.message_id = '{}' THEN
            PERFORM set_config('lock_timeout', '0', true);
            PERFORM pg_advisory_xact_lock(287);
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER time_out_one_repair BEFORE INSERT ON message_search_terms
        FOR EACH ROW EXECUTE FUNCTION time_out_one_repair();",
        message
    ))
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let mut blocker = f.pools.admin.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(287)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    blocker
}

#[fukulow_test::test]
async fn repair_keeps_progress_when_interrupted_between_messages(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut messages = [f.post(f.channel, "ab").await, f.post(f.channel, "cd").await];
    messages.sort_by_key(id);
    for message in &messages {
        f.extra(message, "zz").await;
    }
    let gate = BEFORE_LOCK.register(id(&messages[1]));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await }
    });
    gate.entered().await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    let extras: Vec<_> = f
        .rows()
        .await
        .into_iter()
        .filter(|row| row.2 == "zz")
        .collect();
    assert_eq!(extras.len(), 1);
    assert_eq!(extras[0].1, id(&messages[1]));
    assert_eq!(fixed(&f.pools.app, f.org).await.removed, 1);
}

#[fukulow_test::test]
async fn repair_keeps_the_first_batch_when_a_large_message_times_out(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let text: String = (0x20000..0x20000 + 4_000)
        .filter_map(char::from_u32)
        .collect();
    let message = f.post(f.channel, &text).await;
    assert_eq!(f.rows().await.len(), 7997);
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2")
        .bind(f.org)
        .bind(id(&message))
        .execute(&f.pools.admin)
        .await
        .unwrap();

    let gate = AFTER_INSERT_BATCH.register(id(&message));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await }
    });
    gate.entered().await;
    let committed = f.rows().await;
    assert_eq!(committed.len(), storage::PROBE_BATCH);
    let blocker = block_repair_inserts(&f, id(&message)).await;
    gate.release();

    let RepairOutcome::Verified {
        changes,
        failures,
        report,
    } = task.await.unwrap().unwrap()
    else {
        panic!("expected incomplete repair with final verification");
    };
    assert_eq!(changes.inserted as usize, committed.len());
    assert_eq!(changes.batches, 1);
    assert_eq!(failures.samples, [(id(&message), Failure::Timeout)]);
    assert_eq!(report.missing as usize, 7997 - committed.len());
    assert_eq!(f.rows().await, committed);
    blocker.rollback().await.unwrap();
    assert_eq!(
        fixed(&f.pools.app, f.org).await.inserted as usize,
        7997 - committed.len()
    );
    assert_eq!(&f.rows().await[..committed.len()], committed);
}

#[fukulow_test::test]
async fn repair_aborts_on_connection_loss(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut messages = [
        f.post(f.channel, "ab").await,
        f.post(f.channel, "cd").await,
        f.post(f.channel, "ef").await,
    ];
    messages.sort_by_key(id);
    for message in &messages {
        f.extra(message, "zz").await;
    }
    sqlx::query("UPDATE messages SET body=repeat('x',4001) WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(id(&messages[0]))
        .execute(&f.pools.admin)
        .await
        .unwrap();
    let mut expected = f.rows().await;
    expected.retain(|row| row.1 != id(&messages[1]) || row.2 != "zz");
    let gate = AFTER_LOCK.register(id(&messages[2]));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await }
    });
    gate.entered().await;
    let terminated: bool = sqlx::query_scalar(
        "SELECT pg_terminate_backend(pid, 1000) FROM pg_locks
         WHERE locktype='advisory' AND granted
           AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
    )
    .fetch_one(&f.pools.admin)
    .await
    .unwrap();
    assert!(terminated);
    gate.release();
    assert_eq!(
        task.await.unwrap(),
        Ok(RepairOutcome::Aborted {
            changes: Changes {
                batches: 1,
                removed: 1,
                inserted: 0
            },
            failures: Failures {
                total: 2,
                samples: vec![
                    (id(&messages[0]), Failure::InvalidBody),
                    (id(&messages[2]), Failure::Connection),
                ],
            },
            verification: None,
            reason: Failure::Connection,
        })
    );
    assert_eq!(f.rows().await, expected);
}

#[fukulow_test::test]
async fn repair_overrides_low_server_default_transaction_and_idle_timeouts(pool: PgPool) {
    use sqlx::postgres::PgPoolOptions;

    let f = Fixture::new(pool).await;
    let message = f.post(f.channel, "ab").await;
    f.extra(&message, "zz").await;
    f.remove(&message, "ab").await;
    let database: String = sqlx::query_scalar("SELECT quote_ident(current_database())")
        .fetch_one(&f.pools.admin)
        .await
        .unwrap();
    for setting in ["transaction_timeout", "idle_in_transaction_session_timeout"] {
        sqlx::raw_sql(&format!("ALTER DATABASE {database} SET {setting} = '1ms'"))
            .execute(&f.pools.admin)
            .await
            .unwrap();
    }
    let app = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(f.pools.app.connect_options().as_ref().clone())
        .await
        .unwrap();
    const TIMEOUTS: &str = "SELECT current_setting('transaction_timeout'),
                                   current_setting('idle_in_transaction_session_timeout')";
    let defaults: (String, String) = sqlx::query_as(TIMEOUTS).fetch_one(&app).await.unwrap();
    assert_eq!(defaults, ("1ms".into(), "1ms".into()));

    let mut read = storage::snapshot(&app, f.org).await.unwrap();
    let timeouts: (String, String) = sqlx::query_as(TIMEOUTS)
        .fetch_one(&mut *read)
        .await
        .unwrap();
    assert_eq!(timeouts, ("12s".into(), "10s".into()));
    read.rollback().await.unwrap();
    let mut write = storage::lock(&app, f.org, f.channel).await.unwrap();
    let timeouts: (String, String) = sqlx::query_as(TIMEOUTS)
        .fetch_one(&mut *write)
        .await
        .unwrap();
    assert_eq!(timeouts, ("8s".into(), "8s".into()));
    write.rollback().await.unwrap();
    assert_eq!(fixed(&app, f.org).await.batches, 2);
    assert!(verify(&app, f.org).await.unwrap().consistent());
}
