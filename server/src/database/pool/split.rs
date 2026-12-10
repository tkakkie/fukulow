use super::{PoolConfig, session, validate_session_settings};
use crate::database::PoolKind;
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct PoolSplit {
    pub(super) general: u32,
    pub(super) preflight: u32,
    pub(super) admitted: u32,
    pub(super) channel_list_concurrency: usize,
}

impl PoolSplit {
    pub(super) fn configured(
        total: u32,
        send: Option<&str>,
        preflight: Option<&str>,
        channel_list_concurrency: Option<&str>,
    ) -> Result<Self, &'static str> {
        fn share(value: &str) -> Option<u32> {
            value.parse().ok().filter(|value| (1..=8).contains(value))
        }
        let admitted = match send {
            Some(value) => {
                share(value).ok_or("FUKULOW_DB_SEND_CONNECTIONS must be an integer in 1..=8")?
            }
            None => (total / 5).clamp(1, 4),
        };
        let preflight = match preflight {
            Some(value) => share(value)
                .ok_or("FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS must be an integer in 1..=8")?,
            None => (total / 10).clamp(1, 2),
        };
        let general = total
            .checked_sub(admitted)
            .and_then(|remaining| remaining.checked_sub(preflight))
            .filter(|&remaining| remaining >= 1)
            .ok_or("FUKULOW_DB_MAX_CONNECTIONS must leave at least one general connection; raise it or lower FUKULOW_DB_SEND_CONNECTIONS or FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS")?;
        let channel_list_concurrency = match channel_list_concurrency {
            // Explicit values never take the last two general connections (pools of
            // 1 or 2 still allow 1); the default stays at 6 or less.
            None => general.saturating_sub(2).clamp(1, 6),
            Some(value) => value
                .parse::<u32>()
                .ok()
                .filter(|value| (1..=general.saturating_sub(2).clamp(1, 32)).contains(value))
                .ok_or(
                    "FUKULOW_CHANNEL_LIST_CONCURRENCY must be an integer in 1..=32 that leaves two general connections; set it to 1 for smaller pools or unset it",
                )?,
        };
        Ok(Self {
            general,
            preflight,
            admitted,
            channel_list_concurrency: channel_list_concurrency as usize,
        })
    }
}

#[derive(Clone)]
pub struct AppPools {
    pub general: PgPool,
    pub send_preflight: PgPool,
    pub send_admitted: PgPool,
    channel_list_concurrency: usize,
}

impl AppPools {
    pub(in crate::database) fn labelled(&self) -> [(PoolKind, &PgPool); 3] {
        [
            (PoolKind::General, &self.general),
            (PoolKind::SendPreflight, &self.send_preflight),
            (PoolKind::SendAdmitted, &self.send_admitted),
        ]
    }

    pub async fn validate_app_roles(&self) -> Result<(), Box<dyn std::error::Error>> {
        for (kind, pool) in self.labelled() {
            PoolConfig::validate_role_on(pool, kind).await?;
        }
        Ok(())
    }

    pub async fn validate_sessions(&self) -> Result<(), Box<dyn std::error::Error>> {
        for (kind, pool) in self.labelled() {
            validate_session_settings(pool, kind).await?;
        }
        Ok(())
    }

    pub fn watermark_permits(&self) -> usize {
        let general = self.general.options().get_max_connections();
        let total = general
            + self.send_preflight.options().get_max_connections()
            + self.send_admitted.options().get_max_connections();
        (((total - total.div_ceil(5)).min(16) / 2).min(general)) as usize
    }

    pub(crate) fn channel_list_concurrency(&self) -> usize {
        self.channel_list_concurrency
    }
}

impl PoolConfig {
    pub(super) async fn connect_split_with(
        &self,
        options: PgConnectOptions,
    ) -> Result<AppPools, sqlx::Error> {
        let options = session(options);
        let (general, send_preflight, send_admitted) = tokio::try_join!(
            self.share_options(self.split.general)
                .connect_with(options.clone()),
            self.share_options(self.split.preflight)
                .connect_with(options.clone()),
            self.share_options(self.split.admitted)
                .min_connections(self.split.admitted)
                .connect_with(options),
        )?;
        Ok(AppPools {
            general,
            send_preflight,
            send_admitted,
            channel_list_concurrency: self.split.channel_list_concurrency,
        })
    }

    fn share_options(&self, size: u32) -> PgPoolOptions {
        self.options().max_connections(size)
    }

    // Integration fixtures are separate crates and use the same split with no warmup.
    #[doc(hidden)]
    pub fn connect_lazy_split(
        &self,
        options: PgConnectOptions,
        idle_timeout: Option<Duration>,
    ) -> AppPools {
        let options = session(options);
        let lazy = |size| {
            self.share_options(size)
                .idle_timeout(idle_timeout)
                .connect_lazy_with(options.clone())
        };
        AppPools {
            general: lazy(self.split.general),
            send_preflight: lazy(self.split.preflight),
            send_admitted: lazy(self.split.admitted),
            channel_list_concurrency: self.split.channel_list_concurrency,
        }
    }
}
