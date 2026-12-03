pub(super) use super::super::socket_server::scoped_path;
use super::super::{ClientMessage, Uuid};
pub(super) use crate::websocket_test_support::websocket_delivery_next;

pub(super) fn subscribe_command(channel: Uuid) -> ClientMessage {
    ClientMessage::Subscribe {
        channel_id: channel,
        after_seq: 0,
        history_generation: None,
    }
}
