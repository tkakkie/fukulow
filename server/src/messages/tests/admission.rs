use super::*;
use std::time::Duration;

#[fukulow_test::test]
async fn send_queue_cap_returns_503_and_same_key_retry_is_idempotent(pool: PgPool) {
    let (_, organization, _, channel, token) = fixture(&pool).await;
    let state = AppState::for_test(pool.clone()).await;
    let delivery = state.message_delivery.clone();
    let app = crate::app(state, Default::default());
    let mut queued = Vec::new();
    for _ in 0..super::super::admission::CHANNEL_QUEUE_CAP {
        queued.push(
            delivery
                .admission()
                .reserve_send(organization, channel)
                .unwrap(),
        );
    }
    let key = Uuid::new_v4();
    let response = send(&app, &token, channel, input(key, "retry after saturation")).await;
    assert_admission_unavailable(&response);
    assert_eq!(
        body(response).await,
        json!({"error": "send admission unavailable"})
    );
    assert!(
        list(&app, &token, channel, "").await["messages"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    drop(queued);
    let canonical = sent(&app, &token, channel, input(key, "retry after saturation")).await;
    assert_eq!(canonical["created_seq"], 1);
    assert_eq!(
        sent(&app, &token, channel, input(key, "retry after saturation")).await,
        canonical
    );
    // Downstream rejection (conflicting key) also releases the reservation.
    assert_error(
        send(&app, &token, channel, input(key, "different")).await,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(delivery.admission().queued_sends(), 0);
}

#[fukulow_test::test]
async fn saturated_send_queue_preserves_organization_and_private_channel_denials(pool: PgPool) {
    let organization_a = organization(&pool).await;
    let creator = Uuid::new_v4();
    let creator_token = member(&pool, organization_a, creator).await;
    let nonmember = member(&pool, organization_a, Uuid::new_v4()).await;
    let organization_b = organization(&pool).await;
    let outsider = member(&pool, organization_b, Uuid::new_v4()).await;
    let inactive_id = Uuid::new_v4();
    let inactive = member(&pool, organization_a, inactive_id).await;
    sqlx::query("UPDATE users SET deactivated_at = now() WHERE organization_id = $1 AND id = $2")
        .bind(organization_a)
        .bind(inactive_id)
        .execute(&pool)
        .await
        .unwrap();
    let channel_id = Uuid::new_v4();
    channel(&pool, organization_a, channel_id, creator, true).await;
    let state = AppState::for_test(pool.clone()).await;
    let delivery = state.message_delivery.clone();
    let app = crate::app(state, Default::default());
    let admission = delivery.admission();
    let mut queued = Vec::new();
    for _ in 0..super::super::admission::CHANNEL_QUEUE_CAP {
        queued.push(admission.reserve_send(organization_a, channel_id).unwrap());
    }
    assert_admission_unavailable(
        &send(
            &app,
            &creator_token,
            channel_id,
            input(Uuid::new_v4(), "full"),
        )
        .await,
    );
    for token in [&outsider, &nonmember] {
        assert_error(
            send(&app, token, channel_id, input(Uuid::new_v4(), "denied")).await,
            StatusCode::NOT_FOUND,
        )
        .await;
        assert_eq!(admission.queued_sends(), queued.len());
    }
    // URL scope resolves the Account's active Member before queue admission.
    for (organization, token) in [
        (organization_a, &outsider),
        (organization_a, &inactive),
        (Uuid::new_v4(), &creator_token),
    ] {
        let response = request(
            &app,
            "POST",
            &format!("/api/v1/orgs/{organization}/channels/{channel_id}/messages"),
            token,
            input(Uuid::new_v4(), "denied"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            body(response).await,
            json!({"error": "organization_unavailable"})
        );
        assert_eq!(admission.queued_sends(), queued.len());
    }
    drop(queued);
    assert_eq!(admission.queued_sends(), 0);
    assert_eq!(
        sent(
            &app,
            &creator_token,
            channel_id,
            input(Uuid::new_v4(), "allowed")
        )
        .await["created_seq"],
        1
    );
}

#[fukulow_test::test]
async fn send_admission_expiry_returns_503_without_persisting_and_releases_slot(pool: PgPool) {
    let (_, organization, sender, channel, _) = fixture(&pool).await;
    let state = AppState::for_test(pool.clone()).await;
    let delivery = &state.message_delivery;
    let held = delivery
        .admission()
        .acquire(organization, channel, None)
        .await
        .unwrap();
    let key = Uuid::new_v4();
    let waiter = delivery
        .admission()
        .reserve_send(organization, channel)
        .unwrap();
    tokio::time::pause();
    let response = persist(
        &state,
        organization,
        (sender, 0),
        channel,
        SendMessageRequest {
            history_generation: None,
            reply_to: None,
            topic_name: None,
            client_message_id: key,
            body: "expired".into(),
        },
        waiter,
    )
    .await
    .unwrap_err()
    .into_response();
    tokio::time::resume();
    assert_admission_unavailable(&response);
    assert_eq!(delivery.admission().queued_sends(), 0);
    assert!(
        existing(&pool, organization, sender, key)
            .await
            .unwrap()
            .is_none()
    );
    drop(held);
}

#[fukulow_test::test]
async fn queued_send_gets_its_full_work_deadline_after_admission(pool: PgPool) {
    let (_, organization, sender, channel, _) = fixture(&pool).await;
    let state = AppState::for_test(pool.clone()).await;
    let delivery = &state.message_delivery;
    let held = delivery
        .admission()
        .acquire(organization, channel, None)
        .await
        .unwrap();
    let sending = persist(
        &state,
        organization,
        (sender, 0),
        channel,
        SendMessageRequest {
            history_generation: None,
            reply_to: None,
            topic_name: None,
            client_message_id: Uuid::new_v4(),
            body: "wait longer than the work deadline".into(),
        },
        delivery
            .admission()
            .reserve_send(organization, channel)
            .unwrap(),
    );
    tokio::pin!(sending);
    tokio::time::pause();
    assert!(
        tokio::time::timeout(
            super::super::admission::WORK_TIMEOUT + Duration::from_secs(1),
            &mut sending,
        )
        .await
        .is_err(),
        "admission must not consume the database work deadline"
    );
    drop(held);
    tokio::time::resume();
    assert_eq!(sending.await.unwrap().created_seq, 1);
    assert_eq!(delivery.admission().queued_sends(), 0);
}

#[fukulow_test::test]
async fn send_deadline_includes_pool_acquisition_and_releases_admission(pool: PgPool) {
    send_deadline_at_checkout(pool, false).await;
}

#[fukulow_test::test]
async fn fifo_send_deadline_includes_pool_acquisition_and_releases_admission(pool: PgPool) {
    send_deadline_at_checkout(pool, true).await;
}

async fn send_deadline_at_checkout(pool: PgPool, fifo: bool) {
    let (_, organization, sender, channel, _) = fixture(&pool).await;
    let app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let first = app_pool.acquire().await.unwrap();
    let mut state = AppState::with_test_pool(pool.clone());
    state.message_delivery = Delivery::new(app_pool.clone(), 0, Default::default());
    if fifo {
        state.message_delivery.enable_send_fifo();
    }
    let delivery = &state.message_delivery;
    let task = {
        let state = state.clone();
        tokio::spawn(async move {
            let delivery = &state.message_delivery;
            let mut waiter = delivery
                .admission()
                .reserve_send(organization, channel)
                .unwrap();
            let _work = delivery.handoff_writer(&mut waiter);
            persist(
                &state,
                organization,
                (sender, 0),
                channel,
                SendMessageRequest {
                    history_generation: None,
                    reply_to: None,
                    topic_name: None,
                    client_message_id: Uuid::new_v4(),
                    body: "pool wait".into(),
                },
                waiter,
            )
            .await
        })
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while delivery.admission().available_permits() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    tokio::time::pause();
    tokio::time::advance(super::super::admission::WORK_TIMEOUT).await;
    tokio::time::resume();
    assert!(matches!(
        task.await.unwrap(),
        Err(MessageError::Internal(
            crate::database::InternalError::Deadline
        ))
    ));
    assert_eq!(delivery.admission().available_permits(), 1);
    assert_eq!(delivery.admission().queued_sends(), 0);
    drop(first);
    let mut waiter = delivery
        .admission()
        .reserve_send(organization, channel)
        .unwrap();
    let _work = delivery.handoff_writer(&mut waiter);
    let message = persist(
        &state,
        organization,
        (sender, 0),
        channel,
        SendMessageRequest {
            history_generation: None,
            reply_to: None,
            topic_name: None,
            client_message_id: Uuid::new_v4(),
            body: "after timeout".into(),
        },
        waiter,
    )
    .await
    .unwrap();
    assert_eq!(message.created_seq, 1);
}
