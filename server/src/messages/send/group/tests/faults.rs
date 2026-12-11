use super::*;

#[fukulow_test::test]
async fn group_replays_definite_failure(pool: PgPool) {
    use super::super::{Attempt, Ticket, settle};
    use crate::messages::{MessageError, fifo::Dispatcher};

    let f = Fixture::new(pool).await;
    let error =
        sqlx::raw_sql("DO $$ BEGIN RAISE EXCEPTION 'test rollback' USING ERRCODE='40001'; END $$")
            .execute(&f.admin)
            .await
            .unwrap_err();
    let mut turn = std::sync::Arc::new(Dispatcher::default()).enqueue(f.scope);
    turn.enter().await.unwrap();
    let mut outcomes = Vec::new();
    settle(
        &f.state,
        f.scope,
        [f.send("rejected"), f.send("first"), f.send("next")]
            .into_iter()
            .zip([
                Ticket::Rejected(MessageError::NotFound),
                Ticket::Pending,
                Ticket::Pending,
            ]),
        tokio::time::Instant::now() + WAIT,
        Attempt::Failed(error.into()),
        turn,
        |_, outcome| outcomes.push(outcome),
    )
    .await;
    let [rejected, first, next]: [_; 3] = outcomes.try_into().unwrap();
    denial(rejected, 404, "channel not found").await;
    let original = first.as_ref().unwrap_err();
    assert!(matches!(original, MessageError::Internal(_)));
    assert!(!original.send_outcome_unknown());
    assert!(matches!(next, Err(MessageError::ReplayedFailure)));
    for result in [first, next] {
        denial(result, 500, "internal error").await;
    }
}

async fn failure(pool: PgPool, table: &str, event: &str, deferred: bool) {
    let f = Fixture::new(pool).await;
    let text = format!("Search terms @{{member:{}}}", f.peer);
    let first = f.send(&text);
    let key = first.input.client_message_id;
    let duplicate = make_send(f.sender, key, &text);
    let last = f.send(&text);
    let gate = BEFORE_FALLBACK.register(key);
    let trigger = if deferred {
        format!(
            "CREATE CONSTRAINT TRIGGER group_fault AFTER INSERT ON {table} DEFERRABLE INITIALLY DEFERRED"
        )
    } else {
        format!("CREATE TRIGGER group_fault AFTER {event} ON {table}")
    };
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION group_fault() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'test group rollback' USING ERRCODE='23514'; END $$;
         {trigger} FOR EACH ROW EXECUTE FUNCTION group_fault()"
    ))
    .execute(&f.admin)
    .await
    .unwrap();

    let group = start(&f.state, f.scope, vec![first, duplicate, last]);
    gate.entered().await;
    assert_eq!(f.counts().await, (0, 0, 0, 0, 0));
    sqlx::raw_sql(&format!(
        "DROP TRIGGER group_fault ON {table}; DROP FUNCTION group_fault()"
    ))
    .execute(&f.admin)
    .await
    .unwrap();
    gate.release();
    let [a, b, c]: [_; 3] = group.await.unwrap().try_into().unwrap();
    let (a, b, c) = (a.unwrap(), b.unwrap(), c.unwrap());
    assert_eq!((a.created_seq, b.created_seq, c.created_seq), (1, 1, 2));
    assert_eq!(a.id, b.id);
    let (seq, messages, search, mentions, unread) = f.counts().await;
    assert_eq!((seq, messages, mentions, unread), (2, 2, 2, 2));
    assert!(search > 0);
}

#[fukulow_test::test]
async fn group_counter_failure_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "channel_message_sequences", "INSERT OR UPDATE", false).await;
}

#[fukulow_test::test]
async fn group_message_failure_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "messages", "INSERT", false).await;
}

#[fukulow_test::test]
async fn group_search_failure_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "message_search_terms", "INSERT", false).await;
}

#[fukulow_test::test]
async fn group_mention_failure_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "message_mentions", "INSERT", false).await;
}

#[fukulow_test::test]
async fn group_unread_failure_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "message_append_counts", "INSERT OR UPDATE", false).await;
}

#[fukulow_test::test]
async fn group_deferred_constraint_rolls_back_before_fallback(pool: PgPool) {
    failure(pool, "messages", "INSERT", true).await;
}

#[fukulow_test::test]
async fn group_unknown_commit_never_retries_fresh_or_duplicate_tickets(pool: PgPool) {
    for committed in [false, true] {
        let f = Fixture::new(pool.clone()).await;
        let a = f.send("one");
        let b = f.send("two");
        let key = a.input.client_message_id;
        let b_key = b.input.client_message_id;
        let duplicate = make_send(f.sender, key, "one");
        let pending = crate::messages::commit::ambiguous_commit(key);
        let group = start(&f.state, f.scope, vec![a, duplicate, b]);
        let tx = tokio::time::timeout(WAIT, pending).await.unwrap().unwrap();
        let group = tokio::time::timeout(WAIT, group).await.unwrap().unwrap();
        for result in group {
            assert!(result.as_ref().unwrap_err().send_outcome_unknown());
            denial(result, 500, "internal error").await;
        }
        assert_eq!(f.counts().await, (0, 0, 0, 0, 0));
        if committed {
            tx.commit().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
        }
        let [one, two]: [_; 2] = f
            .run(vec![
                make_send(f.sender, key, "one"),
                make_send(f.sender, b_key, "two"),
            ])
            .await
            .try_into()
            .unwrap();
        assert_eq!((one.unwrap().created_seq, two.unwrap().created_seq), (1, 2));
        assert_eq!(f.counts().await.0, 2);
    }
}

#[fukulow_test::test]
async fn group_fallback_does_not_retry_a_singleton_with_unknown_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let a = f.send("one");
    let key = a.input.client_message_id;
    let duplicate = make_send(f.sender, key, "one");
    let before = BEFORE_FALLBACK.register(key);
    sqlx::raw_sql(
        "CREATE FUNCTION reject_group() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'test group rollback' USING ERRCODE='23514'; END $$;
         CREATE TRIGGER reject_group BEFORE INSERT ON messages
         FOR EACH STATEMENT EXECUTE FUNCTION reject_group()",
    )
    .execute(&f.admin)
    .await
    .unwrap();
    let group = start(&f.state, f.scope, vec![a, duplicate, f.send("another key")]);
    before.entered().await;
    sqlx::raw_sql("DROP TRIGGER reject_group ON messages; DROP FUNCTION reject_group()")
        .execute(&f.admin)
        .await
        .unwrap();
    let pending = crate::messages::commit::ambiguous_commit(key);
    before.release();
    tokio::time::timeout(WAIT, pending)
        .await
        .unwrap()
        .unwrap()
        .rollback()
        .await
        .unwrap();

    let [a, duplicate, other]: [_; 3] = group.await.unwrap().try_into().unwrap();
    for result in [a, duplicate] {
        assert!(result.as_ref().unwrap_err().send_outcome_unknown());
        denial(result, 500, "internal error").await;
    }
    assert_eq!(other.unwrap().created_seq, 1);
    assert_eq!(
        f.run(vec![make_send(f.sender, key, "one")])
            .await
            .pop()
            .unwrap()
            .unwrap()
            .created_seq,
        2
    );
}
