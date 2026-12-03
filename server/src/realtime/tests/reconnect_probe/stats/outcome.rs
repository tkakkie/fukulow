use super::super::wire::{Failure, Handshake, Http503, Transport};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Class {
    KnownOverload,
    IntendedRefusal,
    UnexplainedAbnormal,
}

pub(super) fn classify(failure: &Failure) -> (Class, &'static str) {
    use Class::{IntendedRefusal, KnownOverload, UnexplainedAbnormal};
    match failure {
        Failure::Handshake(Handshake::Transport(Transport::TcpRefused)) => {
            (KnownOverload, "pre_upgrade_tcp_refused")
        }
        Failure::Handshake(Handshake::Transport(Transport::TcpReset)) => {
            (KnownOverload, "pre_upgrade_tcp_reset")
        }
        Failure::Handshake(Handshake::Transport(Transport::Timeout)) => {
            (KnownOverload, "pre_upgrade_timeout")
        }
        Failure::Handshake(Handshake::Transport(Transport::Eof)) => {
            (UnexplainedAbnormal, "pre_upgrade_eof")
        }
        Failure::Handshake(Handshake::Transport(_)) => {
            (UnexplainedAbnormal, "pre_upgrade_transport_other")
        }
        Failure::Handshake(Handshake::Http {
            status: 503,
            refusal: Http503::SocketLimit,
        }) => (IntendedRefusal, "http_503_socket_limit"),
        Failure::Handshake(Handshake::Http {
            status: 503,
            refusal: Http503::ShuttingDown,
        }) => (KnownOverload, "http_503_shutting_down"),
        Failure::Handshake(Handshake::Http { status: 503, .. }) => {
            (UnexplainedAbnormal, "http_503_unattributed")
        }
        Failure::Handshake(Handshake::Http { .. }) => (UnexplainedAbnormal, "http_other"),
        Failure::Close {
            code: Some(4029), ..
        } => (IntendedRefusal, "close_4029"),
        Failure::Close {
            code: Some(1011),
            admission: Some("channel_rejection"),
        } => (KnownOverload, "close_1011_channel_rejection"),
        Failure::Close {
            code: Some(1011),
            admission: Some("global_rejection"),
        } => (KnownOverload, "close_1011_global_rejection"),
        Failure::Close {
            code: Some(1011), ..
        } => (UnexplainedAbnormal, "close_1011_unmatched"),
        Failure::Close { code: Some(_), .. } => (UnexplainedAbnormal, "close_other_code"),
        Failure::Close { code: None, .. } => (UnexplainedAbnormal, "close_without_code"),
        Failure::Transport(Transport::TcpReset) => (UnexplainedAbnormal, "post_upgrade_tcp_reset"),
        Failure::Transport(Transport::Eof) => {
            (UnexplainedAbnormal, "post_upgrade_eof_without_close")
        }
        Failure::Transport(Transport::Timeout) => {
            (UnexplainedAbnormal, "post_upgrade_read_timeout")
        }
        Failure::Transport(_) => (UnexplainedAbnormal, "post_upgrade_transport_other"),
        Failure::SubscriptionError => (UnexplainedAbnormal, "subscribe_error_reply"),
        Failure::Unexpected => (UnexplainedAbnormal, "unexpected_frame_or_reply"),
    }
}

type Counts = BTreeMap<&'static str, usize>;

#[derive(Default)]
pub(in super::super) struct Outcomes {
    failed: usize,
    known_overload: Counts,
    intended_refusal: Counts,
    unexplained_abnormal: Counts,
}

impl Outcomes {
    pub(in super::super) fn record(&mut self, failure: &Failure) {
        self.failed += 1;
        let (class, subclass) = classify(failure);
        let counts = match class {
            Class::KnownOverload => &mut self.known_overload,
            Class::IntendedRefusal => &mut self.intended_refusal,
            Class::UnexplainedAbnormal => &mut self.unexplained_abnormal,
        };
        *counts.entry(subclass).or_default() += 1;
    }

    pub(super) fn reconcile(&mut self, events: usize) {
        let Some(unmatched) = self.unexplained_abnormal.get_mut("close_1011_unmatched") else {
            return;
        };
        let matched = events.min(*unmatched);
        *unmatched -= matched;
        if *unmatched == 0 {
            self.unexplained_abnormal.remove("close_1011_unmatched");
        }
        if matched != 0 {
            self.known_overload.insert("close_1011_reconciled", matched);
        }
    }

    pub(in super::super) fn merge(&mut self, other: Self) {
        self.failed += other.failed;
        for (destination, source) in [
            (&mut self.known_overload, other.known_overload),
            (&mut self.intended_refusal, other.intended_refusal),
            (&mut self.unexplained_abnormal, other.unexplained_abnormal),
        ] {
            for (key, count) in source {
                *destination.entry(key).or_default() += count;
            }
        }
    }

    pub(in super::super) fn write(&self, summary: &mut Value) {
        let block = |counts: &Counts| json!({"total": counts.values().sum::<usize>(), "by_subclass": counts});
        summary["outcome_classes"] = json!({
            "known_overload": block(&self.known_overload),
            "intended_refusal": block(&self.intended_refusal),
            "unexplained_abnormal": block(&self.unexplained_abnormal),
        });
        summary["known_overload"] = json!(self.known_overload.values().sum::<usize>());
        summary["unexplained_abnormal"] = json!(self.unexplained_abnormal.values().sum::<usize>());
        summary["failed_outcomes"] = json!(self.failed);
        summary["abnormal_disconnects"] = summary["unexplained_abnormal"].clone();
        summary["abnormal_disconnects_by_class"] = json!(self.unexplained_abnormal);
    }
}
