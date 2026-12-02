use super::super::{Client, Uuid};
use super::{
    audit::{Audience, Audit, is_delivery, is_notice},
    correlation::{HEADER, Pending},
    wire_compat::{scoped_path, subscribe_command, websocket_delivery_next},
};
use futures_util::SinkExt;
use serde_json::Value;
use std::{
    io::ErrorKind,
    net::SocketAddr,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::time::{Instant, timeout_at};
use tokio_tungstenite::tungstenite::{
    Error, Message, client::IntoClientRequest, error::ProtocolError,
};

#[derive(Debug)]
pub(super) enum Failure {
    Handshake(Handshake),
    Close {
        code: Option<u16>,
        admission: Option<&'static str>,
    },
    Transport(Transport),
    SubscriptionError,
    Unexpected,
}

#[derive(Debug)]
pub(super) enum Transport {
    TcpRefused,
    TcpReset,
    Timeout,
    Eof,
    Other,
}

impl Transport {
    fn from_error(error: &Error) -> Self {
        match error {
            Error::Io(error) => match error.kind() {
                ErrorKind::ConnectionRefused => Self::TcpRefused,
                ErrorKind::ConnectionReset => Self::TcpReset,
                ErrorKind::TimedOut => Self::Timeout,
                ErrorKind::UnexpectedEof => Self::Eof,
                _ => Self::Other,
            },
            Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)
            | Error::ConnectionClosed
            | Error::AlreadyClosed => Self::Eof,
            _ => Self::Other,
        }
    }
}

#[derive(Debug)]
pub(super) enum Http503 {
    SocketLimit,
    ShuttingDown,
    Unknown,
}

#[derive(Debug)]
pub(super) enum Handshake {
    Transport(Transport),
    Http { status: u16, refusal: Http503 },
}

impl Handshake {
    pub(super) fn from_error(error: Error, evidence: Option<&str>) -> Self {
        if let Error::Http(response) = &error {
            let status = response.status().as_u16();
            let mut refusal = Http503::Unknown;
            if status == 503 {
                let body = response
                    .body()
                    .as_deref()
                    .and_then(|body| serde_json::from_slice::<Value>(body).ok());
                match evidence.or_else(|| body.as_ref()?.get("error")?.as_str()) {
                    Some("socket_limit") => refusal = Http503::SocketLimit,
                    Some("shutting_down") => refusal = Http503::ShuttingDown,
                    _ => {}
                }
            }
            Self::Http { status, refusal }
        } else {
            Self::Transport(Transport::from_error(&error))
        }
    }
}

pub(super) struct Socket {
    client: Client,
    evidence: Arc<OnceLock<&'static str>>,
}

pub(super) async fn attempt(
    address: SocketAddr,
    token: &str,
    audience: Audience,
    deadline: Instant,
    audit: &mut Audit,
) -> Result<(Socket, f64), Failure> {
    let mut socket = connect(address, token, deadline).await?;
    let ms = subscribe(&mut socket, audience, deadline, audit).await?;
    Ok((socket, ms))
}

pub(super) async fn connect(
    address: SocketAddr,
    token: &str,
    deadline: Instant,
) -> Result<Socket, Failure> {
    let pending = Pending::new();
    let mut request = format!("ws://{address}{}", scoped_path("/api/v1/ws", token))
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        axum::http::header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    request.headers_mut().insert(HEADER, pending.id.into());
    let (client, _) = timeout_at(
        deadline.min(Instant::now() + Duration::from_secs(30)),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| Failure::Handshake(Handshake::Transport(Transport::Timeout)))?
    .map_err(|error| {
        Failure::Handshake(Handshake::from_error(
            error,
            pending.evidence.get().copied(),
        ))
    })?;
    Ok(Socket {
        client,
        evidence: pending.evidence.clone(),
    })
}

async fn send_subscribe(socket: &mut Socket, channel: Uuid) -> Result<(), Failure> {
    socket
        .client
        .send(Message::text(
            serde_json::to_string(&subscribe_command(channel)).unwrap(),
        ))
        .await
        .map_err(|error| Failure::Transport(Transport::from_error(&error)))
}

pub(super) async fn subscribe(
    socket: &mut Socket,
    audience: Audience,
    deadline: Instant,
    audit: &mut Audit,
) -> Result<f64, Failure> {
    let start = Instant::now();
    timeout_at(deadline.min(start + Duration::from_secs(30)), async {
        send_subscribe(socket, audience.channel).await?;
        loop {
            let event = read_event(socket).await?;
            let authorized = audit.authorized(&event, audience);
            if is_notice(&event) {
                continue;
            }
            if is_delivery(&event) {
                audit.delivery_loss += usize::from(authorized);
                continue;
            }
            return match event["type"].as_str() {
                Some("subscribed") if authorized && event["caught_up_seq"] == 0 => {
                    Ok(start.elapsed().as_secs_f64() * 1_000.0)
                }
                Some("subscribed") if authorized => {
                    audit.delivery_loss += 1;
                    Err(Failure::Unexpected)
                }
                Some("error") => Err(Failure::SubscriptionError),
                _ => Err(Failure::Unexpected),
            };
        }
    })
    .await
    .map_err(|_| Failure::Transport(Transport::Timeout))?
}

pub(super) async fn check_denied(
    socket: &mut Socket,
    audience: Audience,
    denied: Uuid,
    audit: &mut Audit,
) -> Result<(), Failure> {
    timeout_at(Instant::now() + Duration::from_secs(30), async {
        send_subscribe(socket, denied).await?;
        let denied = serde_json::to_value(denied).unwrap();
        loop {
            let event = read_event(socket).await?;
            audit.authorized(&event, audience);
            match event["type"].as_str() {
                Some("error")
                    if event["channel_id"] == denied && event["code"] == "channel_not_found" =>
                {
                    return Ok(());
                }
                Some("subscribed") if event["channel_id"] == denied => return Ok(()),
                _ if is_notice(&event) || is_delivery(&event) => {}
                _ => return Err(Failure::Unexpected),
            }
        }
    })
    .await
    .map_err(|_| Failure::Transport(Transport::Timeout))?
}

pub(super) async fn read_event(socket: &mut Socket) -> Result<Value, Failure> {
    match websocket_delivery_next(&mut socket.client, None).await {
        Some(Ok(Message::Text(text))) => {
            serde_json::from_str(text.as_ref()).map_err(|_| Failure::Unexpected)
        }
        Some(Ok(Message::Close(frame))) => {
            let code = frame.map(|f| f.code.into());
            let admission = if code == Some(1011) {
                socket.evidence.get().copied()
            } else {
                None
            };
            Err(Failure::Close { code, admission })
        }
        Some(Err(error)) => Err(Failure::Transport(Transport::from_error(&error))),
        None => Err(Failure::Transport(Transport::Eof)),
        _ => Err(Failure::Unexpected),
    }
}
