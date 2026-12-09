#![cfg(test)]

mod support;

fn app_state(pool: sqlx::PgPool) -> fukulow_server::AppState {
    let mut pools = fukulow_server::database::PoolConfig::configured(None, None)
        .unwrap()
        .connect_lazy_split(pool.connect_options().as_ref().clone(), None);
    pools.general = pool;
    support::app_state(pools)
}

// The inline module resolves the file modules under tests/api_contract/.
mod api_contract {
    mod auth;
    mod channels;
    mod document;
    mod message_mutations;
    mod messages;
    mod realtime;
    mod shutdown;
}
