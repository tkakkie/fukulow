use crate::lock_ignoring_poison;
use std::{
    collections::HashMap,
    hash::Hash,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use axum::{extract::ConnectInfo, http::HeaderMap};
use tokio::time::Instant;
use uuid::Uuid;

mod client_ip;

use client_ip::ClientIp;

const WINDOW: Duration = Duration::from_secs(60);
const IP_LIMIT: u32 = 20;
const ACCOUNT_LIMIT: u32 = 5;
pub(super) const SECURITY_SESSION_LIMIT: u32 = 3;
pub(super) const SECURITY_ACCOUNT_LIMIT: u32 = 5;
pub(super) const MAX_KEYS: usize = 10_000;

type Account = String;

#[derive(Clone, Default)]
pub struct SignInThrottle {
    buckets: Arc<Mutex<Buckets>>,
    client_ip: ClientIp,
}

#[derive(Default)]
struct Buckets {
    ips: HashMap<IpAddr, Bucket>,
    accounts: HashMap<Account, Bucket>,
    last_prune: Option<Instant>,
}

struct Bucket {
    failures: u32,
    pending: u32,
    expires: Instant,
}

impl Bucket {
    fn refresh(&mut self, now: Instant) {
        if now >= self.expires {
            self.failures = 0;
            self.expires = now + WINDOW;
        }
    }
}

fn reserve<K: Clone + Eq + Hash>(
    buckets: &mut HashMap<K, Bucket>,
    key: K,
    limit: u32,
    now: Instant,
) -> Result<(), Duration> {
    if !buckets.contains_key(&key) && buckets.len() >= MAX_KEYS {
        buckets.retain(|_, bucket| bucket.pending > 0 || bucket.expires > now);
        if buckets.len() >= MAX_KEYS {
            // Keep reservations addressable until Drop, even across window expiry.
            let oldest = buckets
                .iter()
                .filter(|(_, bucket)| bucket.pending == 0)
                .min_by_key(|(_, bucket)| bucket.expires)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                buckets.remove(&oldest);
            } else {
                return Err(WINDOW);
            }
        }
    }
    let bucket = buckets.entry(key).or_insert(Bucket {
        failures: 0,
        pending: 0,
        expires: now + WINDOW,
    });
    bucket.refresh(now);
    if bucket.failures + bucket.pending >= limit {
        return Err(bucket.expires.saturating_duration_since(now));
    }
    bucket.pending += 1;
    Ok(())
}

fn ip_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V4(ip) => IpAddr::V4(ip),
        IpAddr::V6(ip) => {
            let [a, b, c, d, ..] = ip.segments();
            IpAddr::from([a, b, c, d, 0, 0, 0, 0])
        }
    }
}

impl SignInThrottle {
    #[cfg(test)]
    pub(super) fn pending_counts(&self) -> (u32, u32) {
        let buckets = self.lock();
        (
            buckets.ips.values().map(|bucket| bucket.pending).sum(),
            buckets.accounts.values().map(|bucket| bucket.pending).sum(),
        )
    }

    /// Proxy peer IPs/CIDRs, plus a header whose rightmost value is the client IP.
    /// Both settings must be present; the default trusts no forwarded headers.
    pub fn with_proxy_config(
        peers: Option<&str>,
        header: Option<&str>,
    ) -> Result<Self, &'static str> {
        let client_ip = ClientIp::from_config(peers, header)?;
        Ok(Self {
            client_ip,
            ..Self::default()
        })
    }

    pub(super) fn client_ip(&self, peer: ConnectInfo<SocketAddr>, headers: &HeaderMap) -> IpAddr {
        self.client_ip.select(peer, headers)
    }

    fn lock(&self) -> MutexGuard<'_, Buckets> {
        lock_ignoring_poison(&self.buckets)
    }

    pub(super) fn begin(&self, ip: IpAddr) -> Result<Attempt, Duration> {
        let now = Instant::now();
        let mut buckets = self.lock();
        if buckets
            .last_prune
            .is_none_or(|last| now.duration_since(last) >= WINDOW)
        {
            buckets
                .ips
                .retain(|_, bucket| bucket.pending > 0 || bucket.expires > now);
            buckets
                .accounts
                .retain(|_, bucket| bucket.pending > 0 || bucket.expires > now);
            buckets.last_prune = Some(now);
        }
        let ip = ip_key(ip);
        reserve(&mut buckets.ips, ip, IP_LIMIT, now)?;
        Ok(Attempt {
            throttle: self.clone(),
            ip,
            account: None,
            failed: false,
        })
    }
}

// Reserve before awaiting database/password work so concurrent requests cannot
// all pass the failure check. Cancellation, errors and success release the slot.
pub(super) struct Attempt {
    throttle: SignInThrottle,
    ip: IpAddr,
    account: Option<Account>,
    failed: bool,
}

impl Attempt {
    pub(super) fn account(&mut self, email: String) -> Result<(), Duration> {
        let account = email;
        reserve(
            &mut self.throttle.lock().accounts,
            account.clone(),
            ACCOUNT_LIMIT,
            Instant::now(),
        )?;
        self.account = Some(account);
        Ok(())
    }

    pub(super) fn failed(mut self) {
        self.failed = true;
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        let mut buckets = self.throttle.lock();
        if let Some(key) = &self.account {
            release(&mut buckets.accounts, key, self.failed);
        }
        release(&mut buckets.ips, &self.ip, self.failed);
    }
}

fn release<K: Eq + Hash>(buckets: &mut HashMap<K, Bucket>, key: &K, failed: bool) {
    if let Some(bucket) = buckets.get_mut(key) {
        bucket.pending -= 1;
        if failed {
            bucket.refresh(Instant::now());
            bucket.failures += 1;
        }
        if bucket.failures == 0 && bucket.pending == 0 {
            buckets.remove(key);
        }
    }
}

#[derive(Clone, Default)]
pub struct AccountSecurityThrottle {
    buckets: Arc<Mutex<SecurityBuckets>>,
}

#[derive(Default)]
struct SecurityBuckets {
    sessions: HashMap<Vec<u8>, Bucket>,
    accounts: HashMap<Uuid, Bucket>,
    last_prune: Option<Instant>,
}

impl AccountSecurityThrottle {
    fn lock(&self) -> MutexGuard<'_, SecurityBuckets> {
        lock_ignoring_poison(&self.buckets)
    }

    pub(super) fn begin(
        &self,
        session: Vec<u8>,
        account: Uuid,
    ) -> Result<SecurityAttempt, Duration> {
        let mut buckets = self.lock();
        let now = Instant::now();
        if buckets
            .last_prune
            .is_none_or(|last| now.duration_since(last) >= WINDOW)
        {
            buckets
                .sessions
                .retain(|_, bucket| bucket.pending > 0 || bucket.expires > now);
            buckets
                .accounts
                .retain(|_, bucket| bucket.pending > 0 || bucket.expires > now);
            buckets.last_prune = Some(now);
        }
        reserve(
            &mut buckets.sessions,
            session.clone(),
            SECURITY_SESSION_LIMIT,
            now,
        )?;
        if let Err(retry) = reserve(&mut buckets.accounts, account, SECURITY_ACCOUNT_LIMIT, now) {
            release(&mut buckets.sessions, &session, false);
            return Err(retry);
        }
        Ok(SecurityAttempt {
            throttle: self.clone(),
            session,
            account,
            failed: false,
        })
    }

    #[cfg(test)]
    pub(super) fn counts(&self, session: &[u8], account: Uuid) -> ((u32, u32), (u32, u32)) {
        let buckets = self.lock();
        let counts = |bucket: Option<&Bucket>| {
            bucket.map_or((0, 0), |bucket| (bucket.failures, bucket.pending))
        };
        (
            counts(buckets.sessions.get(session)),
            counts(buckets.accounts.get(&account)),
        )
    }
}

pub(super) struct SecurityAttempt {
    throttle: AccountSecurityThrottle,
    session: Vec<u8>,
    account: Uuid,
    failed: bool,
}

impl SecurityAttempt {
    pub(super) fn failed(mut self) {
        self.failed = true;
    }
}

impl Drop for SecurityAttempt {
    fn drop(&mut self) {
        let mut buckets = self.throttle.lock();
        release(&mut buckets.sessions, &self.session, self.failed);
        release(&mut buckets.accounts, &self.account, self.failed);
    }
}

#[cfg(test)]
mod tests;
