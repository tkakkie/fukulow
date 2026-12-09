use std::collections::BTreeSet;

use axum::{body::Body, http::Request};
use fukulow_server::{
    app,
    messages::Message,
    realtime::{
        CLOSE_ORGANIZATION_UNAVAILABLE, CLOSE_QUEUE_OVERFLOW, CLOSE_SESSION_ENDED, ClientMessage,
        ServerEvent,
    },
};
use serde::Serialize;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use crate::app_state;

use super::document::{generated_openapi, has_required_property};

fn assert_variant_contract<T: Serialize>(root: &str, variants: &[(T, &str)]) {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    let union = &schemas[root];
    assert_eq!(union["discriminator"]["propertyName"], "type");
    let mapping = union["discriminator"]["mapping"].as_object().unwrap();
    assert_eq!(union["oneOf"].as_array().unwrap().len(), variants.len());
    let representative = |reference: &str| {
        let schema = document
            .pointer(reference.strip_prefix('#').unwrap())
            .unwrap();
        // The Message discriminator entry groups two shapes. These cases use
        // its state envelope, and the Move contract test checks the other branch.
        if let Some(branch) = schema
            .pointer("/allOf/0/oneOf/0/$ref")
            .and_then(Value::as_str)
        {
            document.pointer(branch.strip_prefix('#').unwrap()).unwrap()
        } else {
            schema
        }
    };
    let mut schema_tags = BTreeSet::new();
    for variant in union["oneOf"].as_array().unwrap() {
        let reference = variant["$ref"].as_str().unwrap();
        let schema = representative(reference);
        assert!(has_required_property(schema, "type"));
        let tags = schema["properties"]["type"]["enum"].as_array().unwrap();
        assert_eq!(tags.len(), 1);
        let tag = tags[0].as_str().unwrap();
        assert!(schema_tags.insert(tag));
        assert_eq!(mapping[tag], reference);
    }
    let mut serialized_tags = BTreeSet::new();
    for (variant, expected) in variants {
        let serialized = serde_json::to_value(variant).unwrap();
        assert_eq!(serialized["type"], *expected);
        assert!(serialized_tags.insert(*expected));
        let reference = mapping[*expected].as_str().unwrap();
        let schema = representative(reference);
        for field in schema["required"].as_array().unwrap() {
            assert!(
                serialized.get(field.as_str().unwrap()).is_some(),
                "{serialized}"
            );
        }
    }
    assert_eq!(schema_tags, serialized_tags);
    assert_eq!(mapping.len(), serialized_tags.len());
}

#[test]
fn websocket_variants_serialize_with_the_schema_discriminators() {
    let channel_id = Uuid::from_u128(1);
    assert_variant_contract(
        "ClientMessage",
        &[
            (
                ClientMessage::Subscribe {
                    history_generation: None,
                    channel_id,
                    after_seq: 0,
                },
                "subscribe",
            ),
            (ClientMessage::Unsubscribe { channel_id }, "unsubscribe"),
        ],
    );
    let message = Message {
        history_generation: uuid::Uuid::nil(),
        id: Uuid::from_u128(2),
        channel_id,
        created_seq: 1,
        version: 1,
        deleted: false,
        client_message_id: Uuid::from_u128(3),
        sender: Uuid::from_u128(4),
        body: Some("hello".into()),
        created_at: "2026-11-09T00:00:00Z".into(),
        edited_at: None,
        topic_id: None,
        reply_to: None,
        reply_root_id: None,
        mentions: Some(Vec::new()),
        reactions: None,
        my_reactions: None,
        reactions_version: None,
    };
    assert_eq!(
        serde_json::to_value(&message).unwrap()["topic_id"],
        Value::Null
    );
    assert_variant_contract(
        "ServerEvent",
        &[
            (ServerEvent::DmListChanged, "dm_list_changed"),
            (
                ServerEvent::SectionsChanged {
                    generation: i64::MAX.to_string(),
                },
                "sections_changed",
            ),
            (ServerEvent::ActivityReady, "activity_ready"),
            (ServerEvent::ActivityReset, "activity_reset"),
            (
                ServerEvent::ChannelActivity { channel_id, seq: 1 },
                "channel_activity",
            ),
            (
                ServerEvent::ReadPositionChanged {
                    channel_id,
                    topic_id: None,
                    read_seq: 0,
                },
                "read_position_changed",
            ),
            (
                ServerEvent::ChannelAccessGained { channel_id },
                "channel_access_gained",
            ),
            (
                ServerEvent::ChannelAccessRevoked { channel_id },
                "channel_access_revoked",
            ),
            (ServerEvent::ChannelListChanged, "channel_list_changed"),
            (
                ServerEvent::ChannelMembersChanged { channel_id },
                "channel_members_changed",
            ),
            (ServerEvent::MembersChanged, "members_changed"),
            (
                ServerEvent::Message {
                    seq: message.created_seq,
                    kind: fukulow_api::MessageStateKind::Create,
                    message,
                },
                "message",
            ),
            (
                ServerEvent::ChannelAccessLost { channel_id },
                "channel_access_lost",
            ),
            (
                ServerEvent::Subscribed {
                    history_generation: uuid::Uuid::nil(),
                    channel_id,
                    caught_up_seq: 1,
                },
                "subscribed",
            ),
            (
                ServerEvent::Error {
                    code: "test_error".into(),
                    channel_id: None,
                },
                "error",
            ),
        ],
    );
    let without_channel = serde_json::to_value(ServerEvent::Error {
        code: "test_error".into(),
        channel_id: None,
    })
    .unwrap();
    assert!(without_channel.get("channel_id").is_none());
    let with_channel = serde_json::to_value(ServerEvent::Error {
        code: "test_error".into(),
        channel_id: Some(channel_id),
    })
    .unwrap();
    assert_eq!(with_channel["channel_id"], json!(channel_id));
    assert_eq!(CLOSE_QUEUE_OVERFLOW, 4008);
    assert_eq!(CLOSE_SESSION_ENDED, 4001);
    assert_eq!(CLOSE_ORGANIZATION_UNAVAILABLE, 4003);
}

#[test]
fn sections_changed_contract_carries_only_a_decimal_generation() {
    let document = generated_openapi();
    let schema = &document["components"]["schemas"]["SectionsChanged"];
    assert_eq!(schema["required"], json!(["generation", "type"]));
    assert_eq!(schema["properties"].as_object().unwrap().len(), 2);
    let generation = &schema["properties"]["generation"];
    assert_eq!(generation["type"], "string");
    assert_eq!(generation["pattern"], "^(0|[1-9][0-9]*)$");
    assert_eq!(generation["maxLength"], 19);
    assert_eq!(
        serde_json::to_value(ServerEvent::SectionsChanged {
            generation: i64::MAX.to_string(),
        })
        .unwrap(),
        json!({"type":"sections_changed", "generation":"9223372036854775807"})
    );
}

#[tokio::test]
async fn websocket_upgrade_requires_authentication_without_database_access() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    let router = app(app_state(pool), Default::default());
    for (method, path) in [(
        "GET",
        "/api/v1/orgs/00000000-0000-0000-0000-000000000000/ws",
    )] {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("host", "chat.example")
                    .header("origin", "https://chat.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 401, "{method} {path}");
    }
}

#[test]
fn message_state_wire_has_creation_version_and_body_free_tombstones() {
    let schema = generated_openapi();
    let message_schema = &schema["components"]["schemas"]["Message"];
    let required = message_schema["required"].as_array().unwrap();
    for field in ["created_seq", "version", "deleted"] {
        assert!(required.contains(&json!(field)));
    }
    assert!(message_schema["properties"].get("seq").is_none());
    for field in ["body", "mentions"] {
        assert!(!required.contains(&json!(field)));
    }
    let mut message: Message = serde_json::from_value(json!({
        "history_generation":Uuid::nil(), "id":Uuid::from_u128(1), "channel_id":Uuid::from_u128(2),
        "client_message_id":Uuid::from_u128(3), "sender":Uuid::from_u128(4),
        "created_seq":1, "version":1, "deleted":false, "body":"original", "mentions":[],
        "created_at":"2026-11-17T00:00:00Z", "topic_id":null, "reply_to":null, "reply_root_id":null
    }))
    .unwrap();
    let live = serde_json::to_value(&message).unwrap();
    assert_eq!(live["body"], "original");
    assert_eq!(live["mentions"], json!([]));
    message.version = 7;
    message.deleted = true;
    message.body = None;
    message.mentions = None;
    let tombstone = serde_json::to_value(ServerEvent::Message {
        seq: 1,
        kind: fukulow_api::MessageStateKind::Create,
        message,
    })
    .unwrap();
    assert_eq!(tombstone["seq"], 1);
    assert_eq!(tombstone["message"]["created_seq"], 1);
    assert_eq!(tombstone["message"]["version"], 7);
    assert_eq!(tombstone["message"]["deleted"], true);
    for field in ["body", "mentions", "excerpt", "seq"] {
        assert!(tombstone["message"].get(field).is_none());
    }
}

#[test]
fn message_state_envelope_rejects_move_with_a_full_message() {
    let api = generated_openapi();
    let schemas = &api["components"]["schemas"];
    assert_eq!(
        schemas["MessageStateEvent"]["properties"]["kind"]["$ref"],
        "#/components/schemas/MessageStateKind"
    );
    assert_eq!(
        schemas["MessageStateKind"]["enum"],
        json!(["create", "edit", "delete"])
    );
    assert_eq!(schemas["MessageMoveEvent"]["additionalProperties"], false);
    let channel = Uuid::from_u128(1);
    let root = Uuid::from_u128(2);
    let message = Message {
        history_generation: Uuid::nil(),
        id: root,
        channel_id: channel,
        created_seq: 1,
        version: 1,
        deleted: false,
        client_message_id: Uuid::from_u128(3),
        sender: Uuid::from_u128(4),
        body: Some("original".into()),
        created_at: "2026-11-18T00:00:00Z".into(),
        edited_at: None,
        topic_id: None,
        reply_to: None,
        reply_root_id: None,
        mentions: Some(Vec::new()),
        reactions: None,
        my_reactions: None,
        reactions_version: None,
    };
    let mut state = json!({"type":"message","kind":"create","seq":1,"message":message});
    assert!(matches!(
        serde_json::from_value::<ServerEvent>(state.clone()),
        Ok(ServerEvent::Message { .. })
    ));
    state["kind"] = json!("move");
    assert!(serde_json::from_value::<ServerEvent>(state).is_err());
    let mut event = json!({
        "type":"message","kind":"move","history_generation":Uuid::nil(),"channel_id":channel,
        "seq":2,"version":2,"root_id":root,"source_topic_id":null,
        "destination_topic_id":Uuid::from_u128(5),"operation_id":Uuid::from_u128(6),
    });
    assert!(matches!(
        serde_json::from_value::<ServerEvent>(event.clone()),
        Ok(ServerEvent::Move(_))
    ));
    event["message"] = json!(message);
    assert!(serde_json::from_value::<ServerEvent>(event).is_err());
}

#[test]
fn reaction_wire_uses_the_shared_emoji_catalog_and_keeps_search_fields_optional() {
    let api = generated_openapi();
    let schemas = &api["components"]["schemas"];
    let emoji = fukulow_server::messages::reactions::ReactionEmojiSet::load_embedded().unwrap();
    assert_eq!(
        schemas["ReactionEmoji"]["enum"],
        json!(emoji.iter().collect::<Vec<_>>())
    );
    let reference = "#/components/schemas/ReactionEmoji";
    assert_eq!(
        schemas["MessageReactionEvent"]["properties"]["emoji"]["$ref"],
        reference
    );
    assert_eq!(
        schemas["ReactionCount"]["properties"]["emoji"]["$ref"],
        reference
    );
    assert_eq!(
        schemas["Message"]["properties"]["my_reactions"]["items"]["$ref"],
        reference
    );
    assert_eq!(
        schemas["MessageReactionEvent"]["additionalProperties"],
        false
    );
    assert!(
        schemas["MessageReactionEvent"]["properties"]
            .get("my_reactions")
            .is_none()
    );
    for field in ["reactions", "my_reactions", "reactions_version"] {
        assert!(
            !schemas["Message"]["required"]
                .as_array()
                .unwrap()
                .contains(&json!(field))
        );
    }
}
