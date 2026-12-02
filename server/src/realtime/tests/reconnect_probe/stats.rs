mod outcome;

use super::{
    fixture::PER_CONNECTION_ATTRIBUTION,
    wire::{Failure, Handshake, Http503, Transport},
};
use outcome::Outcomes;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

#[derive(Default)]
pub(super) struct Stats {
    latencies: Vec<f64>,
    handshakes: BTreeMap<&'static str, usize>,
    http_statuses: BTreeMap<u16, usize>,
    close_codes: BTreeMap<String, usize>,
    socket_limit_closes: usize,
    subscription_errors: usize,
    outcomes: Outcomes,
}

impl Stats {
    pub(super) fn record(&mut self, outcome: Result<f64, Failure>) {
        match outcome {
            Ok(ms) => self.latencies.push(ms),
            Err(error) => self.failure(error),
        }
    }

    pub(super) fn failure(&mut self, error: Failure) {
        self.outcomes.record(&error);
        match error {
            Failure::Handshake(handshake) => {
                let class = match handshake {
                    Handshake::Http { status, refusal } => {
                        *self.http_statuses.entry(status).or_default() += 1;
                        match (status, refusal) {
                            (503, Http503::SocketLimit) => "http_503_socket_limit",
                            (401, _) => "http_401",
                            (500..=599, _) => "http_5xx",
                            _ => "http_other",
                        }
                    }
                    Handshake::Transport(Transport::TcpRefused) => "tcp_refused",
                    Handshake::Transport(Transport::TcpReset) => "tcp_reset",
                    Handshake::Transport(Transport::Timeout) => "connect_timeout",
                    Handshake::Transport(_) => "other",
                };
                *self.handshakes.entry(class).or_default() += 1;
            }
            Failure::Close { code, .. } => {
                let label = code.map_or_else(|| "missing".into(), |code| code.to_string());
                *self.close_codes.entry(label).or_default() += 1;
                self.socket_limit_closes += usize::from(code == Some(4029));
            }
            Failure::SubscriptionError => self.subscription_errors += 1,
            _ => {}
        }
    }

    pub(super) fn successes(&self) -> usize {
        self.latencies.len()
    }

    pub(super) fn write(
        mut self,
        elapsed: Duration,
        attempts: impl IntoIterator<Item = usize>,
        rejections: Option<usize>,
        summary: &mut Value,
    ) -> Outcomes {
        self.latencies.sort_by(f64::total_cmp);
        let percentile = |p: f64| {
            let rank = (self.latencies.len() as f64 * p).ceil() as usize;
            rank.checked_sub(1).map(|index| self.latencies[index])
        };
        let mut histogram = BTreeMap::new();
        for count in attempts {
            *histogram.entry(count).or_insert(0usize) += 1;
        }
        let total_handshakes = self.handshakes.values().sum::<usize>();
        let socket_limit = self
            .handshakes
            .get("http_503_socket_limit")
            .copied()
            .unwrap_or_default();
        let closes_1011 = self.close_codes.get("1011").copied().unwrap_or_default();
        let attribution = if PER_CONNECTION_ATTRIBUTION {
            "per_connection_test_hook"
        } else if let Some(events) = rejections {
            self.outcomes.reconcile(events);
            "count_reconciliation_by_channel"
        } else {
            "no_server_admission_evidence"
        };
        summary["admission_attribution"] = json!(attribution);
        summary["admission_rejections_1011"] = json!(rejections);
        summary["elapsed_s"] = json!(elapsed.as_secs_f64());
        summary["successes"] = json!(self.latencies.len());
        let rate =
            (!elapsed.is_zero()).then(|| self.latencies.len() as f64 / elapsed.as_secs_f64());
        summary["successes_per_s"] = json!(rate);
        summary["subscribe_p50_ms"] = json!(percentile(0.50));
        summary["subscribe_p95_ms"] = json!(percentile(0.95));
        summary["subscribe_p99_ms"] = json!(percentile(0.99));
        summary["close_frames_1011"] = json!(closes_1011);
        summary["other_close_frames"] =
            json!(self.close_codes.values().sum::<usize>() - closes_1011);
        summary["close_frames_by_code"] = json!(self.close_codes);
        summary["handshake_errors"] = json!(total_handshakes);
        summary["handshake_errors_by_class"] = json!(self.handshakes);
        summary["handshake_http_statuses"] = json!(self.http_statuses);
        summary["unintended_handshake_errors"] = json!(total_handshakes - socket_limit);
        summary["intended_refusals"] = json!({
            "total": socket_limit + self.socket_limit_closes,
            "http_503_socket_limit": socket_limit,
            "close_4029": self.socket_limit_closes,
        });
        summary["subscription_errors"] = json!(self.subscription_errors);
        summary["max_attempts"] =
            json!(histogram.last_key_value().map(|(max, _)| *max).unwrap_or(0));
        summary["attempts_histogram"] = json!(histogram);
        self.outcomes.write(summary);
        self.outcomes
    }
}

#[cfg(test)]
mod tests;
