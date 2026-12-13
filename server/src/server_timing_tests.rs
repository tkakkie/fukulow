use crate::{
    AllowedHost, AppState, ServeOptions, app,
    auth::{
        Role,
        members::test_support::{account, org},
    },
    observability::tests::Capture,
};
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
    response::Response,
};
use tower::ServiceExt;
use tracing::instrument::WithSubscriber;
use uuid::Uuid;

const REQUEST_ID: &str = "x-fukulow-request-id";
const INBOUND_ID: &str = "00000000-0000-4000-8000-000000000001";
const INBOUND_FUKULOW_ID: &str = "00000000-0000-4000-8000-000000000002";

#[tokio::test]
async fn server_timing_is_off_by_default() {
    let response = crate::tests::get("/favicon.svg").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key("server-timing"));
    assert!(!response.headers().contains_key(REQUEST_ID));
    let response = crate::tests::get("/api/v1/me").await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(!response.headers().contains_key("server-timing"));
    assert!(!response.headers().contains_key(REQUEST_ID));
}

#[fukulow_test::test]
async fn server_timing_covers_router_responses_and_joins_request_logs(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let (_, _, _, token) = account(&pool, org, Role::Owner).await;
    let router = app(
        AppState::for_test(pool).await,
        ServeOptions {
            allowed_host: AllowedHost::configured("chat.example").unwrap(),
            measurement_server_timing: true,
            ..Default::default()
        },
    );
    let capture = Capture::default();
    let ids = async {
        let mut ids = Vec::new();
        for (path, token, host, status) in [
            (
                "/api/v1/me",
                Some(token.as_str()),
                "chat.example",
                StatusCode::OK,
            ),
            ("/api/v1/me", None, "chat.example", StatusCode::UNAUTHORIZED),
            ("/favicon.svg", None, "chat.example", StatusCode::OK),
            (
                "/api/v1/health",
                None,
                "wrong.example",
                StatusCode::MISDIRECTED_REQUEST,
            ),
        ] {
            let response = get(&router, path, token, host).await;
            assert_eq!(response.status(), status);
            ids.push(assert_timing_headers(&response, token.is_some()));
        }
        ids
    }
    .with_subscriber(capture.subscriber())
    .await;

    let log_ids: Vec<_> = capture
        .events()
        .into_iter()
        .filter(|event| event["fields"]["event"] == "http_completed")
        .map(|event| {
            assert_eq!(event["span"]["name"], "http_request");
            event["span"]["request_id"].as_str().unwrap().to_owned()
        })
        .collect();
    assert_eq!(ids, log_ids);
}

async fn get(router: &Router, path: &str, token: Option<&str>, host: &str) -> Response {
    let mut request = Request::get(path)
        .header(header::HOST, host)
        .header("x-request-id", INBOUND_ID)
        .header(REQUEST_ID, INBOUND_FUKULOW_ID);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    router
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

fn assert_timing_headers(response: &Response, uses_db: bool) -> String {
    let id = response.headers()[REQUEST_ID].to_str().unwrap();
    assert_eq!(Uuid::parse_str(id).unwrap().get_version_num(), 4);
    assert_ne!(id, INBOUND_ID);
    assert_ne!(id, INBOUND_FUKULOW_ID);
    let header = response.headers()["server-timing"].to_str().unwrap();
    let metrics: Vec<_> = header.split(", ").collect();
    let [app, pool, hold] = metrics.as_slice() else {
        panic!("unexpected timing metrics: {header}");
    };
    duration(app.strip_prefix("app;dur=").unwrap());
    let (wait, count) = pool
        .strip_prefix("pool;dur=")
        .unwrap()
        .split_once(";desc=\"")
        .unwrap();
    let count: u64 = count.strip_suffix('"').unwrap().parse().unwrap();
    let wait = duration(wait);
    let hold = duration(hold.strip_prefix("hold;dur=").unwrap());
    if uses_db {
        assert!(count > 0 && wait > 0.0 && hold > 0.0, "{header}");
    } else {
        assert_eq!((count, wait, hold), (0, 0.0, 0.0), "{header}");
    }
    id.to_owned()
}

fn duration(value: &str) -> f64 {
    let (whole, fraction) = value.split_once('.').unwrap();
    assert!(whole.bytes().all(|byte| byte.is_ascii_digit()));
    assert!(fraction.len() <= 3 && fraction.bytes().all(|byte| byte.is_ascii_digit()));
    let duration: f64 = value.parse().unwrap();
    assert!(duration.is_finite() && duration >= 0.0);
    duration
}
