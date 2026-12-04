use serde_json::json;

use super::document::{
    assert_error_body_ref, assert_retry_after_schema, committed_openapi, generated_openapi,
    has_required_property,
};

#[test]
fn newer_projection_openapi_documents_the_shared_continuation() {
    let document = generated_openapi();
    for route in ["timeline", "topics"] {
        let get =
            &document["paths"][format!("/api/v1/orgs/{{org}}/channels/{{id}}/{route}")]["get"];
        let after = get["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|param| param["name"] == "after_position")
            .unwrap();
        assert_eq!(after["in"], "query");
        assert_eq!(after["required"], false);
        assert_eq!(after["schema"]["minimum"], 0);
        let description = after["description"].as_str().unwrap();
        assert!(description.contains("Requires as_of_seq and excludes before_position"));
        let success = get["responses"]["200"]["description"].as_str().unwrap();
        assert!(success.contains("after_position (newer)"));
        assert!(success.contains("has_more follows the requested direction"));
    }
}

#[test]
fn mention_contract_requires_one_shared_set_and_nonnegative_counts() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        let schemas = &document["components"]["schemas"];
        assert!(!has_required_property(&schemas["Message"], "mentions"));
        assert_eq!(
            schemas["Message"]["properties"]["mentions"]["items"]["$ref"],
            "#/components/schemas/Mention"
        );
        assert_eq!(schemas["Mention"]["required"], json!(["member_id", "name"]));
        let channel = &schemas["UnreadChannel"]["allOf"][1];
        for (shape, field) in [
            (channel, "mention_unread_count"),
            (channel, "main_mention_unread_count"),
            (&schemas["TopicSummary"], "mention_unread_count"),
        ] {
            assert!(has_required_property(shape, field));
            assert_eq!(shape["properties"][field]["minimum"], 0);
        }
        let event_names = schemas["ServerEvent"]["discriminator"]["mapping"]
            .as_object()
            .unwrap();
        assert!(!event_names.keys().any(|name| name.contains("mention")));
    }
}

#[test]
fn author_lookup_contract_bounds_input_and_retains_deactivated_identity() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        let schemas = &document["components"]["schemas"];
        assert_eq!(
            schemas["AuthorLookupRequest"]["properties"]["ids"]["maxItems"],
            100
        );
        assert_eq!(schemas["AuthorLookupRequest"]["required"], json!(["ids"]));
        assert_eq!(
            schemas["AuthorLookupRequest"]["additionalProperties"],
            false
        );
        assert_eq!(
            schemas["DisplayIdentity"]["required"],
            json!(["id", "name", "deactivated"])
        );
        assert_eq!(
            schemas["DisplayIdentity"]["properties"]["deactivated"]["type"],
            "boolean"
        );
        let operation = &document["paths"]["/api/v1/orgs/{org}/message-authors"]["post"];
        assert_eq!(
            operation["responses"]["400"]["content"]["application/json"]["schema"],
            json!({"$ref":"#/components/schemas/ErrorBody"})
        );
        assert_eq!(
            operation["responses"]["200"]["content"]["application/json"]["schema"],
            json!({"$ref":"#/components/schemas/AuthorIdentities"})
        );
    }
}

#[test]
fn search_contract_requires_query_and_documents_results_and_errors() {
    let document = generated_openapi();
    let operation = &document["paths"]["/api/v1/orgs/{org}/search"]["get"];
    let parameters = operation["parameters"].as_array().unwrap();
    for (name, required) in [("q", true), ("channel_id", false), ("cursor", false)] {
        let parameter = parameters.iter().find(|p| p["name"] == name).unwrap();
        assert_eq!(parameter["in"], "query");
        assert_eq!(parameter["required"], required);
    }
    let responses = &operation["responses"];
    assert_eq!(
        responses["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/SearchPage"
    );
    for status in ["400", "401", "404", "429", "503"] {
        assert_error_body_ref(&responses[status]);
    }
    assert!(
        responses["429"]["description"]
            .as_str()
            .unwrap()
            .contains("search_rate_limited")
    );
    let schemas = &document["components"]["schemas"];
    let page = &schemas["SearchPage"]["properties"];
    assert_eq!(page["hits"]["maxItems"], 20);
    assert_eq!(page["next_cursor"]["type"], json!(["string", "null"]));
    assert_eq!(
        schemas["SearchHit"]["properties"]["message"]["$ref"],
        "#/components/schemas/Message"
    );
    assert_eq!(schemas["ChannelKind"]["enum"], json!(["channel", "dm"]));
}

#[test]
fn send_and_topic_admission_retry_after_is_at_least_one_second() {
    let document = generated_openapi();
    for (path, method) in [
        ("/api/v1/orgs/{org}/channels/{id}/messages", "post"),
        ("/api/v1/orgs/{org}/channels/{id}/timeline", "get"),
        (
            "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/chain",
            "get",
        ),
        ("/api/v1/orgs/{org}/channels/{id}/topics", "get"),
        ("/api/v1/orgs/{org}/channels/{id}/topics/{topic_id}", "get"),
        (
            "/api/v1/orgs/{org}/channels/{id}/topics/{topic_id}/messages",
            "get",
        ),
    ] {
        let schema = &document["paths"][path][method]["responses"]["503"]["headers"]["Retry-After"]
            ["schema"];
        assert_retry_after_schema(schema, format_args!("{method} {path}"));
    }
}

#[test]
fn topic_openapi_contract_includes_all_shapes_and_discriminators() {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    assert_eq!(
        schemas["Message"]["properties"]["topic_id"]["type"],
        json!(["string", "null"])
    );
    assert_eq!(
        schemas["Message"]["properties"]["topic_id"]["format"],
        "uuid"
    );
    assert!(has_required_property(&schemas["Message"], "topic_id"));
    assert!(
        schemas["SendMessageRequest"]["properties"]
            .get("topic_id")
            .is_none()
    );
    assert_eq!(schemas["SendMessageRequest"]["additionalProperties"], false);
    let item = &schemas["TimelineItem"];
    assert_eq!(item["discriminator"]["propertyName"], "kind");
    assert_eq!(
        item["discriminator"]["mapping"],
        json!({"message":"#/components/schemas/TimelineMessage","topic":"#/components/schemas/TimelineTopic"})
    );
    assert_eq!(
        schemas["TimelineMessage"]["properties"]["kind"]["enum"],
        json!(["message"])
    );
    assert_eq!(
        schemas["TimelineTopic"]["properties"]["kind"]["enum"],
        json!(["topic"])
    );
    assert_eq!(
        schemas["TopicSummary"]["required"]
            .as_array()
            .unwrap()
            .len(),
        9
    );
    for (route, shape) in [
        ("timeline", "TimelinePage"),
        ("topics", "TopicPage"),
        ("topics/{topic_id}", "TopicSummaryResponse"),
        ("topics/{topic_id}/messages", "MessagePage"),
    ] {
        let path = format!("/api/v1/orgs/{{org}}/channels/{{id}}/{route}");
        assert_eq!(
            document["paths"][path]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
                ["$ref"],
            format!("#/components/schemas/{shape}")
        );
    }
}

#[test]
fn unread_openapi_exposes_positions_counts_and_scoped_monotonic_updates() {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    assert_eq!(schemas["MarkReadRequest"]["additionalProperties"], false);
    assert_eq!(
        schemas["MarkReadRequest"]["properties"]["read_seq"]["minimum"],
        0
    );
    assert_eq!(
        schemas["ReadPosition"]["required"],
        json!(["history_generation", "read_seq"])
    );
    let channel = &schemas["UnreadChannel"]["allOf"][1];
    for field in ["as_of_seq", "read_seq", "main_unread_count", "unread_count"] {
        assert!(has_required_property(channel, field));
        assert_eq!(channel["properties"][field]["type"], "integer");
        assert_eq!(channel["properties"][field]["format"], "int64");
    }
    for field in ["read_seq", "unread_count"] {
        assert!(has_required_property(&schemas["TopicSummary"], field));
    }
    for suffix in ["read", "topics/{topic_id}/read"] {
        let path = format!("/api/v1/orgs/{{org}}/channels/{{id}}/{suffix}");
        let operation = &document["paths"][path]["put"];
        assert_eq!(
            operation["requestBody"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/MarkReadRequest"
        );
        assert_eq!(
            operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/ReadPosition"
        );
        assert_eq!(operation["security"], json!([{"cookie":[]},{"bearer":[]}]));
        assert!(
            operation["responses"]["404"]["description"]
                .as_str()
                .unwrap()
                .contains("organization_unavailable")
        );
    }
    assert_eq!(
        schemas["ChannelList"]["properties"]["channels"]["items"]["$ref"],
        "#/components/schemas/UnreadChannel"
    );
}

#[test]
fn reply_openapi_contract_has_nullable_membership_send_target_and_bounded_chain_projection() {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    for field in ["reply_to", "reply_root_id"] {
        assert_eq!(
            schemas["Message"]["properties"][field]["type"],
            json!(["string", "null"])
        );
        assert_eq!(schemas["Message"]["properties"][field]["format"], "uuid");
        assert!(has_required_property(&schemas["Message"], field));
    }
    assert_eq!(
        schemas["SendMessageRequest"]["properties"]["reply_to"]["format"],
        "uuid"
    );
    assert!(
        schemas["SendMessageRequest"]["properties"]
            .get("reply_root_id")
            .is_none()
    );
    let operation =
        &document["paths"]["/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/chain"]["get"];
    assert_eq!(
        operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/ReplyChainPage"
    );
    for (name, description) in [
        ("org", "Organization id"),
        ("id", "Channel id"),
        (
            "message_id",
            "Root or descendant Message id in the Reply chain",
        ),
    ] {
        let parameter = operation["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == name)
            .unwrap();
        assert_eq!(parameter["description"], description);
    }
    assert_eq!(
        operation["responses"]["401"]["description"],
        "Missing, invalid, expired, or revoked Account Session credential"
    );
    for (name, minimum, maximum, default) in
        [("after_seq", 0, None, 0), ("limit", 1, Some(200), 50)]
    {
        let parameter = operation["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == name)
            .unwrap();
        assert_eq!(parameter["schema"]["minimum"], minimum);
        assert_eq!(parameter["schema"]["default"], default);
        if let Some(max) = maximum {
            assert_eq!(parameter["schema"]["maximum"], max);
        }
    }
    for status in ["400", "401", "404", "500", "503"] {
        assert_error_body_ref(&operation["responses"][status]);
    }
    for field in ["root_id", "messages", "has_more"] {
        assert!(has_required_property(&schemas["ReplyChainPage"], field));
    }
}

#[test]
fn reply_count_contract_has_bounded_post_baseline_and_uniform_errors() {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    let operation = &document["paths"]["/api/v1/orgs/{org}/channels/{id}/reply-counts"]["post"];
    assert_eq!(operation["security"], json!([{"cookie":[]},{"bearer":[]}]));
    assert_eq!(
        operation["requestBody"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/ReplyCountRequest"
    );
    let ids = &schemas["ReplyCountRequest"]["properties"]["ids"];
    assert_eq!(ids["minItems"], 1);
    assert_eq!(ids["maxItems"], 100);
    assert_eq!(ids["items"]["format"], "uuid");
    assert_eq!(
        schemas["ReplyCountPage"]["properties"]["as_of_seq"]["minimum"],
        0
    );
    assert_eq!(
        schemas["ReplyCount"]["properties"]["reply_count"]["format"],
        "int64"
    );
    assert_eq!(
        schemas["ReplyCount"]["properties"]["reply_count"]["minimum"],
        0
    );
    for (schema, fields) in [
        ("ReplyCountPage", vec!["as_of_seq", "counts"]),
        ("ReplyCount", vec!["message_id", "root_id", "reply_count"]),
    ] {
        for field in fields {
            assert!(has_required_property(&schemas[schema], field));
        }
    }
    assert_eq!(
        operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/ReplyCountPage"
    );
    for status in ["400", "401", "404", "413", "415", "500", "503"] {
        assert_error_body_ref(&operation["responses"][status]);
    }
    assert!(operation["responses"]["503"]["headers"]["Retry-After"].is_object());
}

#[test]
fn move_contract_shares_the_message_envelope_without_a_message_body() {
    let api = generated_openapi();
    let path = &api["paths"]["/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/move"]["post"];
    assert_eq!(
        path["requestBody"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/MoveChainRequest"
    );
    let responses = &path["responses"];
    assert_eq!(
        responses["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/MoveChainResponse"
    );
    for status in [
        "400", "401", "403", "404", "409", "413", "415", "500", "503",
    ] {
        assert_error_body_ref(&responses[status]);
    }
    let schemas = &api["components"]["schemas"];
    let required = schemas["ReplyChainPage"]["required"].as_array().unwrap();
    assert!(required.contains(&json!("chain_version")));
    assert_eq!(
        schemas["MoveChainRequest"]["allOf"][0]["required"],
        json!(["operation_id", "expected_version"])
    );
    let envelope = &schemas["ServerEvent"]["discriminator"]["mapping"]["message"];
    assert_eq!(envelope, "#/components/schemas/MessageEvent");
    assert_eq!(
        schemas["MessageEvent"]["allOf"][0]["oneOf"],
        json!([
            {"$ref":"#/components/schemas/MessageStateEvent"},
            {"$ref":"#/components/schemas/MessageMoveEvent"},
            {"$ref":"#/components/schemas/MessageReactionEvent"}
        ])
    );
    assert_eq!(schemas["MoveEventKind"]["enum"], json!(["move"]));
    assert_eq!(schemas["MessageEventType"]["enum"], json!(["message"]));
    assert!(
        !schemas["MessageMoveEvent"]["properties"]
            .as_object()
            .unwrap()
            .contains_key("message")
    );
}

#[test]
fn move_request_schema_requires_exactly_one_concrete_destination() {
    let api = generated_openapi();
    let request = &api["components"]["schemas"]["MoveChainRequest"];
    let one_of = request["allOf"][1]["oneOf"].as_array().unwrap();
    assert_eq!(one_of.len(), 2);
    for (branch, key) in one_of.iter().zip(["topic_id", "topic_name"]) {
        assert_eq!(branch["required"], json!([key]));
        assert_eq!(branch["properties"][key]["type"], "string");
    }
}
