use std::collections::BTreeSet;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use fukulow_server::{app, openapi::ApiDoc};
use serde_json::{Value, json};
use tower::ServiceExt;
use utoipa::OpenApi;
use uuid::Uuid;

use crate::app_state;

pub(super) const HTTP_METHODS: [&str; 8] = [
    "get", "put", "post", "delete", "options", "head", "patch", "trace",
];
// Every operation documents the common shutdown response.
pub(super) const EXPECTED_API_OPERATIONS: usize = 69;
// Capacity refusals share the existing 503 Response Object with shutdown.
const EXPECTED_RESPONSE_OBJECT_COUNT: usize = 528;

pub(super) fn committed_openapi() -> Value {
    serde_json::from_str(include_str!("../../../openapi.json")).unwrap()
}

pub(super) fn generated_openapi() -> Value {
    serde_json::to_value(ApiDoc::openapi()).unwrap()
}

pub(super) fn has_required_property(schema: &Value, field: &str) -> bool {
    schema["required"]
        .as_array()
        .unwrap()
        .contains(&json!(field))
}

#[track_caller]
pub(super) fn assert_error_body_ref(response: &Value) {
    assert_eq!(
        response["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/ErrorBody"
    );
}

#[track_caller]
pub(super) fn assert_error_body_schema(response: &Value, context: std::fmt::Arguments<'_>) {
    assert_eq!(
        response["content"]["application/json"]["schema"],
        json!({"$ref": "#/components/schemas/ErrorBody"}),
        "{context}"
    );
}

#[track_caller]
pub(super) fn assert_retry_after_schema(schema: &Value, context: std::fmt::Arguments<'_>) {
    assert_eq!(schema["type"], "integer", "{context}");
    assert_eq!(schema["minimum"], 1, "{context}");
}

fn unique_operation_ids(document: &Value) -> bool {
    let mut ids = BTreeSet::new();
    document["paths"].as_object().unwrap().values().all(|item| {
        HTTP_METHODS.iter().all(|method| {
            item.get(method).is_none_or(|operation| {
                operation["operationId"]
                    .as_str()
                    .is_some_and(|id| ids.insert(id))
            })
        })
    })
}

#[test]
fn every_openapi_operation_id_is_unique() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        assert!(unique_operation_ids(&document));
    }
}

#[test]
fn every_openapi_operation_has_one_stable_domain_tag() {
    let document = generated_openapi();
    let domains = [
        "attachments",
        "auth",
        "channels",
        "messages",
        "realtime",
        "system",
    ];
    let mut count = 0;
    for (path, item) in document["paths"].as_object().unwrap() {
        for (method, operation) in item.as_object().unwrap() {
            if operation.get("operationId").is_none() {
                continue;
            }
            count += 1;
            let tags = operation["tags"].as_array().unwrap();
            assert_eq!(tags.len(), 1, "{method} {path}");
            let tag = tags[0].as_str().unwrap();
            assert!(!tag.contains("::"), "{method} {path}: {tag}");
            assert!(domains.contains(&tag), "{method} {path}: {tag}");
        }
    }
    assert_eq!(count, EXPECTED_API_OPERATIONS);
}

#[test]
fn attachment_upload_contract_describes_raw_bytes_and_errors() {
    let document = committed_openapi();
    let operation = &document["paths"]["/api/v1/orgs/{org}/channels/{channel_id}/attachments/{client_upload_id}"]
        ["put"];
    assert_eq!(operation["tags"], json!(["attachments"]));
    assert_eq!(operation["security"], json!([{"cookie":[]}, {"bearer":[]}]));
    assert_eq!(
        operation["requestBody"]["content"]["application/octet-stream"]["schema"],
        json!({"type":"string","format":"binary"})
    );
    for name in ["Content-Length", "X-Attachment-Filename"] {
        assert!(
            operation["parameters"]
                .as_array()
                .unwrap()
                .iter()
                .any(|param| {
                    param["name"] == name && param["in"] == "header" && param["required"] == true
                })
        );
    }
    for code in [
        "400", "401", "404", "408", "409", "411", "413", "429", "500", "503",
    ] {
        assert_error_body_ref(&operation["responses"][code]);
    }
}

#[test]
fn attachment_download_contract_covers_conditionals_and_binary_responses() {
    let document = committed_openapi();
    let path = &document["paths"]["/api/v1/orgs/{org}/attachments/{id}"];
    for method in ["get", "head"] {
        let operation = &path[method];
        assert_eq!(operation["tags"], json!(["attachments"]));
        assert_eq!(operation["security"], json!([{"cookie":[]}, {"bearer":[]}]));
        let responses = &operation["responses"];
        assert!(responses["304"].get("content").is_none());
        assert!(responses["304"]["headers"]["ETag"].is_object());
        let headers = &responses["200"]["headers"];
        for name in [
            "Content-Disposition",
            "Content-Length",
            "Accept-Ranges",
            "ETag",
            "Cache-Control",
            "Content-Security-Policy",
            "X-Content-Type-Options",
            "Cross-Origin-Resource-Policy",
        ] {
            assert!(headers[name].is_object(), "{method}: {name}");
        }
    }
    let get = &path["get"]["responses"];
    for status in ["200", "206"] {
        for media_type in [
            "application/octet-stream",
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
        ] {
            assert_eq!(
                get[status]["content"][media_type]["schema"],
                json!({"type":"string","format":"binary"})
            );
        }
    }
    for status in ["400", "401", "404", "416", "429", "500", "503"] {
        assert_error_body_ref(&get[status]);
    }
    assert!(get["416"]["headers"]["Content-Range"].is_object());
    assert!(path["head"]["responses"]["200"].get("content").is_none());
    assert!(path["head"]["responses"]["206"].is_null());
    assert!(path["head"]["responses"]["416"].is_null());
}

#[test]
fn duplicate_operation_id_is_rejected() {
    let mut document = generated_openapi();
    assert!(unique_operation_ids(&document));
    let existing =
        document["paths"]["/api/v1/orgs/{org}/channels/{channel}/members"]["get"]["operationId"]
            .clone();
    document["paths"]["/api/v1/orgs/{org}/dms"]["get"]["operationId"] = existing;
    assert!(!unique_operation_ids(&document));
}

async fn check_openapi_routes(
    router: Router,
    paths: &serde_json::Map<String, Value>,
) -> Result<usize, String> {
    let mut checked = 0;
    let id = Uuid::nil().to_string();
    for (path, item) in paths {
        assert!(path.starts_with("/api/v1/"), "{path} is outside the API");
        let uri = path
            .split('/')
            .map(|segment| {
                if segment.starts_with('{') && segment.ends_with('}') {
                    id.as_str()
                } else {
                    segment
                }
            })
            .collect::<Vec<_>>()
            .join("/");
        for method in HTTP_METHODS {
            if item.get(method).is_none() {
                continue;
            }
            let method = method.to_ascii_uppercase();
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.as_str())
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            // API handlers can return a JSON 404. The router's API fallback is bare.
            if status == StatusCode::METHOD_NOT_ALLOWED
                || (status == StatusCode::NOT_FOUND
                    && !response.headers().contains_key(header::CONTENT_TYPE)
                    && to_bytes(response.into_body(), usize::MAX)
                        .await
                        .unwrap()
                        .is_empty())
            {
                return Err(format!("{method} {path}: {status}"));
            }
            checked += 1;
        }
    }
    Ok(checked)
}

async fn offline_state() -> fukulow_server::AppState {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    pool.close().await;
    app_state(pool)
}

async fn offline_app() -> Router {
    app(offline_state().await, Default::default())
}

#[tokio::test]
async fn every_committed_openapi_operation_is_routed() {
    use fukulow_server::{attachments::Uploads, blobs::fs::FsBlobStore};
    use std::os::unix::fs::DirBuilderExt;

    let directory = std::env::temp_dir().join(format!("fukulow-api-{}", Uuid::new_v4()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .unwrap();
    let store = FsBlobStore::new(directory.clone()).await.unwrap();
    let mut state = offline_state().await;
    state.attachment_uploads = Some(Uploads::new(store, Default::default()));
    let router = app(state, Default::default());
    let committed = committed_openapi();
    let routes = check_openapi_routes(router, committed["paths"].as_object().unwrap()).await;
    std::fs::remove_dir_all(directory).unwrap();
    assert_eq!(routes, Ok(EXPECTED_API_OPERATIONS));
}

#[tokio::test]
async fn openapi_route_check_on_the_real_app_rejects_unrouted_and_accepts_json_404() {
    use axum::routing::get;

    // An undocumented path reaches the real router's bare API fallback.
    let missing = json!({ "/api/v1/not-a-route": { "get": {} } });
    assert_eq!(
        check_openapi_routes(offline_app().await, missing.as_object().unwrap()).await,
        Err("GET /api/v1/not-a-route: 404 Not Found".into())
    );
    // A documented method the real route does not serve is a 405.
    let wrong_method = json!({ "/api/v1/health": { "delete": {} } });
    assert_eq!(
        check_openapi_routes(offline_app().await, wrong_method.as_object().unwrap()).await,
        Err("DELETE /api/v1/health: 405 Method Not Allowed".into())
    );
    // A handler's JSON 404 (ErrorBody) means the route exists.
    let path = "/api/v1/things/{id}";
    let documented = json!({ (path): { "get": {} } });
    let router = Router::new().route(
        "/api/v1/things/{id}",
        get(|| async {
            (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "application/json")],
                r#"{"error":"not_found"}"#,
            )
        }),
    );
    assert_eq!(
        check_openapi_routes(router, documented.as_object().unwrap()).await,
        Ok(1)
    );
}

#[tokio::test]
async fn openapi_route_check_rejects_missing_path_or_method() {
    use axum::routing::{get, post};

    let path = "/api/v1/health";
    let documented = json!({ (path): { "get": {} } });
    let paths = documented.as_object().unwrap();
    assert_eq!(
        check_openapi_routes(
            Router::new().route(path, get(|| async { StatusCode::OK })),
            paths,
        )
        .await,
        Ok(1)
    );
    assert_eq!(
        check_openapi_routes(Router::new(), paths).await,
        Err("GET /api/v1/health: 404 Not Found".into())
    );
    assert_eq!(
        check_openapi_routes(
            Router::new().route(path, post(|| async { StatusCode::OK })),
            paths,
        )
        .await,
        Err("GET /api/v1/health: 405 Method Not Allowed".into())
    );
}

#[test]
fn added_error_responses_have_error_body_and_meaningful_descriptions() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        for (method, path, status, reason) in [
            ("post", "/api/v1/setup", "500", "creating"),
            ("post", "/api/v1/session", "500", "signing in"),
            ("post", "/api/v1/native/session", "500", "signing in"),
            ("delete", "/api/v1/session", "500", "revoking"),
            ("get", "/api/v1/me", "500", "session identity"),
            (
                "get",
                "/api/v1/orgs/{org}/channels",
                "500",
                "listing visible Channels",
            ),
            (
                "post",
                "/api/v1/orgs/{org}/channels",
                "500",
                "creating the Channel",
            ),
            (
                "get",
                "/api/v1/orgs/{org}/channels/{id}/messages",
                "500",
                "listing Messages",
            ),
            (
                "post",
                "/api/v1/orgs/{org}/channels/{id}/messages",
                "500",
                "persisting the Message",
            ),
            (
                "post",
                "/api/v1/orgs/{org}/channels/{id}/messages",
                "503",
                "admission",
            ),
            (
                "get",
                "/api/v1/orgs/{org}/ws",
                "500",
                "before WebSocket upgrade",
            ),
            (
                "get",
                "/api/v1/orgs/{org}/ws",
                "400",
                "invalid WebSocket upgrade",
            ),
        ] {
            let response = &document["paths"][path][method]["responses"][status];
            assert_error_body_schema(response, format_args!("{method} {path} {status}"));
            let description = response["description"].as_str().unwrap();
            assert!(
                description.contains(reason),
                "{method} {path} {status}: {description}"
            );
        }
    }
}

#[test]
fn generated_openapi_matches_committed_contract() {
    let committed = committed_openapi();
    let generated = generated_openapi();

    // Compare JSON values so formatting and object-key order do not hide contract drift.
    assert_eq!(generated, committed);
}

fn check_response_descriptions(responses: &Value, location: &str) -> Result<(), String> {
    for (status, response) in responses.as_object().unwrap() {
        // A Reference Object is not a Response Object; its target is checked separately.
        if status.starts_with("x-") || response.get("$ref").is_some() {
            continue;
        }
        // Non-blank descriptions are a fukulow quality rule, not an OpenAPI 3.1 rule.
        if response
            .get("description")
            .and_then(Value::as_str)
            .is_none_or(|description| description.trim().is_empty())
        {
            return Err(format!(
                "{location}/{status}: missing non-blank description"
            ));
        }
    }
    Ok(())
}

fn check_callback_descriptions(callback: &Value, location: &str) -> Result<(), String> {
    for (expression, path_item) in callback.as_object().unwrap() {
        if expression != "$ref" && !expression.starts_with("x-") {
            check_path_item_descriptions(path_item, &format!("{location}/{expression}"))?;
        }
    }
    Ok(())
}

fn check_path_item_descriptions(path_item: &Value, location: &str) -> Result<(), String> {
    for method in HTTP_METHODS {
        if let Some(operation) = path_item.get(method) {
            let location = format!("{location}/{method}");
            if let Some(responses) = operation.get("responses") {
                check_response_descriptions(responses, &format!("{location}/responses"))?;
            }
            if let Some(callbacks) = operation.get("callbacks").and_then(Value::as_object) {
                for (name, callback) in callbacks {
                    if !name.starts_with("x-") {
                        check_callback_descriptions(
                            callback,
                            &format!("{location}/callbacks/{name}"),
                        )?;
                    }
                }
            }
        }
    }
    Ok(())
}

fn check_document_response_descriptions(document: &Value) -> Result<(), String> {
    for location in ["/paths", "/webhooks", "/components/pathItems"] {
        if let Some(items) = document.pointer(location).and_then(Value::as_object) {
            for (name, path_item) in items {
                if !name.starts_with("x-") {
                    check_path_item_descriptions(path_item, &format!("{location}/{name}"))?;
                }
            }
        }
    }
    if let Some(responses) = document.pointer("/components/responses") {
        check_response_descriptions(responses, "/components/responses")?;
    }
    if let Some(callbacks) = document
        .pointer("/components/callbacks")
        .and_then(Value::as_object)
    {
        for (name, callback) in callbacks {
            if !name.starts_with("x-") {
                check_callback_descriptions(callback, &format!("/components/callbacks/{name}"))?;
            }
        }
    }
    Ok(())
}

#[test]
fn openapi_response_objects_require_descriptions() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        check_document_response_descriptions(&document).unwrap();
    }
}

#[test]
fn response_description_check_rejects_removed_descriptions() {
    let committed = committed_openapi();
    assert_removed_descriptions_are_rejected(&committed);
}

fn assert_removed_descriptions_are_rejected(committed: &Value) {
    let mut response_count = 0;
    for (path, item) in committed["paths"].as_object().unwrap() {
        for method in HTTP_METHODS {
            let Some(operation) = item.get(method) else {
                continue;
            };
            for (status, response) in operation["responses"].as_object().unwrap() {
                if status.starts_with("x-") || response.get("$ref").is_some() {
                    continue;
                }
                response_count += 1;
                let mut missing = committed.clone();
                missing["paths"][path][method]["responses"][status]
                    .as_object_mut()
                    .unwrap()
                    .remove("description")
                    .unwrap();
                assert_eq!(
                    check_document_response_descriptions(&missing),
                    Err(format!(
                        "/paths/{path}/{method}/responses/{status}: missing non-blank description"
                    ))
                );
            }
        }
    }
    assert_eq!(
        response_count, EXPECTED_RESPONSE_OBJECT_COUNT,
        "Response Object count changed; update the expected count explicitly"
    );
}

#[test]
#[should_panic(expected = "Response Object count changed")]
fn response_description_count_rejects_changed_contract() {
    let mut committed = committed_openapi();
    committed["paths"]["/api/v1/orgs/{org}/channels/{id}/messages"]["post"]["responses"]
        .as_object_mut()
        .unwrap()
        .remove("400")
        .unwrap();
    assert_removed_descriptions_are_rejected(&committed);
}

#[test]
fn response_description_check_ignores_path_item_metadata() {
    let mut path_item = json!({
        "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}],
        "summary": "Example Path Item",
        "description": "Path Item description",
        "servers": [{"url": "https://example.com"}],
        "$ref": "#/components/pathItems/Example",
        "x-note": {"responses": {"200": {}}}
    });
    for method in HTTP_METHODS {
        path_item[method] = json!({"responses": {"200": {"description": " Success "}}});
    }
    let document = json!({"paths": {"/example": path_item}});
    check_document_response_descriptions(&document).unwrap();
    for method in HTTP_METHODS {
        let mut missing = document.clone();
        missing["paths"]["/example"][method]["responses"]["200"] = json!({});
        assert_eq!(
            check_document_response_descriptions(&missing),
            Err(format!(
                "/paths//example/{method}/responses/200: missing non-blank description"
            ))
        );
    }

    let mut committed = committed_openapi();
    committed["paths"]["/example"] = json!({"parameters": [], "summary": "No operations"});
    assert_removed_descriptions_are_rejected(&committed);
}

#[test]
fn response_description_check_covers_reusable_and_nested_responses() {
    let mut document = json!({
        "paths": {},
        "webhooks": {},
        "components": {
            "responses": {},
            "pathItems": {},
            "callbacks": {},
            "schemas": {"Example": {"properties": {"responses": {"type": "string"}}}}
        }
    });
    let path_item = json!({"post": {"responses": {
        "default": {"description": "Success"},
        "2XX": {"$ref": "#/components/responses/Success"},
        "x-note": "Not a Response Object"
    }}});
    for (location, value, response_location) in [
        (
            "/components/responses",
            json!({"Success": {"description": "Success"}}),
            "/components/responses/Success",
        ),
        (
            "/components/pathItems",
            json!({"Reusable": path_item}),
            "/components/pathItems/Reusable/post/responses/default",
        ),
        (
            "/webhooks",
            json!({"message": path_item}),
            "/webhooks/message/post/responses/default",
        ),
        (
            "/paths",
            json!({"/callback": {"get": {"callbacks": {"message": {"{$request.body#/url}": path_item}}}}}),
            "/paths/~1callback/get/callbacks/message/{$request.body#~1url}/post/responses/default",
        ),
        (
            "/components/callbacks",
            json!({"Message": {"{$request.body#/url}": path_item}}),
            "/components/callbacks/Message/{$request.body#~1url}/post/responses/default",
        ),
    ] {
        *document.pointer_mut(location).unwrap() = value;
        check_document_response_descriptions(&document).unwrap();
        let whitespace = ["", "   ", "\t\r\n", "\u{00a0}\u{3000}"];
        for blank in whitespace {
            assert!(blank.trim().is_empty(), "fixture must be Rust whitespace");
        }
        for invalid in [None, Some(Value::Null), Some(json!(42))]
            .into_iter()
            .chain(whitespace.map(|blank| Some(json!(blank))))
        {
            let mut missing = document.clone();
            let response = missing
                .pointer_mut(response_location)
                .unwrap()
                .as_object_mut()
                .unwrap();
            if let Some(value) = invalid {
                response.insert("description".into(), value);
            } else {
                response.remove("description");
            }
            assert!(
                check_document_response_descriptions(&missing).is_err(),
                "{response_location}"
            );
        }
    }
}
