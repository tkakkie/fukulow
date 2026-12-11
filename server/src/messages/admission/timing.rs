use super::*;
use crate::observability::{test_admission_counts, watermark_timing::TimingFixture};
use futures_util::FutureExt;

#[tokio::test(start_paused = true)]
async fn watermark_stage_outcomes() {
    use Caller::SubscriptionInitial;
    let key = (Uuid::new_v4(), Uuid::new_v4());
    for (scope, disposition) in [
        (Scope::Channel, "acquired"),
        (Scope::Global, "acquired"),
        (Scope::Channel, "expired"),
        (Scope::Global, "expired"),
        (Scope::Channel, "cancelled"),
        (Scope::Global, "cancelled"),
        (Scope::Channel, "closed"),
        (Scope::Global, "closed"),
    ] {
        let timing = TimingFixture::new();
        let work = timing.scope(async {
            let admission = Admission::for_test(4, 8);
            let warm = admission
                .acquire_permit(key.0, key.1, Some(Caller::Projection))
                .await
                .unwrap();
            let channel = warm.slots.as_ref().unwrap().watermark.clone();
            let channel_gate = channel.clone().acquire_many_owned(3).await.unwrap();
            let global_gate = admission
                .watermark
                .clone()
                .acquire_many_owned(7)
                .await
                .unwrap();
            let semaphore = match scope {
                Scope::Channel => &channel,
                Scope::Global => &admission.watermark,
            };
            if disposition == "closed" {
                semaphore.close();
            }
            let mut work = Box::pin(admission.acquire(key.0, key.1, Some(SubscriptionInitial)));
            if disposition == "closed" && matches!(scope, Scope::Channel) {
                assert!(matches!(
                    work.as_mut().now_or_never(),
                    Some(Err(InternalError::Saturated))
                ));
                return;
            }
            assert!(work.as_mut().now_or_never().is_none());
            if matches!(scope, Scope::Global) {
                tokio::time::advance(Duration::from_millis(700)).await;
                drop(channel_gate);
                if disposition == "closed" {
                    assert!(matches!(
                        work.as_mut().now_or_never(),
                        Some(Err(InternalError::Saturated))
                    ));
                    return;
                }
                assert!(work.as_mut().now_or_never().is_none());
                if disposition == "acquired" {
                    drop(global_gate);
                }
            } else if disposition == "acquired" {
                drop(channel_gate);
                drop(global_gate);
            }
            match disposition {
                "acquired" => assert!(work.as_mut().now_or_never().unwrap().is_ok()),
                "expired" => {
                    tokio::time::advance(Duration::from_millis(
                        if matches!(scope, Scope::Channel) {
                            1001
                        } else {
                            301
                        },
                    ))
                    .await;
                    assert!(matches!(
                        work.as_mut().now_or_never(),
                        Some(Err(InternalError::Saturated))
                    ));
                }
                "cancelled" => drop(work),
                _ => unreachable!(),
            }
        });
        let kinds = [Rejection::WatermarkChannel, Rejection::WatermarkGlobal];
        let ((), rejections) = test_admission_counts(kinds, work).await;
        let mut expected = [0; 6];
        let mut refused = [0; 2];
        let stage = scope as usize;
        if stage == 1 || disposition == "acquired" {
            expected[0] = 1;
        }
        match disposition {
            "acquired" => expected[3] = 1,
            "expired" => {
                expected[stage * 3 + 1] = 1;
                refused[stage] = 1;
            }
            "cancelled" => expected[stage * 3 + 2] = 1,
            "closed" => refused[stage] = 1,
            _ => unreachable!(),
        }
        assert_eq!(timing.counts()[..6], expected, "{stage} {disposition}");
        assert_eq!(rejections, refused, "{stage} {disposition}");
    }
}
