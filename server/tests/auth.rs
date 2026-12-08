#![cfg(test)]

mod support;
#[path = "support/pools.rs"]
mod test_support;

mod auth {
    mod bootstrap;
    mod credentials;
    mod failures;
    mod membership;
    mod migrations;
    mod sessions;
    mod support;
    mod throttle;
}
