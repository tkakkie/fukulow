#![cfg(test)]

mod support;

// The inline module resolves the file modules under tests/api_contract/.
mod api_contract {
    mod auth;
    mod channels;
    mod document;
    mod messages;
    mod realtime;
    mod shutdown;
}
