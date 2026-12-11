mod denials;
mod lifecycle;
mod representation;

use super::*;
use crate::{
    attachments::download_rows::bind_for_test, messages::attachment_message::insert_for_test,
    test_support::http::bearer_json_request,
};
use axum::{
    body::to_bytes,
    http::{HeaderName, Method},
};
use serde_json::json;

impl Fixture {
    async fn upload_bytes(&self, channel: Uuid, data: Vec<u8>) -> Uuid {
        let response = self
            .call(super::request(
                self.org,
                channel,
                Uuid::new_v4(),
                Some(&self.token),
                Some(data.len()),
                Body::from(data),
            ))
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        body(response).await["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }

    async fn bound(&self, channel: Uuid, data: Vec<u8>, seq: i64) -> (Uuid, Uuid) {
        let id = self.upload_bytes(channel, data).await;
        let message = insert_for_test(&self.pools.admin, self.org, channel, self.owner, seq).await;
        assert!(
            bind_for_test(&self.pools.app, self.key(id), message)
                .await
                .unwrap()
        );
        (id, message)
    }

    async fn get(&self, id: Uuid, token: &str, headers: &[(HeaderName, &str)]) -> Response {
        self.call(download_request(Method::GET, self.org, id, token, headers))
            .await
    }

    async fn private_channel(&self) -> Uuid {
        let response = bearer_json_request(
            &self.app,
            "POST",
            &format!("/api/v1/orgs/{}/channels", self.org),
            &self.token,
            json!({"name":"Private", "visibility":"private"}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        body(response).await["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }

    async fn dm(&self, peer: Uuid) -> Uuid {
        let response = bearer_json_request(
            &self.app,
            "POST",
            &format!("/api/v1/orgs/{}/dms", self.org),
            &self.token,
            json!({"member_id":peer}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        body(response).await["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }
}

fn download_request(
    method: Method,
    org: Uuid,
    id: Uuid,
    token: &str,
    headers: &[(HeaderName, &str)],
) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/api/v1/orgs/{org}/attachments/{id}"));
    if !token.is_empty() {
        req = req.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    for (name, value) in headers {
        req = req.header(name, *value);
    }
    req.body(Body::empty()).unwrap()
}

async fn assert_hidden(response: Response, head: bool) {
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    for forbidden in [
        header::ETAG,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CONTENT_DISPOSITION,
    ] {
        assert!(!response.headers().contains_key(&forbidden), "{forbidden}");
    }
    let expected = br#"{"error":"attachment_not_found"}"#;
    if let Some(length) = response.headers().get(header::CONTENT_LENGTH) {
        assert_eq!(length, &expected.len().to_string());
    }
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(bytes, if head { &[][..] } else { expected });
}
