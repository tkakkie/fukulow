use super::*;
use crate::{
    database::PoolConfig,
    messages::tests::{input, request, sent},
};

#[fukulow_test::test]
async fn fifo_group_locked_dm_uses_singleton_send(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let app = crate::app(f.state.clone(), Default::default());
    let opened = request(
        &app,
        "POST",
        "/api/v1/dms",
        &f.token,
        json!({"member_id": f.peer}),
    )
    .await;
    assert_eq!(opened.status(), 201);
    let dm: Uuid = serde_json::from_value(body(opened).await["id"].clone()).unwrap();
    let first = sent(&app, &f.token, dm, input(Uuid::new_v4(), "via preflight")).await;
    assert_eq!(first["created_seq"], 1);

    // Force the set route to exercise its locked-kind check after the routing hint.
    let text = format!("@{{member:{}}}", f.peer);
    let send = f.send(&text);
    let key = send.input.client_message_id;
    let probe = AFTER_PROBE.register(key);
    probe.release();
    let [second]: [_; 1] = run(&f.state, (f.scope.0, dm), vec![send])
        .await
        .try_into()
        .unwrap();
    AFTER_PROBE.take(&key);
    assert_eq!(probe.pending_entries(), 0, "DM reached the set write");
    let second = second.unwrap();
    assert_eq!(second.channel_id, dm);
    assert_eq!(second.created_seq, 2);
    assert_eq!(second.mentions.unwrap()[0].member_id, f.peer);
    let receipt = sent(&app, &f.token, dm, input(key, &text)).await;
    assert_eq!(receipt["id"], json!(second.id));
    assert_eq!(receipt["created_seq"], 2);
}

#[fukulow_test::test]
async fn group_of_one_matches_the_singleton_under_fukulow_app(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let other = organization(&f.admin).await;
    let token = member(&f.admin, other, f.sender).await;
    member(&f.admin, other, f.peer).await;
    channel(&f.admin, other, f.scope.1, f.sender, false).await;
    let legacy_scope = (other, f.scope.1);
    let options = super::rls::role_options(&f.admin).await;
    let pools = PoolConfig::configured(Some("9"), None)
        .unwrap()
        .connect_app_pools(options)
        .await
        .unwrap();
    let (role, rls): (String, bool) =
        sqlx::query_as("SELECT current_user::text,row_security_active('messages')")
            .fetch_one(&pools.send_admitted)
            .await
            .unwrap();
    assert_eq!((role.as_str(), rls), ("fukulow_app", true));
    let mut state = AppState::new(pools.clone(), "test".into(), Default::default());
    let legacy = crate::app(state.clone(), Default::default());
    state.message_delivery.enable_send_fifo();
    let fifo = crate::app(state.clone(), Default::default());

    for text in [format!("Hello 日本語 @{{member:{}}}", f.peer), "x".into()] {
        let key = Uuid::new_v4();
        let request = input(key, &text);
        let singleton = sent(&legacy, &token, f.scope.1, request.clone()).await;
        let group = sent(&fifo, &f.token, f.scope.1, request.clone()).await;
        assert_eq!(sent(&fifo, &f.token, f.scope.1, request).await, group);
        let normalize = |mut message: Value| {
            for field in ["id", "created_at", "history_generation"] {
                message.as_object_mut().unwrap().remove(field);
            }
            message
        };
        assert_eq!(normalize(singleton), normalize(group));
    }
    for sql in [
        "SELECT to_jsonb(m) - ARRAY['organization_id','id','created_at'] FROM messages m WHERE organization_id=$1 AND channel_id=$2 ORDER BY seq",
        "SELECT jsonb_build_array(m.seq,t.term,t.created_at=m.created_at) FROM message_search_terms t
         JOIN messages m ON m.organization_id=t.organization_id AND m.channel_id=t.channel_id AND m.id=t.message_id
         WHERE t.organization_id=$1 AND t.channel_id=$2 ORDER BY m.seq,t.term",
        "SELECT jsonb_build_array(m.seq,t.member_id) FROM message_mentions t
         JOIN messages m ON m.organization_id=t.organization_id AND m.channel_id=t.channel_id AND m.id=t.message_id
         WHERE t.organization_id=$1 AND t.channel_id=$2 ORDER BY m.seq,t.member_id",
        "SELECT to_jsonb(s) - 'organization_id' FROM channel_message_sequences s WHERE organization_id=$1 AND channel_id=$2",
        "SELECT to_jsonb(a) - 'organization_id' FROM message_append_counts a WHERE organization_id=$1 AND channel_id=$2 ORDER BY scope_id,member_id",
        "SELECT to_jsonb(p) - 'organization_id' FROM channel_read_positions p WHERE organization_id=$1 AND channel_id=$2 ORDER BY member_id",
        "SELECT to_jsonb(c) - ARRAY['organization_id','message_id'] FROM message_count_corrections c WHERE organization_id=$1 AND channel_id=$2 ORDER BY seq",
    ] {
        assert_eq!(rows(&f.admin, sql, f.scope).await, rows(&f.admin, sql, legacy_scope).await, "{sql}");
    }
    let counts = f.counts().await;
    assert_eq!((counts.0, counts.1, counts.3, counts.4), (2, 2, 1, 2));
    assert!(counts.2 > 0);
    state.message_delivery.drained().await;
    pools.general.close().await;
    pools.send_preflight.close().await;
    pools.send_admitted.close().await;
}
