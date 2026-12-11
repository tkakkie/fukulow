use super::*;

const NOT_FOUND: StatusCode = StatusCode::NOT_FOUND;

#[fukulow_test::test]
async fn put_checks_private_guest_and_dm_access(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = f.channel(true).await;
    let secret = id(&f.post(private, "private material").await);
    let public = id(&f.post(f.public, "public material").await);
    for actor_role in ["member", "admin", "owner", "guest"] {
        let (actor, token) = f.member(actor_role).await;
        f.deny_save(
            actor,
            &token,
            private,
            secret,
            NOT_FOUND,
            "channel not found",
        )
        .await;
        f.view(&token, &[], 0).await;
        f.grant(private, actor).await;
        f.save(&token, private, secret).await;
        f.view(&token, &[secret], 0).await;
        if actor_role == "guest" {
            f.deny_save(
                actor,
                &token,
                f.public,
                public,
                NOT_FOUND,
                "channel not found",
            )
            .await;
            f.grant(f.public, actor).await;
        }
        f.save(&token, f.public, public).await;
        f.view(&token, &[public, secret], 0).await;
    }

    let (peer, peer_token) = f.member("member").await;
    let dm = create_dm(&f.app, &f.token, peer).await;
    let conversation = id(&f.post(dm, "pair only").await);
    for outsider_role in ["member", "owner"] {
        let (outsider, token) = f.member(outsider_role).await;
        f.deny_save(
            outsider,
            &token,
            dm,
            conversation,
            NOT_FOUND,
            "channel not found",
        )
        .await;
        f.save(&token, f.public, public).await;
    }
    f.save(&peer_token, dm, conversation).await;
    assert_eq!(
        f.view(&peer_token, &[conversation], 0).await["items"][0]["channel_kind"],
        "dm"
    );

    deactivate(&f.pools.admin, f.org, peer, true).await;
    f.deny_save(
        peer,
        &peer_token,
        dm,
        conversation,
        NOT_FOUND,
        "channel not found",
    )
    .await;
    f.view(&peer_token, &[], 1).await;
    let renew = request(
        &f.app,
        "POST",
        "/api/v1/dms",
        &f.token,
        json!({"member_id": peer, "renew": true}),
    )
    .await;
    assert_eq!(ok(renew).await["id"], json!(dm));
    f.save(&peer_token, dm, conversation).await;
    f.view(&peer_token, &[conversation], 0).await;
}

#[fukulow_test::test]
async fn target_and_owner_are_tenant_scoped(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = id(&f.post(f.public, "own organization").await);
    let wrong = f.channel(false).await;
    let foreign = organization(&f.pools.admin).await;
    let actor = Uuid::new_v4();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) SELECT $2,$3,account_id,name,role FROM users WHERE organization_id=$1 AND id=$4")
        .bind(f.org).bind(foreign).bind(actor).bind(f.author).execute(&f.pools.admin).await.unwrap();
    let foreign_channel = Uuid::new_v4();
    channel(&f.pools.admin, foreign, foreign_channel, actor, false).await;
    channel(&f.pools.admin, foreign, f.public, actor, false).await;
    let foreign_message: Uuid = sqlx::query_scalar(
        "INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
         VALUES ($1,gen_random_uuid(),$2,1,$3,gen_random_uuid(),'foreign content') RETURNING id",
    )
    .bind(foreign)
    .bind(f.public)
    .bind(actor)
    .fetch_one(&f.pools.admin)
    .await
    .unwrap();
    for (channel, message) in [
        (wrong, message),
        (foreign_channel, foreign_message),
        (f.public, foreign_message),
        (Uuid::new_v4(), message),
    ] {
        f.deny_save(
            f.author,
            &f.token,
            channel,
            message,
            NOT_FOUND,
            "channel not found",
        )
        .await;
    }
    f.save(&f.token, f.public, message).await;
    f.unsave(&f.token, wrong, message).await;
    f.view(&f.token, &[message], 0).await;
    for (suffix, expected) in [
        (
            "",
            json!({"items": [], "next_cursor": null, "unavailable_count": 0}),
        ),
        ("/ids", json!({"message_ids": [], "unavailable_count": 0})),
    ] {
        assert_eq!(
            ok(call(&f.app, "GET", &personal(foreign, suffix), &f.token).await).await,
            expected
        );
    }
    no_content(
        call(
            &f.app,
            "PUT",
            &target(foreign, f.public, foreign_message),
            &f.token,
        )
        .await,
    )
    .await;
    assert_eq!(
        ok(call(&f.app, "GET", &personal(foreign, "/ids"), &f.token).await).await["message_ids"],
        json!([foreign_message])
    );
    f.view(&f.token, &[message], 0).await;
    for actor_role in ["member", "admin", "owner"] {
        let (other, token) = f.member(actor_role).await;
        f.view(&token, &[], 0).await;
        f.unsave(&token, f.public, message).await;
        f.clear(&token, 0).await;
        assert!(f.rows(other).await.is_empty());
        assert_eq!(f.rows(f.author).await, [message]);
        f.save(&token, f.public, message).await;
        f.view(&token, &[message], 0).await;
        f.unsave(&token, f.public, message).await;
        assert_eq!(f.rows(f.author).await, [message]);
    }
}

#[fukulow_test::test]
async fn auth_and_input_precedence(pool: PgPool) {
    use crate::{auth::SessionFirstOrganizationAuth, messages::saved::handlers};
    use axum::{
        extract::{Path, Query, State},
        response::IntoResponse,
    };
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let message = id(&f.post(private, "unavailable rows stay owned").await);
    let live = id(&f.post(f.public, "another target").await);
    f.grant(private, actor).await;
    f.save(&token, private, message).await;
    let existing = f.target(private, message);
    let new = f.target(f.public, live);
    let list = f.personal("");
    let ids = f.personal("/ids");
    let unavailable = f.personal("/unavailable");
    let invalid = format!("/api/v1/orgs/bad/channels/{private}/messages/bad/saved");
    let unknown = Uuid::new_v4();
    for (method, path) in [
        ("PUT", &new),
        ("DELETE", &existing),
        ("GET", &list),
        ("GET", &ids),
        ("DELETE", &unavailable),
        ("PUT", &invalid),
    ] {
        for credential in ["", "invalid"] {
            error(
                call(&f.app, method, &format!("{path}?bad=1"), credential).await,
                StatusCode::UNAUTHORIZED,
                "invalid credentials",
            )
            .await;
        }
    }
    for method in ["PUT", "DELETE"] {
        for malformed in [
            invalid.clone(),
            format!("/api/v1/orgs/{unknown}/channels/bad/messages/{message}/saved"),
        ] {
            error(
                call(&f.app, method, &malformed, &token).await,
                StatusCode::BAD_REQUEST,
                "invalid input",
            )
            .await;
        }
        error(
            call(&f.app, method, &target(unknown, private, message), &token).await,
            NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    for (method, path) in [
        ("PUT", &new),
        ("DELETE", &existing),
        ("GET", &list),
        ("GET", &ids),
        ("DELETE", &unavailable),
    ] {
        error(
            call(&f.app, method, &format!("{path}?member_id={actor}"), &token).await,
            StatusCode::BAD_REQUEST,
            "invalid input",
        )
        .await;
    }
    for suffix in ["?cursor=bad", "/ids?cursor=bad"] {
        error(
            call(&f.app, "GET", &personal(unknown, suffix), &token).await,
            NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    error(
        call(
            &f.app,
            "DELETE",
            &personal(unknown, "/unavailable?bad=1"),
            &token,
        )
        .await,
        StatusCode::BAD_REQUEST,
        "invalid input",
    )
    .await;
    f.view(&token, &[message], 0).await;
    let stale = captured_auth(&f.pools.app, &token).await;
    deactivate(&f.pools.admin, f.org, actor, false).await;
    for (method, path) in [
        ("PUT", &new),
        ("DELETE", &existing),
        ("GET", &list),
        ("GET", &ids),
        ("DELETE", &unavailable),
    ] {
        error(
            call(&f.app, method, path, &token).await,
            NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    assert_eq!(f.rows(actor).await, [message]);
    sqlx::query("UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(actor)
        .execute(&f.pools.admin)
        .await
        .unwrap();
    let auth = || SessionFirstOrganizationAuth(Some(stale.clone()));
    let query = || Ok(Query(serde_json::from_value(json!({})).unwrap()));
    let state = || State(f.state.clone());
    let responses = [
        handlers::save(state(), auth(), Ok(Path((f.org, f.public, live))), query()).await,
        handlers::unsave(
            state(),
            auth(),
            Ok(Path((f.org, private, message))),
            query(),
        )
        .await,
        handlers::list(
            state(),
            auth(),
            Ok(Query(
                serde_json::from_value(json!({"cursor":"bad"})).unwrap(),
            )),
        )
        .await,
        handlers::ids(state(), auth(), query()).await,
        handlers::clear_unavailable(state(), auth(), query()).await,
    ];
    for response in responses {
        error(
            response.into_response(),
            NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    assert_eq!(f.rows(actor).await, [message]);
    f.view(&token, &[], 1).await;
    f.save(&token, f.public, live).await;
    f.clear(&token, 1).await;
    f.view(&token, &[live], 0).await;
    f.unsave(&token, f.public, live).await;
    f.view(&token, &[], 0).await;
}
