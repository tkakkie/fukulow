use super::{ApiError, Auth};
use crate::database::InternalError;
use crate::{AppState, lock_ignoring_poison};
use sqlx::PgPool;
use std::{
    collections::{HashMap, HashSet},
    ops::ControlFlow::{self, Break, Continue},
    sync::{Arc, Mutex, Once},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};
use uuid::Uuid;

use hooks::{ActivityHook, SubscriptionHook};
pub use hooks::{SubscriptionRecheck, SubscriptionScope};

pub(super) const SESSION_SECONDS: u32 = 30 * 24 * 60 * 60;

const RECHECK_INTERVAL: Duration = Duration::from_secs(30);
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);

type SessionKey = (Uuid, Vec<u8>);

#[derive(Clone, Copy, Default)]
struct SessionStatus {
    revoked: bool,
    failed: bool,
    membership_revoked: bool,
    account_id: Uuid,
    membership_revision: i64,
}

#[derive(Default)]
struct Sessions {
    entries: HashMap<SessionKey, watch::Sender<SessionStatus>>,
    by_token: HashMap<Vec<u8>, HashSet<SessionKey>>,
    by_member: HashMap<(Uuid, Uuid), HashSet<SessionKey>>,
    unavailable: bool,
}

/// Only connected sessions retain a signal; sign-out never wakes unrelated sessions.
#[derive(Clone)]
pub struct SessionChanges {
    activity: ActivityHook,
    sessions: Arc<Mutex<Sessions>>,
    worker: Arc<Once>,
    interval: Duration,
    timeout: Duration,
    on_fatal: Arc<dyn Fn() + Send + Sync>,
    subscriptions: SubscriptionHook,
    #[cfg(test)]
    default_fatal_calls: Option<Arc<std::sync::atomic::AtomicUsize>>,
    #[cfg(test)]
    gate: Arc<tests::SessionGates>,
}
impl Default for SessionChanges {
    fn default() -> Self {
        #[cfg(test)]
        let default_fatal_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        Self {
            subscriptions: Default::default(),
            activity: Default::default(),
            sessions: Default::default(),
            worker: Arc::new(Once::new()),
            interval: RECHECK_INTERVAL,
            timeout: CHECK_TIMEOUT,
            #[cfg(not(test))]
            on_fatal: Arc::new(|| std::process::exit(1)),
            #[cfg(test)]
            on_fatal: {
                let calls = default_fatal_calls.clone();
                Arc::new(move || {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                })
            },
            #[cfg(test)]
            default_fatal_calls: Some(default_fatal_calls),
            #[cfg(test)]
            gate: Default::default(),
        }
    }
}

impl SessionChanges {
    /// Not started is normal; reuse the supervisor's latched exit state.
    pub(crate) fn fallback_available(&self) -> bool {
        !lock_ignoring_poison(&self.sessions).unavailable
    }

    #[cfg(test)]
    fn register(&self, key: SessionKey) -> Registration {
        self.register_member(key, Uuid::nil(), 0)
    }

    fn register_member(
        &self,
        key: SessionKey,
        account_id: Uuid,
        membership_revision: i64,
    ) -> Registration {
        let mut sessions = lock_ignoring_poison(&self.sessions);
        let unavailable = sessions.unavailable;
        let signal = sessions.entries.entry(key.clone()).or_insert_with(|| {
            watch::channel(SessionStatus {
                account_id,
                membership_revision,
                ..SessionStatus::default()
            })
            .0
        });
        let status = *signal.borrow();
        if !status.revoked
            && status.account_id == account_id
            && membership_revision < status.membership_revision
        {
            // An upgrade authorized before reactivation must not replace or
            // revoke an epoch authorized against the newer Membership.
            let epoch = watch::channel(SessionStatus {
                account_id,
                membership_revision,
                membership_revoked: true,
                failed: unavailable,
                ..SessionStatus::default()
            })
            .0;
            return Registration {
                changed: epoch.subscribe(),
                guard: RegistrationGuard {
                    registry: self.clone(),
                    key,
                    epoch,
                },
            };
        }
        if !status.revoked
            && ((status.failed && !status.membership_revoked)
                || status.account_id != account_id
                || status.membership_revision != membership_revision)
        {
            // Old sockets and in-flight passes keep their original sender.
            if status.account_id != account_id || status.membership_revision != membership_revision
            {
                signal.send_modify(|status| status.membership_revoked = true);
            }
            *signal = watch::channel(SessionStatus {
                account_id,
                membership_revision,
                ..SessionStatus::default()
            })
            .0;
        }
        if unavailable {
            signal.send_modify(|status| status.failed = true);
        }
        let epoch = signal.clone();
        let changed = signal.subscribe();
        let account_id = signal.borrow().account_id;
        if status.account_id != account_id {
            remove_index(&mut sessions.by_member, &(key.0, status.account_id), &key);
        }
        sessions
            .by_token
            .entry(key.1.clone())
            .or_default()
            .insert(key.clone());
        sessions
            .by_member
            .entry((key.0, account_id))
            .or_default()
            .insert(key.clone());
        Registration {
            changed,
            guard: RegistrationGuard {
                registry: self.clone(),
                key,
                epoch,
            },
        }
    }

    pub(super) fn revoked(&self, hash: Vec<u8>) {
        let sessions = lock_ignoring_poison(&self.sessions);
        if let Some(keys) = sessions.by_token.get(&hash) {
            for key in keys {
                if let Some(signal) = sessions.entries.get(key) {
                    signal.send_modify(|status| status.revoked = true);
                }
            }
        }
    }
    pub(super) fn membership_revoked(&self, organization: Uuid, account_id: Uuid, revision: i64) {
        let sessions = lock_ignoring_poison(&self.sessions);
        if let Some(keys) = sessions.by_member.get(&(organization, account_id)) {
            for key in keys {
                if let Some(signal) = sessions.entries.get(key)
                    && signal.borrow().membership_revision < revision
                {
                    signal.send_modify(|status| status.membership_revoked = true);
                }
            }
        }
    }
}

fn remove_index<K: Eq + std::hash::Hash>(
    index: &mut HashMap<K, HashSet<SessionKey>>,
    key: &K,
    session: &SessionKey,
) {
    if let Some(entries) = index.get_mut(key) {
        entries.remove(session);
        if entries.is_empty() {
            index.remove(key);
        }
    }
}

struct Registration {
    // Drop the receiver before checking for last-socket cleanup, including concurrent drops.
    changed: watch::Receiver<SessionStatus>,
    guard: RegistrationGuard,
}

impl Registration {
    fn check_status(
        self,
        membership_deadline: impl FnOnce() -> Option<Instant>,
    ) -> ControlFlow<Result<Option<SessionWatch>, InternalError>, Self> {
        let status = *self.changed.borrow();
        if status.revoked {
            return Break(Ok(None));
        }
        if status.membership_revoked {
            return Break(Ok(Some(SessionWatch {
                registration: self,
                deadline: membership_deadline(),
            })));
        }
        if status.failed {
            return Break(Err(InternalError::Unavailable));
        }
        Continue(self)
    }
}

struct RegistrationGuard {
    registry: SessionChanges,
    key: SessionKey,
    epoch: watch::Sender<SessionStatus>,
}
impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        let mut sessions = lock_ignoring_poison(&self.registry.sessions);
        // Registration and last-receiver removal use the same lock as sign-out.
        if sessions
            .entries
            .get(&self.key)
            .is_some_and(|signal| signal.same_channel(&self.epoch) && signal.receiver_count() == 0)
        {
            let account_id = self.epoch.borrow().account_id;
            sessions.entries.remove(&self.key);
            remove_index(&mut sessions.by_token, &self.key.1, &self.key);
            remove_index(
                &mut sessions.by_member,
                &(self.key.0, account_id),
                &self.key,
            );
        }
    }
}
pub(crate) struct SessionWatch {
    registration: Registration,
    deadline: Option<Instant>,
}

async fn deadline(
    pool: &PgPool,
    key: &SessionKey,
    account: Uuid,
    revision: i64,
) -> Result<(Option<Instant>, bool), InternalError> {
    let checked_at = Instant::now();
    let row = tokio::time::timeout(
        CHECK_TIMEOUT,
        crate::database::organization_read_only(pool, key.0, async |tx: &mut sqlx::PgConnection| {
            sqlx::query_as::<_, (f64, bool)>(
        "SELECT EXTRACT(EPOCH FROM (s.expires_at - clock_timestamp()))::float8, \
         COALESCE(u.deactivated_at IS NULL AND u.membership_revision = $4 AND u.account_id = $3, false) \
         FROM account_sessions s LEFT JOIN users u ON u.account_id = s.account_id AND u.organization_id = $1 \
         WHERE s.token_hash = $2 AND s.expires_at > clock_timestamp()"
    ).bind(key.0).bind(&key.1).bind(account).bind(revision).fetch_optional(tx).await
        }),
    ).await.map_err(|_| InternalError::Deadline)??;
    Ok(match row {
        Some((seconds, active)) if seconds.is_finite() && seconds > 0.0 => (
            Some(checked_at + Duration::from_secs_f64(seconds.min(f64::from(SESSION_SECONDS)))),
            active,
        ),
        _ => (None, false),
    })
}

impl Auth {
    pub(crate) async fn require_current_session(
        &self,
        tx: &mut sqlx::PgConnection,
    ) -> Result<(), ApiError> {
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM account_sessions \
             WHERE token_hash=$1 AND account_id=$2 AND expires_at > now())",
        )
        .bind(&self.token_hash)
        .bind(self.account_id)
        .fetch_one(tx)
        .await?;
        if current {
            Ok(())
        } else {
            Err(ApiError::unauthorized())
        }
    }

    /// Register revocation before checking SQL, so sign-out during upgrade cannot be missed.
    pub(crate) async fn watch_session(
        &self,
        state: &AppState,
    ) -> Result<Option<SessionWatch>, InternalError> {
        state.session_changes.start_rechecks(&state.pool);
        let registration = state.session_changes.register_member(
            (
                self.identity.organization.organization_id,
                self.token_hash.clone(),
            ),
            self.account_id,
            self.membership_revision,
        );
        let registration = match registration.check_status(|| None) {
            Continue(registration) => registration,
            Break(outcome) => return outcome,
        };
        #[cfg(test)]
        state
            .session_changes
            .pause_check(tests::Phase::Registered)
            .await;
        let checked = deadline(
            &state.pool,
            &registration.guard.key,
            self.account_id,
            self.membership_revision,
        )
        .await;
        if matches!(checked, Ok((Some(_), false))) {
            registration
                .guard
                .epoch
                .send_modify(|status| status.membership_revoked = true);
        }
        #[cfg(test)]
        state
            .session_changes
            .pause_check(tests::Phase::Checked)
            .await;
        let registration = match registration
            .check_status(|| checked.as_ref().ok().and_then(|(deadline, _)| *deadline))
        {
            Continue(registration) => registration,
            Break(outcome) => return outcome,
        };
        Ok(checked?.0.map(|deadline| SessionWatch {
            registration,
            deadline: Some(deadline),
        }))
    }
}

pub(crate) fn report_session_check_failure(error: &InternalError) {
    match error {
        InternalError::Deadline => {
            crate::observability::internal_failure("pool_timeout", "deadline")
        }
        InternalError::Unavailable => {
            crate::observability::internal_failure("pool_closed", "unavailable")
        }
        error => crate::report_internal_failure(error),
    }
}

impl SessionWatch {
    pub(crate) async fn ended(&mut self) -> Result<u16, InternalError> {
        tokio::select! {
            biased;
            _ = async {
                match self.deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => Ok(4001),
            status = self.registration.changed.wait_for(|status| status.revoked || status.membership_revoked || status.failed) => {
                match status {
                    Ok(status) if status.revoked => Ok(4001),
                    Ok(status) if status.membership_revoked => Ok(4003),
                    _ => Err(InternalError::Unavailable),
                }
            }
        }
    }
}

mod hooks;
mod recheck;

#[cfg(test)]
mod tests;
