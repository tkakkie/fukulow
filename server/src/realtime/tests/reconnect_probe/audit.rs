use super::super::Uuid;
use serde_json::Value;

#[derive(Clone, Copy)]
pub(super) struct Audience {
    pub(super) channel: Uuid,
    pub(super) receives_channel_activity: bool,
}

#[derive(Default)]
pub(super) struct Audit {
    pub(super) delivery_loss: usize,
    pub(super) authorization_violations: usize,
}

impl Audit {
    pub(super) fn merge(&mut self, other: Self) {
        self.delivery_loss += other.delivery_loss;
        self.authorization_violations += other.authorization_violations;
    }

    pub(super) fn authorized(&mut self, event: &Value, audience: Audience) -> bool {
        let kind = event["type"].as_str();
        let channel = match kind {
            Some("message") if event["kind"] != "move" => &event["message"]["channel_id"],
            Some(
                "message"
                | "move"
                | "message_moved"
                | "subscribed"
                | "channel_access_lost"
                | "channel_activity"
                | "read_position_changed"
                | "channel_access_gained"
                | "channel_access_revoked"
                | "channel_members_changed",
            ) => &event["channel_id"],
            _ => return true,
        };
        let channel = channel.as_str().and_then(|id| Uuid::parse_str(id).ok());
        let authorized = channel == Some(audience.channel)
            && (kind != Some("channel_activity") || audience.receives_channel_activity);
        self.authorization_violations += usize::from(!authorized);
        authorized
    }
}

pub(super) fn is_notice(event: &Value) -> bool {
    matches!(
        event["type"].as_str(),
        Some(
            "activity_ready"
                | "activity_reset"
                | "channel_activity"
                | "read_position_changed"
                | "channel_access_gained"
                | "channel_access_revoked"
                | "channel_list_changed"
                | "dm_list_changed"
                | "sections_changed"
                | "channel_members_changed"
                | "members_changed"
        )
    )
}

pub(super) fn is_delivery(event: &Value) -> bool {
    matches!(
        event["type"].as_str(),
        Some("message" | "move" | "message_moved")
    )
}

#[derive(Default)]
pub(super) struct Live {
    first: Option<Value>,
}

impl Live {
    /// The fixture has an empty history and publishes one Message. A second delivery
    /// or a first delivery at another position cannot be part of that live prefix.
    pub(super) fn observe(&mut self, event: Value, audit: &mut Audit) -> bool {
        if self.first.is_some() {
            audit.delivery_loss += 1;
            return false;
        }
        self.first = Some(event);
        true
    }

    pub(super) fn received(&self) -> bool {
        self.first.is_some()
    }

    pub(super) fn canonical(&self, canonical: Option<&Value>) -> bool {
        self.first.as_ref().is_some_and(|event| {
            event["type"] == "message"
                && event.get("kind").is_none_or(|kind| kind == "create")
                && event.get("seq").unwrap_or(&event["message"]["seq"]) == 1
                && canonical == Some(&event["message"])
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sampler_counts_foreign_message_notice_and_subscribe_ack() {
        let storm = Uuid::new_v4();
        let sampler = Audience {
            channel: Uuid::new_v4(),
            receives_channel_activity: true,
        };
        let mut audit = Audit::default();
        for event in [
            json!({"type":"message", "seq":1, "message":{"channel_id":storm}}),
            json!({"type":"channel_activity", "seq":1, "channel_id":storm}),
            json!({"type":"subscribed", "caught_up_seq":0, "channel_id":storm}),
        ] {
            assert!(!audit.authorized(&event, sampler));
        }
        assert!(audit.authorized(&json!({"type":"activity_ready"}), sampler));
        assert_eq!(audit.authorization_violations, 3);
    }

    #[test]
    fn live_audit_detects_a_duplicate_and_rejects_a_sequence_gap() {
        let canonical = json!({"id":Uuid::new_v4()});
        let message = json!({"type":"message", "kind":"create", "seq":1, "message":canonical});
        let mut audit = Audit::default();
        let mut live = Live::default();
        assert!(!live.canonical(Some(&canonical)));
        assert!(live.observe(message.clone(), &mut audit));
        assert!(live.canonical(Some(&canonical)));
        assert!(!live.observe(message.clone(), &mut audit));
        assert_eq!(audit.delivery_loss, 1);
        let mut gap = message;
        gap["seq"] = json!(2);
        let mut live = Live::default();
        assert!(live.observe(gap, &mut audit));
        assert!(!live.canonical(Some(&canonical)));
    }
}
