//! Dispatch the core's effects and feed completions back into it.
use std::{
    collections::{BTreeMap, VecDeque},
    future::pending,
    time::Duration,
};

use fukulow_api::{ClientMessage, ListMessagesQuery, SendMessageRequest, ServerEvent};
use fukulow_client_core::{Core, Effect, Input, Page, Purpose, StepInput, Token, sync_delay};
use futures_util::{FutureExt, StreamExt, future::LocalBoxFuture, stream::FuturesUnordered};
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

use crate::{
    Identity, Result,
    http::Http,
    socket::{Socket, disconnected},
};

pub struct Bot {
    core: Core,
    http: Http,
    socket: Option<Socket>,
    http_jobs: FuturesUnordered<LocalBoxFuture<'static, Input>>,
    timers: BTreeMap<Token, Instant>,
}

impl Bot {
    pub fn new(origin: &hyper::Uri, organization: Uuid, identity: &Identity) -> Result<Self> {
        Ok(Self {
            core: Core::new(identity.member),
            http: Http::new(origin, organization, identity)?,
            socket: None,
            http_jobs: FuturesUnordered::new(),
            timers: BTreeMap::new(),
        })
    }

    pub fn core(&self) -> &Core {
        &self.core
    }

    pub async fn start(&mut self) -> Result<()> {
        self.apply(Input::SessionStart {
            self_id: self.core.session().self_id,
        })
        .await
    }

    pub async fn disconnect(&mut self) -> Result<()> {
        let socket = self.socket.take().ok_or("no open socket to disconnect")?;
        let id = socket.id;
        socket.close().await;
        self.apply(disconnected(id, 1000, true)).await
    }

    pub async fn advance(&mut self, deliver: impl FnOnce(&ServerEvent) -> bool) -> Result<()> {
        let timer = self
            .timers
            .iter()
            .min_by_key(|&(id, at)| (at, id))
            .map(|(&id, &at)| (id, at));
        let input = tokio::select! {
            result = async {
                match &mut self.socket {
                    Some(socket) => socket.receive().await,
                    None => pending().await,
                }
            } => result?,
            Some(input) = self.http_jobs.next(), if !self.http_jobs.is_empty() => input,
            input = async {
                match timer {
                    Some((id, at)) => {
                        sleep_until(at).await;
                        Input::TimerElapsed { id }
                    }
                    None => pending().await,
                }
            } => input,
        };
        match &input {
            Input::SocketFrame { event, .. } if !deliver(event) => return Ok(()),
            Input::SocketDisconnected { .. } => self.socket = None,
            Input::TimerElapsed { id } => {
                self.timers.remove(id);
            }
            _ => {}
        }
        self.apply(input).await
    }

    pub async fn apply(&mut self, input: Input) -> Result<()> {
        let mut inputs = VecDeque::from([input]);
        while let Some(input) = inputs.pop_front() {
            let output = self.core.step(StepInput {
                input,
                refresh_mention_names: false,
            });
            for effect in output.effects {
                if let Some(input) = self.execute(effect).await? {
                    inputs.push_back(input);
                }
            }
        }
        Ok(())
    }

    async fn execute(&mut self, effect: Effect) -> Result<Option<Input>> {
        match effect {
            Effect::Connect { id } => {
                self.close().await;
                return Ok(Some(match Socket::open(id, &self.http).await {
                    Ok(socket) => {
                        self.socket = Some(socket);
                        Input::ConnectionReady { connection: id }
                    }
                    Err(_) => disconnected(id, 1006, false),
                }));
            }
            Effect::Close => {
                self.close().await;
                self.http_jobs.clear();
            }
            Effect::CloseConnection { connection } => {
                if self
                    .socket
                    .as_ref()
                    .is_some_and(|socket| socket.id == connection)
                {
                    self.close().await;
                }
            }
            Effect::SignIn => return Err("Account Session ended".into()),
            Effect::ReportOrganizationUnavailable { socket } => {
                return Ok(Some(match socket {
                    Some(socket) => Input::SocketClosed {
                        connection: socket.connection,
                        code: socket.code,
                    },
                    None => Input::OrganizationUnavailable,
                }));
            }
            Effect::CheckMembership { connection } => {
                let http = self.http.clone();
                self.http_jobs
                    .push(async move { http.membership(connection).await }.boxed_local());
            }
            Effect::Subscribe {
                id,
                history_generation,
                channel,
                after_seq,
            } => {
                if let Some(socket) = &self.socket {
                    self.core.subscribe_issued(socket.id, channel, id);
                }
                return Ok(self
                    .control(ClientMessage::Subscribe {
                        history_generation,
                        channel_id: channel,
                        after_seq,
                    })
                    .await);
            }
            Effect::Unsubscribe { channel } => {
                return Ok(self
                    .control(ClientMessage::Unsubscribe {
                        channel_id: channel,
                    })
                    .await);
            }
            Effect::FetchHistory {
                history_generation,
                as_of_seq,
                id,
                channel,
                page,
                seq,
            } => {
                let http = self.http.clone();
                let query = ListMessagesQuery {
                    history_generation,
                    as_of_seq,
                    after_seq: seq.filter(|_| page == Page::After),
                    before_seq: seq.filter(|_| page == Page::Before),
                    limit: Some(50),
                };
                self.http_jobs.push(
                    async move { http.history(id, channel, page, query).await }.boxed_local(),
                );
            }
            Effect::Send {
                history_generation,
                id,
                channel,
                client_message_id,
                body,
                reply_to,
                topic_name,
            } => {
                let http = self.http.clone();
                let send = SendMessageRequest {
                    history_generation,
                    client_message_id,
                    body,
                    reply_to,
                    topic_name,
                };
                self.http_jobs
                    .push(async move { http.send(id, channel, send).await }.boxed_local());
            }
            Effect::Wait {
                id,
                purpose,
                attempt,
                delay_ms,
                ..
            } => {
                let draw_or_ms = match purpose {
                    Purpose::ReconnectBackoff => {
                        f64::from((Uuid::new_v4().as_u128() >> 96) as u32) / 4_294_967_296.0
                    }
                    Purpose::ReorderGrace => 100.0,
                    Purpose::SendRetry => delay_ms.unwrap_or(1_000) as f64,
                    Purpose::FillBackoff => 0.0,
                };
                let ms = sync_delay(purpose, attempt.unwrap_or_default(), draw_or_ms);
                self.timers
                    .insert(id, Instant::now() + Duration::from_secs_f64(ms / 1_000.0));
            }
            Effect::CancelTimer { id } => {
                self.timers.remove(&id);
            }
        }
        Ok(None)
    }

    async fn close(&mut self) {
        if let Some(socket) = self.socket.take() {
            socket.close().await;
        }
    }

    async fn control(&mut self, message: ClientMessage) -> Option<Input> {
        let socket = self.socket.as_mut()?;
        if socket.send(&message).await.is_ok() {
            return None;
        }
        let id = socket.id;
        self.socket = None;
        Some(disconnected(id, 1006, true))
    }
}
