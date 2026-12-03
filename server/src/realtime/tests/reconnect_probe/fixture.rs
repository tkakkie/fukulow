use super::super::{
    Fixture, PgPool, Server, SocketGate, SocketLimits, Uuid, channel, member, organization, state,
    state_with_test_pool,
};
use super::targets::{SAMPLER_COUNT, SOCKETS_PER_ACCOUNT, account_count};
use axum::{
    extract::Request,
    middleware::{self, Next},
    response::Response,
};
use serde_json::{Value, json};

pub(super) const PER_CONNECTION_ATTRIBUTION: bool = true;

async fn track_upgrade(request: Request, next: Next) -> Response {
    let evidence = request
        .headers()
        .get(super::correlation::HEADER)
        .and_then(|id| id.to_str().ok())
        .and_then(|id| id.parse().ok())
        .and_then(super::correlation::take);
    match evidence {
        Some(evidence) => {
            crate::messages::admission_probe::observe(evidence, next.run(request)).await
        }
        None => next.run(request).await,
    }
}

pub(super) async fn fixture(pool: &PgPool, production: bool, role: Option<&str>) -> Fixture {
    let mut state = match role {
        None => state(pool).await,
        Some("superuser") if !production => state_with_test_pool(pool.clone()),
        _ => panic!("RECONNECT_APP_ROLE must be unset or superuser in throughput mode"),
    };
    if production {
        state.socket_gate = SocketGate::default();
    }
    let organization = organization(pool).await;
    let (member, token) = member(pool, organization).await;
    let channel = channel(pool, organization, member, false).await;
    let app = crate::app(state.clone(), Default::default());
    let server = Server::start(app.clone().layer(middleware::from_fn(track_upgrade))).await;
    Fixture {
        app,
        server,
        state,
        organization,
        member,
        channel,
        token,
    }
}

pub(super) fn distribution(clients: usize, production: bool) -> Value {
    let accounts = account_count(clients, production);
    if production {
        let limits = SocketLimits::default();
        assert_eq!(limits.per_account, SOCKETS_PER_ACCOUNT);
        assert!(
            clients.saturating_add(SAMPLER_COUNT) <= limits.global,
            "population exceeds the default global cap"
        );
        json!({
            "accounts": accounts,
            "mapping": "floor(client_index / 32)",
            "clients_per_full_account": SOCKETS_PER_ACCOUNT,
            "clients_on_last_account": clients - (accounts - 1) * SOCKETS_PER_ACCOUNT,
            "per_account_socket_cap": limits.per_account,
            "global_socket_cap": limits.global,
            "per_connection_frame_budget": [limits.connection_frames.burst, limits.connection_frames.per_second],
            "per_account_frame_budget": [limits.account_frames.burst, limits.account_frames.per_second],
        })
    } else {
        json!({"accounts": accounts, "mapping": "one_shared_account"})
    }
}

pub(super) fn admission_rejections(
    f: &Fixture,
    organization: Uuid,
    channel: Uuid,
) -> (Option<usize>, Option<usize>) {
    let mut storm = 0;
    let mut sampler = 0;
    for (org, chan, event) in f
        .state
        .message_delivery
        .take_watermark_events(&f.state.pool)
    {
        if matches!(event, "channel_rejection" | "global_rejection") {
            storm += usize::from((org, chan) == (f.organization, f.channel));
            sampler += usize::from((org, chan) == (organization, channel));
        }
    }
    (Some(storm), Some(sampler))
}

pub(super) fn watermark_timing() -> Option<Vec<u64>> {
    Some(serde_json::from_str(&crate::observability::watermark_timing_snapshot()).unwrap())
}

#[fukulow_test::test]
async fn reconnect_probe_recognizes_real_unauthorized_and_socket_limit_responses(pool: PgPool) {
    use super::{
        audit::{Audience, Audit},
        wire::{Failure, Handshake, Http503, attempt},
    };
    use tokio::time::{Duration, Instant};

    let f = fixture(&pool, true, None).await;
    let deadline = Instant::now() + Duration::from_secs(10);
    let audience = Audience {
        channel: f.channel,
        receives_channel_activity: false,
    };
    let mut audit = Audit::default();
    let unauthorized = format!("{}.invalid", f.organization);
    assert!(matches!(
        attempt(
            f.server.address,
            &unauthorized,
            audience,
            deadline,
            &mut audit
        )
        .await,
        Err(Failure::Handshake(Handshake::Http {
            status: 401,
            refusal: Http503::Unknown
        }))
    ));
    let mut sockets = Vec::new();
    for _ in 0..SOCKETS_PER_ACCOUNT {
        sockets.push(
            attempt(f.server.address, &f.token, audience, deadline, &mut audit)
                .await
                .unwrap()
                .0,
        );
    }
    assert!(matches!(
        attempt(f.server.address, &f.token, audience, deadline, &mut audit).await,
        Err(Failure::Handshake(Handshake::Http {
            status: 503,
            refusal: Http503::SocketLimit
        }))
    ));
}

#[fukulow_test::test]
async fn reconnect_probe_matches_real_watermark_rejection_to_its_connection(pool: PgPool) {
    use super::{
        audit::{Audience, Audit},
        wire::{Failure, attempt, connect, subscribe},
    };
    use tokio::time::{Duration, Instant};

    let app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let f = fixture(&app_pool, true, None).await;
    let audience = Audience {
        channel: f.channel,
        receives_channel_activity: false,
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut unaffected = connect(f.server.address, &f.token, deadline).await.unwrap();
    let mut held = Vec::new();
    for _ in 0..4 {
        held.push(
            f.state
                .message_delivery
                .hold_watermark_permit(&f.state.pool, f.organization, f.channel)
                .await,
        );
    }
    let mut audit = Audit::default();
    assert!(matches!(
        attempt(f.server.address, &f.token, audience, deadline, &mut audit).await,
        Err(Failure::Close {
            code: Some(1011),
            admission: Some("channel_rejection")
        })
    ));
    drop(held);
    assert_eq!(
        admission_rejections(&f, Uuid::nil(), Uuid::nil()).0,
        Some(1)
    );
    subscribe(&mut unaffected, audience, deadline, &mut audit)
        .await
        .unwrap();
    assert_eq!(audit.authorization_violations, 0);
}
