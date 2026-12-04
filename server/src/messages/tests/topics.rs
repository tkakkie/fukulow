use super::*;

mod measurement;
mod plan_cache;

pub(super) fn topic_input(key: Uuid, name: &str) -> Value {
    json!({"client_message_id": key, "body": "Topic Message", "topic_name": name})
}

async fn get(app: &Router, token: &str, channel: Uuid, suffix: &str) -> Value {
    let response = request(
        app,
        "GET",
        &format!("/api/v1/channels/{channel}/{suffix}"),
        token,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let mut page = body(response).await;
    assert!(Uuid::parse_str(page["history_generation"].as_str().unwrap()).is_ok());
    assert!(page["observed_seq"].as_i64().unwrap() >= page["as_of_seq"].as_i64().unwrap());
    page.as_object_mut().unwrap().remove("history_generation");
    page.as_object_mut().unwrap().remove("observed_seq");
    if page["messages"].is_array() {
        page.as_object_mut().unwrap().remove("as_of_seq");
        page["messages"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .for_each(crate::test_support::strip_empty_reactions);
    }
    if let Some(items) = page.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            if item["kind"] == "message" {
                crate::test_support::strip_empty_reactions(&mut item["message"]);
            } else {
                crate::test_support::strip_empty_reactions(&mut item["topic"]["latest_message"]);
            }
        }
    }
    if let Some(topics) = page.get_mut("topics").and_then(Value::as_array_mut) {
        for topic in topics {
            crate::test_support::strip_empty_reactions(&mut topic["latest_message"]);
        }
    }
    if page.get("topic").is_some() {
        crate::test_support::strip_empty_reactions(&mut page["topic"]["latest_message"]);
    }
    page
}

pub(super) mod atomicity;
mod denials;
mod page_plans;
mod paging;
mod sends;

mod concurrency;
