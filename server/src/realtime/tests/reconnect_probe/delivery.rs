use super::{
    audit::{Audience, Audit, Live, is_delivery, is_notice},
    wire::{Failure, Socket, read_event},
};
use tokio::sync::{mpsc, watch};

pub(super) struct Observation {
    pub(super) audit: Audit,
    pub(super) live: Live,
    pub(super) failure: Option<Failure>,
}

pub(super) async fn monitor(
    mut socket: Socket,
    audience: Audience,
    mut stop: watch::Receiver<bool>,
    mut audit: Audit,
    mut first: Option<mpsc::UnboundedSender<()>>,
) -> Observation {
    let mut live = Live::default();
    let failure = loop {
        let event = tokio::select! {
            event = read_event(&mut socket) => match event {
                Ok(event) => event,
                Err(failure) => break Some(failure),
            },
            _ = stop.wait_for(|stop| *stop) => break None,
        };
        if !audit.authorized(&event, audience) || is_notice(&event) {
            continue;
        }
        if !is_delivery(&event) {
            break Some(Failure::Unexpected);
        }
        if live.observe(event, &mut audit) {
            if let Some(first) = first.take() {
                let _ = first.send(());
            } else {
                audit.delivery_loss += 1;
            }
        }
    };
    Observation {
        audit,
        live,
        failure,
    }
}
