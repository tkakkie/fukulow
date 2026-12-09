//! Check a page's term membership without sorting and deduplicating each body.

use std::collections::{HashMap, VecDeque};

use uuid::Uuid;

use super::{Failure, normalize, storage::MessageRow};

const CACHE_BYTES: usize = 64 * 1024 * 1024;
const CACHE_ENTRIES: usize = 65_536;

#[derive(Default)]
pub(super) struct Membership {
    normalized: HashMap<(Uuid, i64), Box<str>>,
    order: VecDeque<(Uuid, i64)>,
    bytes: usize,
}

impl Membership {
    pub(super) fn body<'a>(&'a mut self, message: &'a MessageRow) -> Result<Body<'a>, Failure> {
        let Some(body) = message.live_body()? else {
            return Ok(Body::Deleted);
        };
        if body.is_ascii() {
            return Ok(if body.bytes().any(|byte| byte.is_ascii_uppercase()) {
                Body::AsciiFold(body)
            } else {
                Body::Normalized(body)
            });
        }

        // Body changes always advance version. Reaction leaves both unchanged,
        // and Move can advance version without changing this cache's answer.
        let key = (message.id, message.version);
        if !self.normalized.contains_key(&key) {
            let value = normalize(body, || false)
                .ok_or(Failure::InvalidBody)?
                .into_boxed_str();
            while self.bytes + value.len() > CACHE_BYTES || self.order.len() >= CACHE_ENTRIES {
                let oldest = self.order.pop_front().ok_or(Failure::InvalidBody)?;
                if let Some(evicted) = self.normalized.remove(&oldest) {
                    self.bytes -= evicted.len();
                }
            }
            self.bytes += value.len();
            self.order.push_back(key);
            self.normalized.insert(key, value);
        }
        self.normalized
            .get(&key)
            .map(|value| Body::Normalized(value))
            .ok_or(Failure::InvalidBody)
    }
}

pub(super) enum Body<'a> {
    Deleted,
    AsciiFold(&'a str),
    Normalized(&'a str),
}

impl Body<'_> {
    pub(super) fn contains(&self, term: &str) -> bool {
        match self {
            Self::Deleted => false,
            Self::AsciiFold(body) => {
                // Writer terms are lowercase for ASCII input. Do not fold the
                // stored key: an uppercase key is itself damage.
                matches!(term.len(), 2 | 3)
                    && term.is_ascii()
                    && !term.bytes().any(|byte| byte.is_ascii_uppercase())
                    && body
                        .as_bytes()
                        .windows(term.len())
                        .any(|window| window.eq_ignore_ascii_case(term.as_bytes()))
            }
            Self::Normalized(body) => body.contains(term),
        }
    }
}
