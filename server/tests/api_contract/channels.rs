use serde_json::json;

use super::document::{
    assert_error_body_ref, assert_error_body_schema, committed_openapi, generated_openapi,
    has_required_property,
};

#[test]
fn permission_scoped_writes_document_lock_contention() {
    let document = generated_openapi();
    for (method, suffix) in [
        ("patch", "/channels/{id}"),
        ("post", "/channels/{id}/members"),
        ("delete", "/channels/{id}/members/{member_id}"),
        ("patch", "/channels/{id}/members/{member_id}"),
        ("post", "/me/sections"),
        ("patch", "/me/sections/{id}"),
        ("delete", "/me/sections/{id}"),
        ("put", "/me/sections/order"),
        ("put", "/me/channel-sections/{channel_id}"),
        ("put", "/me/channel-mutes/{channel_id}"),
        ("delete", "/me/channel-mutes/{channel_id}"),
        ("put", "/me/section-channel-order"),
    ] {
        let path = format!("/api/v1/orgs/{{org}}{suffix}");
        let response = &document["paths"][&path][method]["responses"]["503"];
        assert_error_body_schema(response, format_args!("{method} {path}"));
        let description = response["description"].as_str().unwrap();
        assert!(
            description.starts_with("lock_contention on a lock timeout"),
            "{method} {path}"
        );
        assert!(description.contains("(no Retry-After)"), "{method} {path}");
        if (method, suffix) == ("delete", "/me/sections/{id}") {
            assert!(description.contains("restart bound is exhausted"));
        }
    }
}

#[test]
fn channel_name_schemas_limit_length_to_1_through_128() {
    let document = generated_openapi();
    for schema in ["Channel", "CreateChannelRequest"] {
        let name = &document["components"]["schemas"][schema]["properties"]["name"];
        assert_eq!(name["maxLength"], 128);
        assert_eq!(name["minLength"], 1);
    }
}

#[test]
fn channel_membership_paths_capabilities_and_channel_only_loss_contract_are_generated() {
    let doc = generated_openapi();
    for (path, method) in [
        ("/api/v1/orgs/{org}/channels/{id}/members", "get"),
        ("/api/v1/orgs/{org}/channels/{id}/members", "post"),
        (
            "/api/v1/orgs/{org}/channels/{id}/members/{member_id}",
            "delete",
        ),
        (
            "/api/v1/orgs/{org}/channels/{id}/members/{member_id}",
            "patch",
        ),
    ] {
        let operation = &doc["paths"][path][method];
        assert!(operation.is_object());
        for status in ["400", "401", "404", "500"] {
            assert_error_body_ref(&operation["responses"][status]);
        }
    }
    let schemas = &doc["components"]["schemas"];
    let properties = schemas["ChannelAccessLost"]["properties"]
        .as_object()
        .unwrap();
    assert_eq!(
        properties.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["channel_id", "type"]
    );
    assert_eq!(
        schemas["ChannelAccessLost"]["required"],
        json!(["channel_id", "type"])
    );
    assert_eq!(
        schemas["AddChannelMemberRequest"]["properties"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
    for name in [
        "can_add_members",
        "can_remove_members",
        "can_leave",
        "can_manage_managers",
    ] {
        assert!(
            schemas["ChannelCapabilities"]["properties"]
                .get(name)
                .is_some()
        );
        assert!(has_required_property(&schemas["ChannelCapabilities"], name));
    }
    assert_eq!(
        schemas["ChangeChannelManagerRequest"]["properties"]["manager"]["type"],
        "boolean"
    );
    assert_eq!(
        schemas["ChangeChannelManagerRequest"]["required"],
        json!(["manager"])
    );
    assert_eq!(
        schemas["ChannelMember"]["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec!["id", "manager", "name", "role"]
    );
    assert!(has_required_property(&schemas["ChannelMember"], "manager"));
    assert_eq!(
        doc["paths"]["/api/v1/orgs/{org}/channels/{id}/members"]["get"]["responses"]["200"]["content"]
            ["application/json"]["schema"]["$ref"],
        "#/components/schemas/ChannelMemberList"
    );
    let patch = &doc["paths"]["/api/v1/orgs/{org}/channels/{id}/members/{member_id}"]["patch"];
    assert_eq!(
        patch["requestBody"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/ChangeChannelManagerRequest"
    );
    for (status, errors) in [
        (
            "400",
            &["channel_manager_private_only", "channel_manager_guest"][..],
        ),
        ("403", &["forbidden"][..]),
        ("404", &["member_not_found", "channel_grant_not_found"][..]),
        ("409", &["last_channel_manager"][..]),
    ] {
        assert_error_body_ref(&patch["responses"][status]);
        let description = patch["responses"][status]["description"].as_str().unwrap();
        for error in errors {
            assert!(description.contains(error));
        }
    }
    assert_eq!(
        schemas["Member"]["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec!["id", "name", "role"]
    );
}

#[test]
fn dm_contract_has_fixed_kind_strict_open_and_separate_discovery_identities() {
    let generated = generated_openapi();
    for doc in [committed_openapi(), generated] {
        let s = &doc["components"]["schemas"];
        assert_eq!(s["OpenDmRequest"]["additionalProperties"], false);
        assert_eq!(s["OpenDmRequest"]["required"], json!(["member_id"]));
        assert_eq!(s["DmKind"]["enum"], json!(["dm"]));
        assert_eq!(s["OrdinaryChannelKind"]["enum"], json!(["channel"]));
        for field in [
            "id",
            "kind",
            "peer",
            "capabilities",
            "as_of_seq",
            "read_seq",
            "main_unread_count",
            "unread_count",
            "mention_unread_count",
        ] {
            assert!(has_required_property(&s["Dm"], field));
        }
        assert!(s["Dm"]["properties"].get("name").is_none());
        assert!(s["Dm"]["properties"].get("visibility").is_none());
        assert_eq!(s["DmDiscovery"]["required"], json!(["id", "kind", "peer"]));
        for status in [
            "200", "201", "400", "401", "403", "404", "413", "415", "500",
        ] {
            assert!(
                doc["paths"]["/api/v1/orgs/{org}/dms"]["post"]["responses"]
                    .get(status)
                    .is_some()
            );
        }
        assert_eq!(s["DmListChanged"]["required"], json!(["type"]));
        assert_eq!(
            s["DmListChanged"]["properties"].as_object().unwrap().len(),
            1
        );
    }
}

#[test]
fn sections_contract_keeps_responses_private_and_nullable_fields_required() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        for (path, methods) in [
            ("sections", &["get", "post"][..]),
            ("sections/{id}", &["get", "patch", "delete"][..]),
            ("sections/order", &["put"][..]),
            ("channel-mutes/{channel_id}", &["put", "delete"][..]),
            ("channel-sections/{channel_id}", &["get", "put"][..]),
            ("section-channel-order", &["put"][..]),
        ] {
            let path = format!("/api/v1/orgs/{{org}}/me/{path}");
            for method in methods {
                let operation = &document["paths"][&path][method];
                let responses = operation["responses"].as_object().unwrap();
                if path.ends_with("/channel-mutes/{channel_id}") {
                    assert!(operation.get("requestBody").is_none());
                    assert_eq!(
                        responses.keys().cloned().collect::<Vec<_>>(),
                        ["204", "400", "401", "404", "409", "500", "503"]
                    );
                }
                assert!(
                    operation["parameters"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|parameter| parameter["in"] == "path")
                );
                for response in responses.values() {
                    assert_eq!(
                        response["headers"]["Cache-Control"]["description"],
                        "no-store"
                    );
                }
                if let Some(response) = responses.get("204") {
                    assert!(response.get("content").is_none());
                }
            }
        }
        let schemas = &document["components"]["schemas"];
        let layout = &schemas["SectionLayout"];
        assert!(has_required_property(layout, "muted_channel_ids"));
        assert_eq!(
            layout["properties"]["muted_channel_ids"]["items"]["format"],
            "uuid"
        );
        for input in [
            "CreateSection",
            "RenameSection",
            "SectionOrder",
            "ChannelOrder",
            "MoveChannel",
        ] {
            assert_eq!(schemas[input]["additionalProperties"], false);
        }
        for nullable in ["ChannelPlacement", "ChannelOrder", "MoveChannel"] {
            let shape = &schemas[nullable];
            assert!(has_required_property(shape, "section_id"));
            assert_eq!(
                shape["properties"]["section_id"]["type"],
                json!(["string", "null"])
            );
        }
        for versioned in [
            "SectionLayout",
            "SectionSnapshot",
            "ChannelPlacement",
            "CreatedSection",
        ] {
            assert_eq!(
                schemas[versioned]["properties"]["generation"]["type"],
                "string"
            );
        }
        assert_eq!(
            schemas["SectionOrder"]["properties"]["section_ids"]["maxItems"],
            50
        );
        assert_eq!(
            schemas["ChannelOrder"]["properties"]["channel_ids"]["maxItems"],
            20_000
        );
    }
}
