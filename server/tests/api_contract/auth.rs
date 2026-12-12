use serde_json::json;

use super::document::{
    assert_error_body_ref, committed_openapi, generated_openapi, has_required_property,
};

#[test]
fn list_invites_cursor_is_an_optional_query_parameter() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [generated, committed] {
        let parameters = document["paths"]["/api/v1/orgs/{org}/invites"]["get"]["parameters"]
            .as_array()
            .unwrap();
        let cursor = parameters.iter().find(|p| p["name"] == "cursor").unwrap();
        assert_eq!(cursor["in"], "query");
        assert_eq!(cursor["required"], false);
    }
}

#[test]
fn setup_token_contract_is_required_and_non_nullable() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        let schema = &document["components"]["schemas"]["SetupRequest"];
        assert!(has_required_property(schema, "setup_token"));
        assert_eq!(schema["properties"]["setup_token"]["type"], json!("string"));
    }
}

#[test]
fn sign_in_retry_after_is_at_least_one_second() {
    let document = generated_openapi();
    let schema = &document["paths"]["/api/v1/session"]["post"]["responses"]["429"]["headers"]["Retry-After"]
        ["schema"];
    assert_eq!(schema["type"], "integer");
    assert_eq!(schema["minimum"], 1);
}

#[test]
fn account_and_member_openapi_contracts_are_separate() {
    let document = generated_openapi();
    assert!(
        document["components"]["schemas"]["SignInRequest"]["properties"]
            .get("organization_id")
            .is_none()
    );
    assert!(
        document["components"]["schemas"]["Member"]["properties"]
            .get("email")
            .is_none()
    );
    for suffix in [
        "me",
        "channels",
        "channels/{id}/messages",
        "channels/{id}/messages/{message_id}/chain",
        "channels/{id}/timeline",
        "channels/{id}/topics",
        "channels/{id}/topics/{topic_id}",
        "channels/{id}/topics/{topic_id}/messages",
        "ws",
    ] {
        let path = format!("/api/v1/orgs/{{org}}/{suffix}");
        let item = &document["paths"][&path];
        for method in ["get", "post"] {
            if let Some(operation) = item.get(method) {
                let response = &operation["responses"]["404"];
                assert!(
                    operation["responses"]["400"]["description"]
                        .as_str()
                        .unwrap()
                        .contains("Organization id")
                );
                assert!(
                    response["description"]
                        .as_str()
                        .unwrap()
                        .contains("organization_unavailable"),
                    "{method} {path}"
                );
            }
        }
    }
    assert!(document["paths"].get("/api/v1/ws").is_none());
    assert!(document["paths"].get("/api/v1/channels").is_none());
}

#[test]
fn notification_reads_declare_the_session_tag_header() {
    let header = "X-Fukulow-Session-Tag";
    let reference = format!("#/components/headers/{header}");
    for document in [generated_openapi(), committed_openapi()] {
        assert_eq!(
            document["components"]["headers"][header]["schema"]["type"],
            "string"
        );
        for path in [
            "/api/v1/me",
            "/api/v1/orgs/{org}/me",
            "/api/v1/orgs/{org}/channels",
            "/api/v1/orgs/{org}/channels/{id}/events",
            "/api/v1/orgs/{org}/channels/{id}/messages",
            "/api/v1/orgs/{org}/dms",
        ] {
            let responses = &document["paths"][path]["get"]["responses"];
            assert_eq!(
                responses["200"]["headers"][header]["$ref"], reference,
                "{path}"
            );
            assert!(responses["401"]["headers"].get(header).is_none(), "{path}");
        }
    }
}

#[test]
fn sign_in_contracts_separate_web_identity_from_native_bearer() {
    let document = generated_openapi();
    let schemas = &document["components"]["schemas"];
    assert_eq!(
        schemas["SessionResponse"]["properties"]
            .as_object()
            .unwrap()
            .len(),
        3
    );
    for schema in ["SessionResponse", "NativeSessionResponse"] {
        assert!(has_required_property(&schemas[schema], "session_tag"));
    }
    assert!(
        schemas["SessionResponse"]["properties"]
            .get("token")
            .is_none()
    );
    assert!(has_required_property(
        &schemas["NativeSessionResponse"],
        "token"
    ));
    let native = &document["paths"]["/api/v1/native/session"]["post"]["responses"];
    assert_eq!(
        native["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/NativeSessionResponse"
    );
    assert!(native["200"]["headers"].get("Set-Cookie").is_none());
    assert_eq!(
        native["200"]["headers"]["X-Fukulow-Session-Tag"]["schema"]["type"],
        "string"
    );
    assert_eq!(
        native["429"]["headers"]["Retry-After"]["schema"]["minimum"],
        1
    );
    let cookie = &document["components"]["securitySchemes"]["cookie"];
    assert_eq!(cookie["name"], "__Host-fukulow_session");
    assert!(
        cookie["description"]
            .as_str()
            .unwrap()
            .contains("local HTTP")
    );
}

#[test]
fn member_deactivation_contract_uses_member_id_empty_204_and_ordered_denials() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for doc in [committed, generated] {
        let op = &doc["paths"]["/api/v1/orgs/{org}/members/{id}/deactivate"]["post"];
        assert!(op["requestBody"].is_null());
        assert!(op["responses"]["204"]["content"].is_null());
        let target = op["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "id")
            .unwrap();
        assert_eq!(target["description"], "Member id, not Account id");
        for (status, errors) in [
            ("401", &["Authentication"][..]),
            (
                "403",
                &[
                    "base authorization",
                    "before target lookup",
                    "self-deactivation",
                    "Admin on Owner",
                    "ahead of last_owner",
                ][..],
            ),
            (
                "404",
                &[
                    "organization_unavailable",
                    "unknown, foreign or already inactive",
                    "member_not_found",
                    "repeat requests",
                ][..],
            ),
            (
                "409",
                &[
                    "last_owner precedes last_channel_manager",
                    "Owner/Admin grant or Channel manager right",
                    "Public/unmanaged Channels excepted",
                    "no Channel details",
                    "Every denial leaves state unchanged",
                ][..],
            ),
        ] {
            let response = &op["responses"][status];
            assert_error_body_ref(response);
            let description = response["description"].as_str().unwrap();
            for error in errors {
                assert!(description.contains(error), "{status}: {error}");
            }
        }
        assert!(has_required_property(
            &doc["components"]["schemas"]["OrganizationCapabilities"],
            "can_deactivate_members"
        ));
    }
}

#[test]
fn account_security_contract_records_paths_errors_and_account_lock_order() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        for (path, method, schema) in [
            ("/api/v1/me/password", "put", "ChangePasswordRequest"),
            (
                "/api/v1/me/sessions/revoke-others",
                "post",
                "RevokeOtherSessionsRequest",
            ),
        ] {
            let operation = &document["paths"][path][method];
            assert_eq!(
                operation["requestBody"]["content"]["application/json"]["schema"]["$ref"],
                format!("#/components/schemas/{schema}")
            );
            assert!(
                operation["description"]
                    .as_str()
                    .unwrap()
                    .contains("Lock Account FOR UPDATE, then recheck current Session")
            );
            let responses = &operation["responses"];
            assert!(responses["204"]["content"].is_null());
            assert!(
                responses["401"]["description"]
                    .as_str()
                    .unwrap()
                    .starts_with("Only missing, invalid, expired or revoked Account Session")
            );
            assert!(
                responses["403"]["description"]
                    .as_str()
                    .unwrap()
                    .contains("current_password_incorrect")
            );
            assert!(responses["429"]["headers"]["Retry-After"].is_object());
            assert!(responses["429"]["description"].as_str().unwrap().starts_with(
                "too many sign-in attempts; per-Session and per-Account failure and reservation budgets"
            ));
            for status in ["400", "401", "403", "413", "415", "429", "500", "503"] {
                assert_error_body_ref(&responses[status]);
            }
            assert!(has_required_property(
                &document["components"]["schemas"][schema],
                "current_password"
            ));
        }
        assert!(
            document["paths"]["/api/v1/me/password"]["put"]["responses"]["400"]["description"]
                .as_str()
                .unwrap()
                .contains("invalid_new_password")
        );
    }
}
