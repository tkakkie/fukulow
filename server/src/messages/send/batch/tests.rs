use super::*;
use crate::{messages::delivery::Delivery, observability::test_admission_counts};
use futures_util::FutureExt;
use uuid::Uuid;

#[tokio::test(start_paused = true)]
async fn group_deadline_is_counted_once_when_the_operation_also_rejects() {
    let kinds = [
        Admission::SendPreparation,
        Admission::SendChannel,
        Admission::SendGlobal,
    ];
    let mut counts_by_phase = Vec::new();
    for phase in [Admission::SendPreparation, Admission::SendGlobal] {
        let delivery = Delivery::default();
        let dispatcher = std::sync::Arc::new(fifo::Dispatcher::default());
        let (org, channel, sender, client) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let Ok(limiter::Begin::Leader(mut lead)) =
            delivery.send_limiter.begin((org, sender, client), 0)
        else {
            panic!("fresh limiter key");
        };
        lead.charge().unwrap();
        let (job, response) = Job::new(
            delivery.admission().reserve_send(org, channel).unwrap(),
            (sender, 0),
            crate::messages::SendMessageRequest {
                history_generation: None,
                client_message_id: client,
                body: "body".into(),
                topic_name: None,
                reply_to: None,
            },
            lead,
            delivery.work.enter(),
        );
        let mut turn = dispatcher.enqueue_send((org, channel), job);
        let (deadline, mut job) = turn.collect().await.pop().unwrap();
        let lane = job.waiter.as_ref().unwrap().group_lane(deadline, &turn);
        let send = job.send.take().unwrap();
        let mut jobs = [(deadline, Some(job))];
        let (result, counts) = test_admission_counts(
            kinds,
            while_live(&mut jobs, phase, async {
                // Advance inside the operation's poll, after select has polled its timer.
                let _ = tokio::time::advance(deadline - Instant::now()).now_or_never();
                let result = match phase {
                    Admission::SendPreparation => delivery
                        .send_preparation
                        .prepare_group(lane, &delivery.work, vec![(send.sender, send.input)])
                        .await
                        .map(drop),
                    _ => lane.admit_with(Some(&turn)).await.map(drop),
                };
                assert!(matches!(result, Err(MessageError::AdmissionRejected)));
                result
            }),
        )
        .await;

        assert!(result.is_none());
        assert!(matches!(
            response.await.unwrap(),
            Err(MessageError::AdmissionRejected)
        ));
        counts_by_phase.push(counts);
    }
    assert_eq!(counts_by_phase, [[1, 0, 0], [0, 0, 1]]);
}
