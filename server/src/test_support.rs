mod gates;
pub(crate) mod http;
mod polling;
mod pools;

tokio::task_local! {
    // Scope the injected OS RNG failure to the request being polled.
    pub(crate) static FAIL_CURSOR_NONCE: ();
}

use crate::database::{AppPools, PoolConfig};

pub(crate) use gates::{Gate, Gates};
pub(crate) use polling::{
    Advisory, Blocked, Count, eventually, poll_until, wait_blocked, wait_blocked_or,
};
pub use pools::*;

pub(crate) fn with_empty_reactions(mut message: serde_json::Value) -> serde_json::Value {
    if message["deleted"] == false {
        message["reactions"] = serde_json::json!([]);
        message["my_reactions"] = serde_json::json!([]);
        message["reactions_version"] = serde_json::json!(0);
    }
    message
}

pub(crate) fn strip_empty_reactions(message: &mut serde_json::Value) {
    if message["deleted"] == false {
        let fields = message.as_object_mut().unwrap();
        assert_eq!(fields.remove("reactions"), Some(serde_json::json!([])));
        assert_eq!(fields.remove("my_reactions"), Some(serde_json::json!([])));
        assert_eq!(
            fields.remove("reactions_version"),
            Some(serde_json::json!(0))
        );
    }
}

pub(crate) fn with_connection_budget(pool: &sqlx::PgPool, total: u32) -> sqlx::PgPool {
    pool.options()
        .clone()
        .max_connections(total)
        .connect_lazy_with(pool.connect_options().as_ref().clone())
}
