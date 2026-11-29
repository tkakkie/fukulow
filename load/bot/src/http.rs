//! Native HTTP transport for the core's request effects.
use fukulow_api::{ListMessagesQuery, SendMessageRequest};
use fukulow_client_core::{Failure, Input, Page, Token};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Uri, body::Bytes, header};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use serde::de::{DeserializeOwned, IgnoredAny};
use uuid::Uuid;

use crate::{Identity, REQUEST_TIMEOUT};

#[derive(Clone)]
pub struct Http {
    client: Client<HttpConnector, Full<Bytes>>,
    base: String,
    auth: header::HeaderValue,
}

struct HttpFailure {
    status: Failure,
    code: Option<String>,
    retry_after_ms: Option<f64>,
}

impl HttpFailure {
    fn network() -> Self {
        Self {
            status: Failure::Other("network".into()),
            code: None,
            retry_after_ms: None,
        }
    }
}

impl Http {
    pub fn new(origin: &Uri, organization: Uuid, identity: &Identity) -> crate::Result<Self> {
        let mut auth = header::HeaderValue::from_str(&format!("Bearer {}", identity.token))
            .map_err(|_| "invalid bearer token")?;
        if identity.token.is_empty()
            || identity
                .token
                .bytes()
                .any(|byte| byte.is_ascii_whitespace())
        {
            return Err("invalid bearer token".into());
        }
        auth.set_sensitive(true);
        Ok(Self {
            client: Client::builder(TokioExecutor::new()).build_http(),
            base: format!(
                "{}/api/v1/orgs/{organization}",
                origin.to_string().trim_end_matches('/')
            ),
            auth,
        })
    }

    pub fn websocket_url(&self) -> String {
        format!("ws{}/ws", &self.base["http".len()..])
    }

    pub fn authorization(&self) -> header::HeaderValue {
        self.auth.clone()
    }

    async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> Result<T, HttpFailure> {
        let mut builder = Request::builder()
            .method(method)
            .uri(format!("{0}{path}", self.base))
            .header(header::AUTHORIZATION, self.auth.clone())
            .header(header::CACHE_CONTROL, "no-store");
        if body.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let request = builder
            .body(Full::new(Bytes::from(body.unwrap_or_default())))
            .map_err(|_| HttpFailure::network())?;
        tokio::time::timeout(REQUEST_TIMEOUT, async {
            let response = self
                .client
                .request(request)
                .await
                .map_err(|_| HttpFailure::network())?;
            let (parts, body) = response.into_parts();
            let body = Limited::new(body, 8 * 1024 * 1024)
                .collect()
                .await
                .map(|body| body.to_bytes());
            if parts.status.is_success() {
                return body
                    .ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .ok_or_else(HttpFailure::network);
            }
            let code = body
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                .and_then(|body| body.get("error")?.as_str().map(str::to_owned));
            let status = parts.status.as_u16();
            let retry_after_ms = parts
                .headers
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u32>().ok())
                .filter(|&seconds| seconds > 0)
                .map(|seconds| f64::from(seconds) * 1_000.0);
            Err(HttpFailure {
                status: if status >= 500 {
                    Failure::Other("network".into())
                } else {
                    Failure::Status(status)
                },
                code,
                retry_after_ms,
            })
        })
        .await
        .unwrap_or_else(|_| Err(HttpFailure::network()))
    }

    pub async fn membership(&self, connection: Token) -> Input {
        match self.request::<IgnoredAny>(Method::GET, "/me", None).await {
            Ok(_) => Input::MembershipChecked {
                connection,
                status: None,
                error: None,
            },
            Err(failure) => Input::MembershipChecked {
                connection,
                status: Some(failure.status),
                error: failure.code,
            },
        }
    }

    pub async fn history(
        &self,
        request: Token,
        channel: Uuid,
        page: Page,
        query: ListMessagesQuery,
    ) -> Input {
        let mut path = format!(
            "/channels/{channel}/{}?limit={}",
            if page == Page::After {
                "events"
            } else {
                "messages"
            },
            query.limit.unwrap_or(50),
        );
        // The event endpoint accepts only an exclusive cursor and history generation.
        for (key, value) in [
            ("after_seq", query.after_seq.map(|value| value.to_string())),
            (
                "before_seq",
                query.before_seq.map(|value| value.to_string()),
            ),
            ("as_of_seq", query.as_of_seq.map(|value| value.to_string())),
            (
                "history_generation",
                query.history_generation.map(|value| value.to_string()),
            ),
        ] {
            if let Some(value) = value {
                path.push_str(&format!("&{key}={value}"));
            }
        }
        let result = if page == Page::After {
            self.request(Method::GET, &path, None)
                .await
                .map(|page| Input::EventsResult { request, page })
        } else {
            self.request(Method::GET, &path, None)
                .await
                .map(|page| Input::HistoryResult { request, page })
        };
        result.unwrap_or_else(|failure| Input::HistoryFailed {
            request,
            status: failure.status,
            error: failure.code,
        })
    }

    pub async fn send(&self, request: Token, channel: Uuid, send: SendMessageRequest) -> Input {
        let path = format!("/channels/{channel}/messages");
        let result = match serde_json::to_vec(&send) {
            Ok(bytes) => self.request(Method::POST, &path, Some(bytes)).await,
            Err(_) => Err(HttpFailure::network()),
        };
        match result {
            Ok(message) => Input::Ack { request, message },
            Err(failure) => Input::SendFailed {
                request,
                status: failure.status,
                retry_after_ms: failure.retry_after_ms,
                error: failure.code,
            },
        }
    }
}
