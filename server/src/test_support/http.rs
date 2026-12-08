use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, header},
    response::Response,
};
use serde_json::Value;
use tower::ServiceExt;

pub(crate) async fn body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 256 * 1024).await.unwrap()).unwrap()
}

pub(crate) async fn bearer_json_request(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    input: Value,
) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(input.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}
