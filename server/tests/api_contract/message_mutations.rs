use super::document::{
    assert_error_body_ref, assert_retry_after_schema, committed_openapi, has_required_property,
};
use fukulow_api::{DeleteMessageRequest, EditMessageRequest};
use serde_json::{Value, json};
use uuid::Uuid;

#[test]
fn edit_and_delete_openapi_describe_mutation_outcomes_errors_and_optional_edited_at() {
    let doc = committed_openapi();
    let schemas = &doc["components"]["schemas"];
    let message = &schemas["Message"];
    assert!(!has_required_property(message, "edited_at"));
    assert_eq!(message["properties"]["edited_at"]["type"], "string");
    assert_eq!(message["properties"]["edited_at"]["format"], "date-time");
    assert_eq!(
        schemas["MessageStateKind"]["enum"],
        json!(["create", "edit", "delete"])
    );
    let outcome = &schemas["MessageMutationResponse"];
    assert_eq!(
        outcome["required"],
        json!([
            "operation_id",
            "outcome_version",
            "outcome_deleted",
            "message"
        ])
    );
    assert_eq!(outcome["properties"]["operation_id"]["format"], "uuid");
    assert_eq!(outcome["properties"]["outcome_version"]["minimum"], 1);
    assert_eq!(outcome["properties"]["outcome_deleted"]["type"], "boolean");
    assert_eq!(
        outcome["properties"]["message"]["$ref"],
        "#/components/schemas/Message"
    );
    let send_body = &schemas["SendMessageRequest"]["properties"]["body"];
    assert_eq!(
        schemas["EditMessageRequest"]["properties"]["body"],
        *send_body
    );
    assert!(
        schemas["DeleteMessageRequest"]["properties"]
            .get("body")
            .is_none()
    );
    for (suffix, schema_name) in [
        ("edit", "EditMessageRequest"),
        ("delete", "DeleteMessageRequest"),
    ] {
        let schema = &schemas[schema_name];
        assert_eq!(schema["additionalProperties"], false);
        assert!(!has_required_property(schema, "history_generation"));
        assert!(has_required_property(schema, "operation_id"));
        assert!(has_required_property(schema, "expected_version"));
        assert_eq!(schema["properties"]["operation_id"]["format"], "uuid");
        assert_eq!(schema["properties"]["expected_version"]["format"], "int64");
        assert_eq!(schema["properties"]["expected_version"]["minimum"], 1);
        let route = &doc["paths"]
            [format!("/api/v1/orgs/{{org}}/channels/{{id}}/messages/{{message_id}}/{suffix}")]["post"];
        assert_eq!(route["security"], json!([{"cookie":[]}, {"bearer":[]}]));
        assert_eq!(
            route["requestBody"]["content"]["application/json"]["schema"]["$ref"],
            format!("#/components/schemas/{schema_name}")
        );
        let responses = &route["responses"];
        assert_eq!(
            responses["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/MessageMutationResponse"
        );
        for code in [
            "400", "401", "403", "404", "409", "413", "415", "429", "500", "503",
        ] {
            assert_error_body_ref(&responses[code]);
        }
        assert_eq!(
            responses["403"]["description"],
            format!("{suffix}_not_allowed")
        );
        let conflicts = responses["409"]["description"].as_str().unwrap();
        for reason in [
            "operation_conflict",
            "channel_archived",
            "message_deleted",
            "version_conflict",
            "history_generation_changed",
        ] {
            assert!(conflicts.contains(reason), "{suffix}: {reason}");
        }
        for reason in ["dm_peer_deactivated", "dm_peer_access_lapsed"] {
            assert_eq!(
                conflicts.contains(reason),
                suffix == "edit",
                "{suffix}: {reason}"
            );
        }
        assert_eq!(responses["429"]["description"], "send_rate_limited");
        for code in ["429", "503"] {
            assert_retry_after_schema(
                &responses[code]["headers"]["Retry-After"]["schema"],
                format_args!("{suffix} {code}"),
            );
        }
        assert!(
            responses["500"]["description"]
                .as_str()
                .unwrap()
                .contains("unknown COMMIT outcome")
        );
        assert!(
            responses["503"]["description"]
                .as_str()
                .unwrap()
                .contains("message_writes_disabled")
        );
    }
}

#[test]
fn edit_and_delete_request_types_reject_unknown_fields() {
    let base = json!({"operation_id": Uuid::new_v4(), "expected_version": 1});
    let mut edit = base.clone();
    edit["body"] = json!("keep whitespace ");
    assert!(
        serde_json::from_value::<DeleteMessageRequest>(base)
            .unwrap()
            .history_generation
            .is_none()
    );
    assert_eq!(
        serde_json::from_value::<EditMessageRequest>(edit.clone())
            .unwrap()
            .body,
        "keep whitespace "
    );
    assert!(serde_json::from_value::<DeleteMessageRequest>(edit.clone()).is_err());
    edit["unknown"] = Value::Null;
    assert!(serde_json::from_value::<EditMessageRequest>(edit).is_err());
}
