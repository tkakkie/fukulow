use crate::{
    AppState,
    auth::{
        Role,
        members::test_support::{account, body, org, org_fn, req},
    },
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

#[fukulow_test::test]
async fn every_role_rest_channel_denials_and_grants_have_positive_controls(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let foreign = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let mut channels = Vec::new();
    for visibility in ["public", "private"] {
        let r = req(
            &app,
            "POST",
            &format!("/api/v1/orgs/{org}/channels"),
            Some(&owner),
            json!({"name":visibility,"visibility":visibility}),
        )
        .await;
        let c = body(r).await;
        let id = c["id"].as_str().unwrap().parse::<Uuid>().unwrap();
        let r = req(
            &app,
            "POST",
            &format!("/api/v1/orgs/{org}/channels/{id}/messages"),
            Some(&owner),
            json!({"client_message_id":Uuid::new_v4(),"body":"seed","topic_name":"Topic"}),
        )
        .await;
        assert_eq!(r.status(), StatusCode::CREATED);
        let message = body(r).await;
        channels.push((
            id,
            visibility,
            message["topic_id"].as_str().unwrap().to_owned(),
        ));
    }
    for role in crate::auth::ALL_ROLES {
        let (_, member, _, token) = account(&pool, org, role).await;
        for (channel, visibility, topic) in &channels {
            for grant in [false, true] {
                if grant {
                    sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)").bind(org).bind(channel).bind(member).execute(&pool).await.unwrap();
                }
                let allowed = grant || (*visibility == "public" && role != Role::Guest);
                for suffix in [
                    "messages".to_string(),
                    "timeline".into(),
                    "topics".into(),
                    format!("topics/{topic}"),
                    format!("topics/{topic}/messages"),
                ] {
                    let r = req(
                        &app,
                        "GET",
                        &format!("/api/v1/orgs/{org}/channels/{channel}/{suffix}"),
                        Some(&token),
                        Value::Null,
                    )
                    .await;
                    assert_eq!(
                        r.status(),
                        if allowed {
                            StatusCode::OK
                        } else {
                            StatusCode::NOT_FOUND
                        }
                    );
                    if !allowed {
                        assert_eq!(body(r).await["error"], "channel not found");
                    }
                }
                let r = req(
                    &app,
                    "POST",
                    &format!("/api/v1/orgs/{org}/channels/{channel}/messages"),
                    Some(&token),
                    json!({"client_message_id":Uuid::new_v4(),"body":"role control"}),
                )
                .await;
                assert_eq!(
                    r.status(),
                    if allowed {
                        StatusCode::CREATED
                    } else {
                        StatusCode::NOT_FOUND
                    }
                );
            }
            let r = req(
                &app,
                "GET",
                &format!("/api/v1/orgs/{foreign}/channels/{channel}/messages"),
                Some(&token),
                Value::Null,
            )
            .await;
            assert_eq!(r.status(), StatusCode::NOT_FOUND);
            assert_eq!(body(r).await["error"], "organization_unavailable");
        }
    }
}
