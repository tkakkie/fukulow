use super::super::Uuid;
use super::{
    Fixture,
    audit::{Audience, Audit},
    delivery::monitor,
    targets::{SAMPLER_COUNT, SOCKETS_PER_ACCOUNT, Sampler, Targets, storm_audience},
    wire::{Failure, Socket, attempt, check_denied, connect},
};
use std::time::Duration;
use tokio::{sync::watch, task::JoinSet, time::Instant};

pub(super) struct PreparedSampler {
    pub(super) organization: Uuid,
    pub(super) audience: Audience,
    pub(super) sockets: Vec<Socket>,
    pub(super) setup_audit: Audit,
}

pub(super) struct PreparedOutage {
    pub(super) sampler: PreparedSampler,
    pub(super) storm_audit: Audit,
}

pub(super) struct SetupFailure {
    pub(super) stage: &'static str,
    pub(super) index: usize,
    pub(super) audit: Audit,
    pub(super) failure: Failure,
}

pub(super) async fn prepare_outage(
    f: &Fixture,
    targets: &Targets,
    production: bool,
) -> Result<PreparedOutage, SetupFailure> {
    let (outage, outage_rx) = watch::channel(false);
    let mut readers = JoinSet::new();
    for (index, token) in targets.tokens.iter().enumerate() {
        let audience = storm_audience(f.channel, index, production);
        let mut audit = Audit::default();
        let result = attempt(
            f.server.address,
            token,
            audience,
            Instant::now() + Duration::from_secs(30),
            &mut audit,
        )
        .await;
        let (socket, _) = match result {
            Ok(connected) => connected,
            Err(failure) => {
                return Err(SetupFailure {
                    stage: "initial storm subscribe",
                    index,
                    audit,
                    failure,
                });
            }
        };
        let outage_rx = outage_rx.clone();
        readers.spawn(async move {
            (
                index,
                monitor(socket, audience, outage_rx, audit, None).await,
            )
        });
        if let Some(result) = readers.try_join_next() {
            let (index, observed) = result.unwrap();
            return Err(SetupFailure {
                stage: "initial storm read",
                index,
                audit: observed.audit,
                failure: observed.failure.unwrap_or(Failure::Unexpected),
            });
        }
    }
    let sampler = prepare_sampler(f, &targets.sampler).await?;
    let mut storm_audit = Audit::default();
    outage.send_replace(true);
    while let Some(result) = readers.join_next().await {
        let (index, observed) = result.unwrap();
        storm_audit.merge(observed.audit);
        if let Some(failure) = observed.failure {
            storm_audit.merge(sampler.setup_audit);
            return Err(SetupFailure {
                stage: "initial storm read",
                index,
                audit: storm_audit,
                failure,
            });
        }
    }
    Ok(PreparedOutage {
        sampler,
        storm_audit,
    })
}

async fn prepare_sampler(f: &Fixture, target: &Sampler) -> Result<PreparedSampler, SetupFailure> {
    // Connect before the outage so the timed samples exercise only Subscribe.
    let mut sockets = Vec::with_capacity(SAMPLER_COUNT);
    for index in 0..SAMPLER_COUNT {
        let token = &target.tokens[index / SOCKETS_PER_ACCOUNT];
        let socket = connect(
            f.server.address,
            token,
            Instant::now() + Duration::from_secs(30),
        )
        .await
        .map_err(|failure| SetupFailure {
            stage: "sampler upgrade",
            index,
            audit: Audit::default(),
            failure,
        })?;
        sockets.push(socket);
    }
    let audience = Audience {
        channel: target.channel,
        receives_channel_activity: true,
    };
    let mut setup_audit = Audit::default();
    for (index, denied) in [
        (0, f.channel),
        (SOCKETS_PER_ACCOUNT, target.private_channel),
    ] {
        if let Err(failure) =
            check_denied(&mut sockets[index], audience, denied, &mut setup_audit).await
        {
            return Err(SetupFailure {
                stage: "sampler denial check",
                index,
                audit: setup_audit,
                failure,
            });
        }
    }
    Ok(PreparedSampler {
        organization: target.organization,
        audience,
        sockets,
        setup_audit,
    })
}
