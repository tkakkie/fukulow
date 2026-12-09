use fukulow_server::{AppState, database::AppPools};

pub fn app_state(pools: AppPools) -> AppState {
    AppState::new(pools, "setup-token-test-only".into(), Default::default())
}
