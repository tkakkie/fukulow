use crate::{database, observability::tests::Capture};
use futures_util::FutureExt;
use std::time::Duration;
use tracing::instrument::WithSubscriber;

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[tokio::test(start_paused = true)]
async fn split_pool_stats_emit_independent_sequences_and_outcomes() {
    use database::PoolKind;

    let pools = database::PoolConfig::configured(None, None)
        .unwrap()
        .connect_lazy_split(
            "postgres://unused:unused@127.0.0.1:1/unused"
                .parse()
                .unwrap(),
            None,
        );
    tokio::join!(
        pools.general.close(),
        pools.send_preflight.close(),
        pools.send_admitted.close()
    );
    let output = Capture::default();
    database::test_acquisitions(
        async {
            for (pool, kind, count) in [
                (&pools.general, PoolKind::General, 1),
                (&pools.send_preflight, PoolKind::SendPreflight, 2),
                (&pools.send_admitted, PoolKind::SendAdmitted, 3),
            ] {
                for _ in 0..count {
                    assert!(matches!(
                        database::acquire_from(pool, kind).await,
                        Err(sqlx::Error::PoolClosed)
                    ));
                }
            }

            let report = database::report_app_pools_periodically(pools, || "[0,1]".into());
            tokio::pin!(report);
            assert!(report.as_mut().now_or_never().is_none());
            for _ in 0..2 {
                tokio::time::advance(Duration::from_secs(1)).await;
                assert!(report.as_mut().now_or_never().is_none());
            }
        }
        .with_subscriber(output.subscriber()),
    )
    .await;
    let rows = output.events();
    assert_eq!(rows.len(), 6);
    for (pool, closed, bins) in [
        ("general", 1, "[0,1]"),
        ("send_preflight", 2, "[]"),
        ("send_admitted", 3, "[]"),
    ] {
        let samples: Vec<_> = rows
            .iter()
            .map(|row| &row["fields"])
            .filter(|fields| fields["pool"] == pool)
            .collect();
        assert_eq!(samples.len(), 2);
        for (index, fields) in samples.into_iter().enumerate() {
            assert_eq!(fields["version"], 3);
            assert_eq!(fields["sample_sequence"], index + 1);
            assert_eq!(fields["sample_elapsed_ms"], 1000);
            assert_eq!(fields["acquire_closed"], closed);
            assert_eq!(fields["wait_count"], closed);
            assert_eq!(fields["watermark_bins_json"], bins);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn periodic_samples_are_one_second_apart_and_logs_have_only_safe_fields() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://sensitive-user:sensitive-password@127.0.0.1:1/sensitive-db")
        .unwrap();
    pool.close().await;
    database::test_acquisitions(async {
        let callback_times = std::cell::RefCell::new(Vec::new());
        assert!(database::acquire(&pool).await.is_err());
        let output = Capture::default();
        let run = async {
            let report = database::report_pool_periodically(pool, || {
                let before = unix_ms();
                callback_times.borrow_mut().push(before);
                // Separate the two possible orderings at wall-clock resolution.
                while unix_ms() <= before {
                    std::hint::spin_loop();
                }
                "[]".into()
            });
            tokio::pin!(report);
            assert!(report.as_mut().now_or_never().is_none());
            assert!(output.events().is_empty());
            for _ in 0..2 {
                tokio::time::advance(Duration::from_secs(1)).await;
                assert!(report.as_mut().now_or_never().is_none());
            }
        };
        // Sensitive ambient spans must never enter the aggregate log.
        use tracing::Instrument;
        async {
            let span =
                tracing::info_span!(target: "fukulow", "request", secret = "sensitive-token");
            run.instrument(span).await;
        }
        .with_subscriber(output.subscriber())
        .await;
        let events = output.events();
        assert_eq!(events.len(), 2);
        for (i, event) in events.iter().enumerate() {
            let fields = event["fields"].as_object().unwrap();
            assert_eq!(fields["event"], "pool_stats");
            assert_eq!(fields["version"], 3);
            assert_eq!(fields["pool"], "general");
            assert_eq!(fields["peak_counts_valid"], true);
            assert_eq!(fields["watermark_bins_json"], "[]");
            let started = fields["sample_started_unix_ms"].as_u64().unwrap();
            assert!(started > 0 && started <= callback_times.borrow()[i]);
            assert_eq!(fields["sample_sequence"], i + 1);
            assert_eq!(fields["sample_elapsed_ms"], 1000);
            assert_eq!(fields["occupancy_count"], i + 1);
            assert_eq!(fields["acquire_closed"], 1);
            assert_eq!(fields["wait_count"], 1);
            let mut expected = vec![
                "event",
                "version",
                "pool",
                "coverage",
                "uncovered_paths",
                "interval_ms",
                "sample_sequence",
                "sample_elapsed_ms",
                "sample_started_unix_ms",
                "checkout_in_use",
                "checkout_in_use_peak",
                "acquire_in_flight_peak",
                "peak_counts_valid",
                "watermark_bins_json",
                "in_use",
                "idle",
                "waiting",
                "acquire_success",
                "acquire_timeout",
                "acquire_closed",
                "acquire_io",
                "acquire_database",
                "acquire_other",
                "acquire_cancelled",
                "wait_count",
                "occupancy_count",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
            for edge in [
                100, 500, 1000, 5000, 10000, 25000, 50000, 100000, 500000, 1000000, 5000000,
            ] {
                expected.push(format!("wait_le_{edge}_us"));
            }
            for edge in [0, 1, 2, 4, 8, 16, 24, 32, 48, 64, 100] {
                expected.push(format!("occupancy_le_{edge}"));
            }
            expected.sort();
            let mut actual: Vec<_> = fields.keys().cloned().collect();
            actual.sort();
            assert_eq!(actual, expected);
            assert_eq!(fields["coverage"], "application_after_connect");
            assert_eq!(
                fields["uncovered_paths"],
                "startup_connect,migration_commands"
            );
            for (name, value) in fields {
                if ![
                    "event",
                    "pool",
                    "coverage",
                    "uncovered_paths",
                    "peak_counts_valid",
                    "watermark_bins_json",
                ]
                .contains(&name.as_str())
                {
                    assert!(value.is_u64(), "unexpected field {name}={value}");
                }
            }
            assert_eq!(event["span"], serde_json::json!({"name":"aggregates"}));
        }
        assert!(!output.text().contains("sensitive"));
        assert!(!output.text().contains("SELECT"));
    })
    .await;
}

#[fukulow_test::test]
async fn pool_peaks_capture_between_ticks(pool: sqlx::PgPool) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .test_before_acquire(false)
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    drop(pool.acquire().await.unwrap());
    while pool.num_idle() == 0 {
        tokio::task::yield_now().await;
    }
    let output = Capture::default();
    database::test_acquisitions(
        async {
            tokio::time::pause();
            {
                let report = database::report_pool_periodically(pool.clone(), || "[]".into());
                tokio::pin!(report);
                assert!(report.as_mut().now_or_never().is_none());
                assert!(
                    database::report_pool_periodically(pool.clone(), || "[]".into())
                        .now_or_never()
                        .is_some()
                );
                tokio::time::advance(Duration::from_millis(1001)).await;
                for _ in 0..32 {
                    assert!(report.as_mut().now_or_never().is_none());
                    if output.events().len() == 1 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                assert_eq!(output.events().len(), 1);

                let held = database::acquire(&pool).await.unwrap();
                let mut waiter = Box::pin(database::acquire(&pool));
                let mut other_waiter = Box::pin(database::acquire(&pool));
                assert!(waiter.as_mut().now_or_never().is_none());
                assert!(other_waiter.as_mut().now_or_never().is_none());
                drop(waiter);
                drop(other_waiter);
                drop(held.detach());
                tokio::time::advance(Duration::from_secs(1)).await;
                for _ in 0..32 {
                    assert!(report.as_mut().now_or_never().is_none());
                    if output.events().len() == 2 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                assert_eq!(output.events().len(), 2);
                tokio::time::advance(Duration::from_millis(3200)).await;
                for _ in 0..32 {
                    assert!(report.as_mut().now_or_never().is_none());
                    if output.events().len() == 3 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                for _ in 0..32 {
                    assert!(report.as_mut().now_or_never().is_none());
                    tokio::task::yield_now().await;
                }
            }
            tokio::time::advance(Duration::from_secs(2)).await;
            assert!(
                database::report_pool_periodically(pool.clone(), || "[]".into())
                    .now_or_never()
                    .is_some()
            );
            tokio::time::resume();
        }
        .with_subscriber(output.subscriber()),
    )
    .await;
    let rows = output.events();
    assert_eq!(rows.len(), 3, "{}", output.text());
    assert_eq!(rows[0]["fields"]["checkout_in_use_peak"], 0);
    assert_eq!(rows[2]["fields"]["sample_sequence"], 3);
    assert_eq!(rows[2]["fields"]["sample_elapsed_ms"], 3200);
    assert_eq!(rows[2]["fields"]["checkout_in_use_peak"], 0);
    let closing = &rows[1]["fields"];
    assert_eq!(closing["sample_sequence"], 2);
    assert_eq!(closing["sample_elapsed_ms"], 1000);
    assert_eq!(closing["in_use"], 0);
    assert_eq!(closing["checkout_in_use"], 0);
    assert_eq!(closing["waiting"], 0);
    assert_eq!(closing["checkout_in_use_peak"], 1);
    assert_eq!(closing["acquire_in_flight_peak"], 2);
    pool.close().await;
}

#[tokio::test]
async fn pool_stats_log_volume() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://127.0.0.1:1/unused")
        .unwrap();
    for (kind, max, snapshot) in [
        ("empty", false, "[]".to_owned()),
        (
            "post_burst",
            false,
            crate::observability::watermark_timing::volume_fixture(false),
        ),
        (
            "max",
            true,
            crate::observability::watermark_timing::volume_fixture(true),
        ),
    ] {
        let output = Capture::default();
        tracing::subscriber::with_default(output.subscriber(), || {
            database::test_pool_row(&pool, max, || snapshot);
        });
        let row = output.text();
        assert_eq!(row.lines().count(), 1);
        let docker_line = serde_json::json!({
            "log": row, "stream": "stderr", "time": "2026-12-02T00:00:00.000000000Z"
        })
        .to_string()
        .len()
            + 1;
        assert!(row.len() < 16 * 1024 && docker_line < 16 * 1024);
        eprintln!(
            "{kind}: app_bytes={}, docker_bytes={docker_line}",
            row.len()
        );
    }
}
