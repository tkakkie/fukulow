//! Authenticated WebSocket transport for a single bot.
use fukulow_api::ClientMessage;
use fukulow_client_core::{Input, Token};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

use crate::{REQUEST_TIMEOUT, http::Http};

pub struct Socket {
    pub id: Token,
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl Socket {
    pub async fn open(id: Token, http: &Http) -> crate::Result<Self> {
        let mut request = http.websocket_url().into_client_request()?;
        request
            .headers_mut()
            .insert("Authorization", http.authorization());
        let (stream, _) = tokio::time::timeout(REQUEST_TIMEOUT, connect_async(request)).await??;
        Ok(Self { id, stream })
    }

    pub async fn send(&mut self, message: &ClientMessage) -> crate::Result<()> {
        let text = serde_json::to_string(message)?;
        tokio::time::timeout(REQUEST_TIMEOUT, self.stream.send(Message::text(text))).await??;
        Ok(())
    }

    pub async fn close(mut self) {
        let _ = tokio::time::timeout(REQUEST_TIMEOUT, self.stream.close(None)).await;
    }

    pub async fn receive(&mut self) -> crate::Result<Input> {
        loop {
            match self.stream.next().await {
                Some(Ok(Message::Text(text))) => {
                    return Ok(Input::SocketFrame {
                        connection: self.id,
                        event: serde_json::from_str(&text)
                            .map_err(|_| "invalid ServerEvent frame")?,
                    });
                }
                Some(Ok(Message::Close(frame))) => {
                    let _ = tokio::time::timeout(REQUEST_TIMEOUT, self.stream.flush()).await;
                    return Ok(disconnected(
                        self.id,
                        frame.map_or(1005, |close| close.code.into()),
                        true,
                    ));
                }
                Some(Ok(Message::Ping(_))) => {
                    // Tungstenite queues the matching Pong as soon as it reads the Ping.
                    if !matches!(
                        tokio::time::timeout(REQUEST_TIMEOUT, self.stream.flush()).await,
                        Ok(Ok(()))
                    ) {
                        return Ok(disconnected(self.id, 1006, true));
                    }
                }
                Some(Ok(_)) => {}
                _ => return Ok(disconnected(self.id, 1006, true)),
            }
        }
    }
}

pub fn disconnected(connection: Token, code: u16, opened: bool) -> Input {
    Input::SocketDisconnected {
        connection,
        code,
        opened,
        opaque: true,
    }
}
