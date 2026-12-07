//! Script HTTP requests and WebSocket connections on one loopback origin.
use std::{
    collections::VecDeque,
    io,
    sync::{Arc, Mutex},
    time::Duration,
};

use fukulow_api::{ClientMessage, Message, SendMessageRequest, ServerEvent};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::{
    Method, Request, Response, StatusCode, Uri,
    body::{Bytes, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::Value;
use tokio::{net::TcpListener, task::JoinHandle, time::timeout};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message as Frame, handshake::derive_accept_key, protocol::Role},
};
use uuid::Uuid;

use super::ORG;

pub const TOKEN: &str = "fake-test-session";
type Reply = Response<Full<Bytes>>;
type HttpReply = Box<dyn FnOnce(&[Value]) -> io::Result<Reply> + Send>;
type ReplayEvents = Box<dyn FnOnce(&[Value]) -> Vec<ServerEvent> + Send>;

pub struct HttpStep {
    method: Method,
    path: String,
    reply: HttpReply,
}

impl HttpStep {
    pub fn get(path: String, body: impl Serialize) -> Self {
        let reply = json(StatusCode::OK, body);
        Self {
            method: Method::GET,
            path,
            reply: Box::new(|_| Ok(reply)),
        }
    }

    pub fn get_with_sends<T: Serialize>(
        path: String,
        body: impl FnOnce(&[Value]) -> T + Send + 'static,
    ) -> Self {
        Self {
            method: Method::GET,
            path,
            reply: Box::new(move |sends| Ok(json(StatusCode::OK, body(sends)))),
        }
    }

    pub fn post_drop(channel: Uuid) -> Self {
        Self {
            method: Method::POST,
            path: format!("/channels/{channel}/messages"),
            reply: Box::new(|_| Err(io::Error::other("receipt lost after commit"))),
        }
    }

    pub fn post_receipt(channel: Uuid, message: Message) -> Self {
        Self {
            method: Method::POST,
            path: format!("/channels/{channel}/messages"),
            reply: Box::new(move |sends| {
                Ok(json(
                    StatusCode::OK,
                    apply_send(message, sends.last().unwrap()),
                ))
            }),
        }
    }
}

pub fn apply_send(mut message: Message, body: &Value) -> Message {
    let request: SendMessageRequest = serde_json::from_value(body.clone()).unwrap();
    message.client_message_id = request.client_message_id;
    message.body = Some(request.body);
    message
}

pub enum Action {
    Expect(ClientMessage),
    Event(Box<ServerEvent>),
    Events(ReplayEvents),
    Disconnect,
}

impl Action {
    pub fn event(event: ServerEvent) -> Self {
        Self::Event(Box::new(event))
    }
}

struct Script {
    http: Vec<HttpStep>,
    sockets: VecDeque<Vec<Action>>,
    sends: Vec<Value>,
    unexpected: Vec<String>,
    upgrades: Vec<JoinHandle<()>>,
}

pub struct Fake {
    pub origin: Uri,
    script: Arc<Mutex<Script>>,
    listener: JoinHandle<()>,
}

impl Fake {
    pub async fn start(http: Vec<HttpStep>, sockets: Vec<Vec<Action>>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let script = Arc::new(Mutex::new(Script {
            http,
            sockets: sockets.into(),
            sends: vec![],
            unexpected: vec![],
            upgrades: vec![],
        }));
        let accept_script = script.clone();
        let listener = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let script = accept_script.clone();
                tokio::spawn(async move {
                    let _ = http1::Builder::new()
                        .serve_connection(
                            TokioIo::new(stream),
                            service_fn(move |req| handle(req, script.clone())),
                        )
                        .with_upgrades()
                        .await;
                });
            }
        });
        Self {
            origin,
            script,
            listener,
        }
    }

    pub async fn verify(&self) -> Vec<Value> {
        let upgrades = std::mem::take(&mut self.script.lock().unwrap().upgrades);
        for socket in upgrades {
            timeout(Duration::from_secs(2), socket)
                .await
                .unwrap()
                .unwrap();
        }
        let state = self.script.lock().unwrap();
        assert!(state.http.is_empty(), "missing HTTP requests");
        assert!(state.sockets.is_empty(), "missing WebSocket connections");
        assert!(state.unexpected.is_empty(), "{:?}", state.unexpected);
        state.sends.clone()
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

async fn handle(mut request: Request<Incoming>, script: Arc<Mutex<Script>>) -> io::Result<Reply> {
    let authorized = request
        .headers()
        .get(header::AUTHORIZATION)
        .is_some_and(|value| value == "Bearer fake-test-session");
    let path = request.uri().path_and_query().unwrap().as_str();
    let prefix = format!("/api/v1/orgs/{ORG}");
    if let Some(path) = path.strip_prefix(&prefix).filter(|_| authorized) {
        if path == "/ws" {
            return Ok(upgrade(request, &mut script.lock().unwrap()));
        }
        let method = request.method().clone();
        let path = path.to_owned();
        let body = if method == Method::POST {
            Some(
                serde_json::from_slice::<Value>(
                    &request.body_mut().collect().await.unwrap().to_bytes(),
                )
                .unwrap(),
            )
        } else {
            None
        };
        let mut state = script.lock().unwrap();
        if let Some(index) = state
            .http
            .iter()
            .position(|step| step.method == method && step.path == path)
        {
            if let Some(body) = body {
                state.sends.push(body);
            }
            return (state.http.remove(index).reply)(&state.sends);
        }
    }
    script.lock().unwrap().unexpected.push(format!(
        "unexpected HTTP request: {} {}",
        request.method(),
        request.uri()
    ));
    Ok(json(StatusCode::BAD_REQUEST, "unexpected request"))
}

fn upgrade(mut request: Request<Incoming>, script: &mut Script) -> Reply {
    let Some(actions) = script.sockets.pop_front() else {
        script
            .unexpected
            .push("unexpected WebSocket connection".into());
        return json(StatusCode::BAD_REQUEST, "unexpected upgrade");
    };
    let key = derive_accept_key(request.headers()["sec-websocket-key"].as_bytes());
    let connection = hyper::upgrade::on(&mut request);
    let actions: Vec<_> = actions
        .into_iter()
        .flat_map(|action| match action {
            Action::Events(events) => events(&script.sends)
                .into_iter()
                .map(Action::event)
                .collect(),
            action => vec![action],
        })
        .collect();
    script.upgrades.push(tokio::spawn(async move {
        let mut socket = WebSocketStream::from_raw_socket(
            TokioIo::new(connection.await.unwrap()),
            Role::Server,
            None,
        )
        .await;
        for action in actions {
            match action {
                Action::Event(event) => socket
                    .send(Frame::text(serde_json::to_string(&event).unwrap()))
                    .await
                    .unwrap(),
                Action::Expect(message) => {
                    let received = socket.next().await.unwrap().unwrap().into_text().unwrap();
                    assert_eq!(
                        serde_json::from_str::<Value>(&received).unwrap(),
                        serde_json::to_value(message).unwrap()
                    );
                }
                Action::Disconnect => {
                    socket.close(None).await.unwrap();
                    return;
                }
                Action::Events(_) => unreachable!("events are expanded at upgrade"),
            }
        }
        while let Some(Ok(frame)) = socket.next().await {
            assert!(!frame.is_text(), "unexpected extra WebSocket control");
        }
    }));
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "upgrade")
        .header(header::UPGRADE, "websocket")
        .header("sec-websocket-accept", key)
        .body(Full::default())
        .unwrap()
}

fn json(status: StatusCode, body: impl Serialize) -> Reply {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(serde_json::to_vec(&body).unwrap())))
        .unwrap()
}
