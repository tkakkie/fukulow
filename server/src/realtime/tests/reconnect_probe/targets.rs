use super::super::{Fixture, PgPool, Uuid, channel, member, organization};
use super::audit::Audience;
use std::collections::HashSet;

pub(super) const SOCKETS_PER_ACCOUNT: usize = 32;
pub(super) const SAMPLER_COUNT: usize = 50;
pub(super) struct Targets {
    pub(super) tokens: Vec<String>,
    pub(super) sampler: Sampler,
    pub(super) fixed_production_distribution: bool,
}

pub(super) struct Sampler {
    pub(super) organization: Uuid,
    pub(super) channel: Uuid,
    pub(super) private_channel: Uuid,
    pub(super) tokens: [String; 2],
}

pub(super) async fn targets(
    pool: &PgPool,
    f: &Fixture,
    clients: usize,
    production: bool,
) -> Targets {
    let accounts = account_count(clients, production);
    let mut tokens = vec![f.token.clone()];
    for _ in 1..accounts {
        tokens.push(member(pool, f.organization).await.1);
    }
    let assignment: Vec<_> = (0..clients)
        .map(|index| {
            tokens[if production {
                index / SOCKETS_PER_ACCOUNT
            } else {
                0
            }]
            .clone()
        })
        .collect();
    let fixed_production_distribution = production
        && assignment.iter().collect::<HashSet<_>>().len() == accounts
        && assignment
            .iter()
            .enumerate()
            .all(|(index, token)| token == &tokens[index / 32]);

    let org = organization(pool).await;
    let (first_member, first_token) = member(pool, org).await;
    let (_, second_token) = member(pool, org).await;
    let sampler = Sampler {
        organization: org,
        channel: channel(pool, org, first_member, false).await,
        private_channel: channel(pool, org, first_member, true).await,
        tokens: [first_token, second_token],
    };
    Targets {
        tokens: assignment,
        sampler,
        fixed_production_distribution,
    }
}

pub(super) fn account_count(clients: usize, production: bool) -> usize {
    if production {
        clients.div_ceil(SOCKETS_PER_ACCOUNT)
    } else {
        1
    }
}

pub(super) fn storm_audience(channel: Uuid, index: usize, production: bool) -> Audience {
    Audience {
        channel,
        receives_channel_activity: production && index >= SOCKETS_PER_ACCOUNT,
    }
}
