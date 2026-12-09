use super::*;
use crate::test_support::{Advisory, Blocked, Count, poll_until, wait_blocked};
use futures_util::{StreamExt, stream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;

async fn http_json(
    address: std::net::SocketAddr,
    token: &str,
    channel: Uuid,
    input: Option<Value>,
) -> Value {
    let status = if input.is_some() {
        "201 Created"
    } else {
        "200 OK"
    };
    http_status(address, token, channel, input, status).await
}

async fn http_status(
    address: std::net::SocketAddr,
    token: &str,
    channel: Uuid,
    input: Option<Value>,
    status: &str,
) -> Value {
    let method = if input.is_some() { "POST" } else { "GET" };
    let body = input.map(|value| value.to_string()).unwrap_or_default();
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream
        .write_all(
            format!(
                "{method} {} HTTP/1.1\r\nHost: {address}\r\n\
                 Authorization: Bearer {token}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                scoped_path(&format!("/api/v1/channels/{channel}/messages"), token),
                body.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    assert!(
        response.starts_with(&format!("HTTP/1.1 {status}\r\n")),
        "{response}"
    );
    serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
}

/// The unresolved Message plus 81 new sends (96 storm sends, 15 same-key retries).
const STORM_SEQS: i64 = 82;

#[fukulow_test::test]
async fn unresolved_commit_reconnect_storm_leaves_pool_headroom_for_other_organizations_and_channels(
    pool: PgPool,
) {
    // The fixture copies this capacity to its restricted app pool.
    let admin_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let f = fixture(&admin_pool).await;
    admin_pool.close().await;
    let other_channel = channel(&pool, f.organization, f.member, false).await;
    let other_org = organization(&pool).await;
    let (other_member, other_token) = member(&pool, other_org).await;
    let foreign_channel = channel(&pool, other_org, other_member, false).await;
    let address = f.server.address;
    const STORM_CLIENTS: usize = 64;
    const WATERMARK_WAITERS: usize = 4;
    // Bound the setup burst and finish handshakes before the database timeout.
    // The later attempts still reconnect under saturation.
    let mut initial_sockets = tokio::time::timeout(
        Duration::from_secs(5),
        stream::iter(0..STORM_CLIENTS + WATERMARK_WAITERS)
            .map(|_| connect_at(address, &f.token))
            .buffer_unordered(16)
            .collect::<Vec<_>>(),
    )
    .await
    .expect("all storm clients must finish their authenticated handshakes");
    let mut waiting = initial_sockets.split_off(STORM_CLIENTS);

    let key = Uuid::new_v4();
    let pending = messages::ambiguous_commit(key);
    let fault_started = tokio::time::Instant::now();
    let response = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages", f.channel),
        &f.token,
        json!({"client_message_id": key, "body": "unresolved"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let mut tx = pending.await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(tx.connection().unwrap())
        .await
        .unwrap();

    for (index, socket) in waiting.iter_mut().enumerate() {
        subscribe(socket, f.channel, 0).await;
        wait_blocked(
            &pool,
            Blocked::Advisory(Advisory::SharedBehind(pid)),
            Count::Exactly(index as i64 + 1),
            Duration::from_secs(2),
        )
        .await;
    }

    // The unresolved send owns admission; every same-Channel send/retry waits outside
    // the pool. Preserve the admitted retry to check canonical recovery after COMMIT.
    let token = f.token.clone();
    let stuck_channel = f.channel;
    let admitted_retry = tokio::spawn(async move {
        http_json(
            address,
            &token,
            stuck_channel,
            Some(json!({"client_message_id": key, "body": "unresolved"})),
        )
        .await
    });
    tokio::task::yield_now().await;
    assert!(!admitted_retry.is_finished());

    let barrier = Arc::new(tokio::sync::Barrier::new(initial_sockets.len() + 96 + 1));
    let mut reconnecting = tokio::task::JoinSet::new();
    for mut socket in initial_sockets {
        let token = f.token.clone();
        let channel = f.channel;
        let barrier = barrier.clone();
        reconnecting.spawn(async move {
            barrier.wait().await;
            for attempt in 0..3 {
                // An uncapped database lock wait cannot meet this bound.
                tokio::time::timeout(Duration::from_secs(2), async {
                    subscribe(&mut socket, channel, 0).await;
                    closed(&mut socket, 1011).await;
                })
                .await
                .expect("watermark saturation must close after bounded admission");
                if attempt < 2 {
                    drop(socket);
                    socket = connect_at(address, &token).await;
                }
            }
        });
    }
    let mut sending = tokio::task::JoinSet::new();
    for index in 0..96 {
        let token = f.token.clone();
        let barrier = barrier.clone();
        sending.spawn(async move {
            barrier.wait().await;
            // Identical retries wait on the in-flight key, at most 16 per key (#306).
            let retry = index % 2 == 0 && index < 30;
            let send_key = if retry { key } else { Uuid::new_v4() };
            let body = if retry { "unresolved" } else { "new send" };
            http_json(
                address,
                &token,
                stuck_channel,
                Some(json!({"client_message_id": send_key, "body": body})),
            )
            .await
        });
    }
    tokio::time::timeout(Duration::from_secs(5), barrier.wait())
        .await
        .expect("all storm clients must reach the start barrier");
    // Each unrelated Channel checks its own ordered writes and reads.
    let probe = |token, channel| async move {
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut socket = connect_at(address, token).await;
            subscribe(&mut socket, channel, 0).await;
            ready(&mut socket, channel, 0).await;
        })
        .await
        .expect("a stuck Channel must not consume unrelated subscription slots");
        for seq in 1..=10 {
            tokio::time::timeout(Duration::from_secs(2), async {
                let sent = http_json(
                    address,
                    token,
                    channel,
                    Some(json!({"client_message_id": Uuid::new_v4(), "body": "headroom"})),
                )
                .await;
                assert_eq!(sent["created_seq"], seq);
                let page = http_json(address, token, channel, None).await;
                assert_eq!(page["messages"].as_array().unwrap().len(), seq as usize);
                assert_eq!(
                    page["messages"][seq as usize - 1],
                    crate::test_support::with_empty_reactions(sent)
                );
            })
            .await
            .expect("unrelated HTTP read/write must obtain a pool connection within 2s");
        }
    };
    let storm = async {
        while let Some(result) = reconnecting.join_next().await {
            result.unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            probe(f.token.as_str(), other_channel),
            probe(other_token.as_str(), foreign_channel),
            storm,
        )
    })
    .await
    .expect("load/fault phase must finish before the 10s watermark deadline");
    assert!(
        fault_started.elapsed() < Duration::from_secs(8),
        "fault phase must finish within 8s of starting the unresolved send: {:?}",
        fault_started.elapsed()
    );
    assert_eq!(
        Blocked::Advisory(Advisory::SharedBehind(pid))
            .count(&pool)
            .await,
        4
    );
    assert!(
        sending.try_join_next().is_none(),
        "send waiters must remain queued until COMMIT resolves"
    );
    // Only the unresolved COMMIT and four watermark waiters may still hold connections.
    let app_pool = &f.state.pool;
    assert!(
        app_pool.size() - app_pool.num_idle() as u32 <= 5,
        "storm occupied extra pool connections"
    );

    tx.commit().await.unwrap();
    let canonical = admitted_retry.await.unwrap();
    assert_eq!(canonical["client_message_id"], json!(key));
    assert_eq!(canonical["created_seq"], 1);
    let mut seqs = std::collections::BTreeSet::from([1]);
    while let Some(result) = sending.join_next().await {
        let message = result.unwrap();
        if message["client_message_id"] == json!(key) {
            assert_eq!(message, canonical);
        } else {
            assert!(seqs.insert(message["created_seq"].as_i64().unwrap()));
        }
    }
    assert_eq!(
        seqs.into_iter().collect::<Vec<_>>(),
        (1..=STORM_SEQS).collect::<Vec<_>>()
    );
    for socket in &mut waiting {
        // COMMIT resolution can race the queued sends and the handoff snapshot.
        let mut seq = 0;
        let mut subscribed = false;
        while seq < STORM_SEQS || !subscribed {
            let value = event(socket).await;
            if value["type"] == "subscribed" {
                assert!(!subscribed);
                assert_eq!(value["caught_up_seq"], seq);
                subscribed = true;
            } else {
                seq += 1;
                assert_eq!(value["message"]["created_seq"], seq);
                if seq == 1 {
                    assert_eq!(value["message"], canonical);
                }
            }
        }
    }
    let mut recovered = f.server.connect(&f.token).await;
    subscribe(&mut recovered, f.channel, 0).await;
    for seq in 1..=STORM_SEQS {
        let value = event(&mut recovered).await;
        assert_eq!(value["message"]["created_seq"], seq);
        if seq == 1 {
            assert_eq!(value["message"], canonical);
        }
    }
    ready(&mut recovered, f.channel, STORM_SEQS).await;
}

#[fukulow_test::test]
async fn simultaneous_admitted_subscriptions_receive_canonical_live_messages(pool: PgPool) {
    let test = async {
        let admin_pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(20)
            .connect_with((*pool.connect_options()).clone())
            .await
            .unwrap();
        let f = fixture(&admin_pool).await;
        admin_pool.close().await;
        f.state.message_delivery.hold_watermark_admission_timeouts();
        let mut channels = vec![f.channel];
        for _ in 0..31 {
            channels.push(channel(&pool, f.organization, f.member, false).await);
        }
        // SQLx retries connection-limit errors on a Tokio timer. Establish the
        // whole pool with time running so a transient refusal cannot strand a
        // handshake after timers are frozen.
        let mut connections = Vec::new();
        for _ in 0..f.state.pool.options().get_max_connections() {
            connections.push(f.state.pool.acquire().await.unwrap());
        }
        drop(connections);
        tokio::time::pause();

        const SOCKETS: usize = 512;
        let barrier = Arc::new(tokio::sync::Barrier::new(SOCKETS + 1));
        // Bound TCP handshakes to avoid testing the OS listen backlog; all
        // 512 authenticated sockets issue their subscriptions together below.
        // Semaphore acquisition and connect_at have no independent read deadline.
        let handshakes = Arc::new(Semaphore::new(32));
        let mut clients = tokio::task::JoinSet::new();
        for index in 0..SOCKETS {
            let address = f.server.address;
            let token = f.token.clone();
            // Half concentrate on four popular Channels; half spread across all 32.
            // Admission still takes four Channel slots and eight global slots, but
            // its timeout is held so a slow runner cannot turn this into overload.
            let channel = if index < SOCKETS / 2 {
                channels[index % 4]
            } else {
                channels[index % channels.len()]
            };
            let barrier = barrier.clone();
            let handshakes = handshakes.clone();
            clients.spawn(async move {
                let permit = handshakes.acquire().await.unwrap();
                let mut socket = connect_at(address, &token).await;
                drop(permit);
                barrier.wait().await;
                subscribe(&mut socket, channel, 0).await;
                ready(&mut socket, channel, 0).await;
                (channel, socket)
            });
        }
        barrier.wait().await;
        let mut connected = Vec::new();
        while let Some(result) = clients.join_next().await {
            connected.push(result.unwrap());
        }
        assert_eq!(connected.len(), SOCKETS);
        let mut canonical = HashMap::new();
        for channel in channels {
            canonical.insert(channel, post(&f, channel).await);
        }
        for (channel, socket) in &mut connected {
            assert_eq!(event(socket).await["message"], canonical[channel]);
        }
    };
    // Holding only admission expiry is insufficient: the 10 s watermark work
    // deadline includes the queue, so a correct slow queue could still get 1011.
    // Freeze notification, helper read, work, pool/session/write and heartbeat
    // timers: this checks delivery after admission, not wall-clock capacity.
    // Tokio's clock.rs documents that spawn_blocking inhibits auto-advance;
    // the runtime can park during TCP/DB I/O without a self-waking busy loop.
    let (stop, stopped) = std::sync::mpsc::channel::<()>();
    let watchdog = tokio::task::spawn_blocking(move || {
        let _ = stopped.recv_timeout(Duration::from_secs(300));
    });
    tokio::select! {
        () = test => {},
        _ = watchdog => panic!("test stalled"),
    }
    // This sender also drops on panic, releasing the blocking thread immediately.
    drop(stop);
    tokio::time::resume();
}

#[fukulow_test::test]
async fn watermark_admission_expiry_closes_with_internal_error(pool: PgPool) {
    let app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let f = fixture(&app_pool).await;
    let other_channel = channel(&pool, f.organization, f.member, false).await;
    for (confirmation, global) in [(false, false), (false, true), (true, false), (true, true)] {
        // One fixture-scoped ordered record connects the caller entries to the
        // exact admission stage; no other connection subscribes during this case.
        f.state.message_delivery.take_watermark_events();
        let target = channel(&pool, f.organization, f.member, false).await;
        let mut socket = f.server.connect(&f.token).await;
        let gate = confirmation.then(|| hooks::register_replay(target));
        if let Some(gate) = &gate {
            subscribe(&mut socket, target, 0).await;
            gate.entered().await;
        }
        let mut held = Vec::new();
        for index in 0..if global { 8 } else { 4 } {
            let channel = if !global {
                target
            } else if index >= 4 {
                other_channel
            } else {
                f.channel
            };
            held.push(
                f.state
                    .message_delivery
                    .hold_watermark_permit(f.organization, channel)
                    .await,
            );
        }
        // No SQL or COMMIT is blocked: only admission can reject this socket.
        // Keep every permit until after Close, so host speed cannot release it.
        if let Some(gate) = gate {
            gate.release();
        } else {
            subscribe(&mut socket, target, 0).await;
        }
        closed(&mut socket, 1011).await;
        let mut expected = vec![(f.organization, target, "initial")];
        if confirmation {
            expected.push((f.organization, target, "confirmation"));
        }
        expected.push((
            f.organization,
            target,
            if global {
                "global_rejection"
            } else {
                "channel_rejection"
            },
        ));
        assert_eq!(
            f.state.message_delivery.take_watermark_events(),
            expected,
            "confirmation={confirmation}, global={global}",
        );
        drop(held);

        let mut accepted = f.server.connect(&f.token).await;
        subscribe(&mut accepted, target, 0).await;
        ready(&mut accepted, target, 0).await;
        let canonical = post(&f, target).await;
        assert_eq!(event(&mut accepted).await["message"], canonical);
    }
}

#[fukulow_test::test]
async fn repeated_send_transaction_timeouts_clear_residue_and_preserve_other_organization_progress(
    pool: PgPool,
) {
    let app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with(
            (*pool.connect_options())
                .clone()
                .application_name("commit-residue"),
        )
        .await
        .unwrap();
    let f = fixture(&app_pool).await;
    let foreign_org = organization(&pool).await;
    let (foreign_member, foreign_token) = member(&pool, foreign_org).await;
    let foreign_channel = channel(&pool, foreign_org, foreign_member, false).await;
    let mut before = f.server.connect(&f.token).await;
    subscribe(&mut before, f.channel, 0).await;
    ready(&mut before, f.channel, 0).await;
    let mut channels = vec![f.channel];
    for _ in 0..3 {
        channels.push(channel(&pool, f.organization, f.member, false).await);
    }
    // Non-lock COMMIT work: leave ALL production timeouts intact. A lock_timeout
    // alone cannot stop this, even after the app drops the client socket.
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION hold_commit() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN IF NEW.organization_id = '{}'::uuid THEN \
         PERFORM pg_sleep(60); END IF; RETURN NEW; END $$; \
         CREATE CONSTRAINT TRIGGER hold_commit AFTER INSERT ON messages \
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hold_commit();",
        f.organization,
    ))
    .execute(&pool)
    .await
    .unwrap();
    let keys: HashMap<_, _> = channels
        .iter()
        .map(|channel| (*channel, Uuid::new_v4()))
        .collect();
    let address = f.server.address;
    let mut residue = Vec::new();
    let mut fault_pids = std::collections::BTreeSet::new();
    let mut probes = 0;
    for (round, batch) in [
        vec![f.channel],
        vec![f.channel],
        vec![f.channel],
        channels[1..].to_vec(),
    ]
    .into_iter()
    .enumerate()
    {
        let started = std::time::Instant::now();
        let mut sending = tokio::task::JoinSet::new();
        for channel in batch {
            let key = keys[&channel];
            let token = f.token.clone();
            sending.spawn(async move {
                http_status(
                    address,
                    &token,
                    channel,
                    Some(json!({"client_message_id": key, "body": "held commit"})),
                    "500 Internal Server Error",
                )
                .await
            });
        }
        if round == 0 {
            poll_until(Duration::from_secs(2), async || {
                (!sleeping_commits(&pool).await.is_empty()).then_some(())
            })
            .await
            .unwrap();
        }
        let mut peak_backends = 0;
        tokio::time::timeout(Duration::from_secs(13), async {
            while !sending.is_empty() {
                let pids = sleeping_commits(&pool).await;
                peak_backends = peak_backends.max(pids.len());
                fault_pids.extend(pids);
                tokio::select! {
                    result = sending.join_next() => { result.unwrap().unwrap(); continue; }
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
                tokio::time::timeout(Duration::from_secs(2), async {
                    let sent = http_json(
                        address,
                        &foreign_token,
                        foreign_channel,
                        Some(json!({"client_message_id": Uuid::new_v4(), "body": "independent"})),
                    )
                    .await;
                    let seq = probes + 1;
                    assert_eq!(sent["created_seq"], seq);
                    let page = http_json(address, &foreign_token, foreign_channel, None).await;
                    assert_eq!(
                        page["messages"][seq as usize - 1],
                        crate::test_support::with_empty_reactions(sent)
                    );
                    let mut socket = connect_at(address, &foreign_token).await;
                    subscribe(&mut socket, foreign_channel, seq).await;
                    ready(&mut socket, foreign_channel, seq).await;
                })
                .await
                .expect("another Organization's HTTP reads/writes/subscriptions must keep working");
                probes += 1;
            }
        })
        .await
        .unwrap();
        // Wait for asynchronous pool returns, not for a stranded PostgreSQL COMMIT.
        tokio::time::timeout(Duration::from_millis(500), async {
            while app_pool.size() - app_pool.num_idle() as u32 != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed-out work retained pool connections");
        let remaining = sleeping_commits(&pool).await;
        fault_pids.extend(remaining.iter().copied());
        // PostgreSQL can send FATAL before clearing its backend and locks.
        let cleanup_deadline = std::time::Instant::now() + Duration::from_secs(1);
        let (backends, locks) = loop {
            let counts: (i64, i64) = sqlx::query_as(
                "SELECT (SELECT count(*) FROM pg_stat_activity WHERE pid = ANY($1)), \
                 (SELECT count(*) FROM pg_locks WHERE pid = ANY($1))",
            )
            .bind(fault_pids.iter().copied().collect::<Vec<_>>())
            .fetch_one(&pool)
            .await
            .unwrap();
            if counts == (0, 0) || std::time::Instant::now() >= cleanup_deadline {
                break counts;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        residue.push((backends, locks));
        eprintln!(
            "commit_residue round={round} elapsed_ms={} peak_sleeping_backends={peak_backends} remaining_backends={backends} remaining_locks={locks} held_pool_connections=0 probes={probes}",
            started.elapsed().as_millis()
        );
        if round == 0 {
            closed(&mut before, 1011).await;
        }
    }
    // Clean up even when run as a negative control against the original code.
    for pid in &fault_pids {
        sqlx::query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1")
            .bind(pid)
            .execute(&pool)
            .await
            .unwrap();
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let remaining: i64 = sqlx::query_scalar(
                "SELECT (SELECT count(*) FROM pg_stat_activity WHERE pid = ANY($1)) + \
                 (SELECT count(*) FROM pg_locks WHERE pid = ANY($1))",
            )
            .bind(fault_pids.iter().copied().collect::<Vec<_>>())
            .fetch_one(&pool)
            .await
            .unwrap();
            if remaining == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        residue,
        vec![(0, 0); 4],
        "PostgreSQL COMMITs outlived HTTP responses"
    );
    assert!(
        fault_pids.len() >= 6,
        "each retry must reach a fresh COMMIT"
    );
    sqlx::query("DROP TRIGGER hold_commit ON messages")
        .execute(&pool)
        .await
        .unwrap();
    for channel in channels {
        let key = keys[&channel];
        let canonical = http_json(
            address,
            &f.token,
            channel,
            Some(json!({"client_message_id": key, "body": "held commit"})),
        )
        .await;
        assert_eq!(canonical["created_seq"], 1);
        assert_eq!(
            http_json(
                address,
                &f.token,
                channel,
                Some(json!({"client_message_id": key, "body": "held commit"}))
            )
            .await,
            canonical
        );
        let next = http_json(
            address,
            &f.token,
            channel,
            Some(json!({"client_message_id": Uuid::new_v4(), "body": "next"})),
        )
        .await;
        assert_eq!(next["created_seq"], 2);
        let mut recovered = connect_at(address, &f.token).await;
        subscribe(&mut recovered, channel, 0).await;
        assert_eq!(event(&mut recovered).await["message"], canonical);
        assert_eq!(event(&mut recovered).await["message"], next);
        ready(&mut recovered, channel, 2).await;
        drop(recovered);
    }
    drop(before);
    drop(f);
    app_pool.close().await;
}

async fn sleeping_commits(pool: &PgPool) -> Vec<i32> {
    sqlx::query_scalar(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() \
        AND application_name = 'commit-residue' AND query = 'COMMIT' AND wait_event = 'PgSleep'",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

#[fukulow_test::test]
async fn sixteen_concurrent_sends_leave_reserved_capacity_for_new_subscription(pool: PgPool) {
    let app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let f = fixture(&app_pool).await;
    let foreign_org = organization(&pool).await;
    let (foreign_member, foreign_token) = member(&pool, foreign_org).await;
    let foreign_channel = channel(&pool, foreign_org, foreign_member, false).await;
    let mut channels = Vec::new();
    for _ in 0..16 {
        channels.push(channel(&pool, f.organization, f.member, false).await);
    }
    // A finite 3 s COMMIT delay represents ordinary slow work, below the 10 s
    // work deadline but above watermark admission's 1 s. All sends must succeed.
    sqlx::raw_sql(
        "CREATE FUNCTION slow_send() RETURNS trigger LANGUAGE plpgsql AS $$ \
        BEGIN PERFORM pg_sleep(3); RETURN NEW; END $$; \
        CREATE CONSTRAINT TRIGGER slow_send AFTER INSERT ON messages \
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_send();",
    )
    .execute(&pool)
    .await
    .unwrap();
    // Keep connection authentication out of the timed phases. The subscription
    // can overlap four sleeping COMMITs with more sends queued.
    let mut connections = Vec::new();
    for _ in 0..f.state.pool.options().get_max_connections() {
        connections.push(f.state.pool.acquire().await.unwrap());
    }
    drop(connections);
    let mut socket = connect_at(f.server.address, &foreign_token).await;
    let barrier = Arc::new(tokio::sync::Barrier::new(17));
    let mut sends = tokio::task::JoinSet::new();
    for channel in channels {
        let address = f.server.address;
        let token = f.token.clone();
        let barrier = barrier.clone();
        sends.spawn(async move {
            barrier.wait().await;
            http_json(
                address,
                &token,
                channel,
                Some(json!({"client_message_id": Uuid::new_v4(), "body": "normal send"})),
            )
            .await
        });
    }
    barrier.wait().await;
    wait_blocked(
        &pool,
        Blocked::EventQuery {
            event: "PgSleep",
            query: "COMMIT",
        },
        Count::AtLeast(4),
        Duration::from_secs(2),
    )
    .await;
    assert!(sends.try_join_next().is_none());
    // The four admitted connections stay occupied for >1 s while more sends
    // queue. Watermarks can still use their reserved permits on the general pool.
    tokio::time::timeout(Duration::from_secs(1), async {
        subscribe(&mut socket, foreign_channel, 0).await;
        ready(&mut socket, foreign_channel, 0).await;
    })
    .await
    .expect("sends must leave reserved watermark capacity");
    let mut completed = 0;
    while let Some(result) = sends.join_next().await {
        assert_eq!(result.unwrap()["created_seq"], 1);
        completed += 1;
    }
    assert_eq!(completed, 16);
    drop(socket);
    drop(f);
    app_pool.close().await;
}

#[fukulow_test::test]
async fn watermark_timing_callers(pool: PgPool) {
    use crate::observability::watermark_timing::TimingFixture;
    use hooks::Phase;
    let f = fixture(&pool).await;
    let timing = TimingFixture::new();
    let socket_timing = timing.clone();
    let router = Router::new()
        .route(
            "/api/v1/orgs/{org}/ws",
            axum::routing::get(
                move |State(state): State<AppState>, auth: Auth, ws: WebSocketUpgrade| {
                    let timing = socket_timing.clone();
                    async move {
                        let permit = state.socket_gate.admit(auth.account_id).unwrap();
                        let activity = state
                            .message_delivery
                            .channel_access
                            .activity
                            .register(&auth);
                        ws.on_upgrade(move |mut socket| async move {
                            timing
                                .scope(async {
                                    let mut conn =
                                        connection::Connection::new(&state, &auth, permit);
                                    if let Err(code) = conn
                                        .run(
                                            &mut socket,
                                            activity,
                                            connection::Lifecycle::default(),
                                        )
                                        .await
                                    {
                                        close(&mut socket, code).await;
                                    }
                                })
                                .await;
                        })
                    }
                },
            ),
        )
        .with_state(f.state.clone());
    let server = Server::start(router).await;
    let mut socket = server.connect(&f.token).await;
    subscribe(&mut socket, f.channel, 0).await;
    ready(&mut socket, f.channel, 0).await;
    let observed = |series: &[usize]| {
        let counters = timing.counts();
        for (index, count) in counters.into_iter().enumerate() {
            assert_eq!(
                count,
                series.iter().filter(|&&item| item == index).count() as u64,
                "series {index}"
            );
        }
    };
    observed(&[0, 3, 6, 9, 24, 27, 30, 33]);
    let gap = messages::Message {
        history_generation: Uuid::nil(),
        id: Uuid::new_v4(),
        channel_id: f.channel,
        created_seq: 2,
        version: 2,
        deleted: false,
        client_message_id: Uuid::new_v4(),
        sender: f.member,
        body: Some("synthetic live gap".into()),
        created_at: "2026-12-02T00:00:00Z".into(),
        edited_at: None,
        topic_id: None,
        reply_to: None,
        reply_root_id: None,
        mentions: None,
        reactions: None,
        my_reactions: None,
        reactions_version: None,
    };
    f.state.message_delivery.inject_live(
        f.organization,
        std::sync::Arc::new(messages::LiveMessage::new(gap).unwrap()),
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while timing.counts()[15] == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    // The live branch has no timed pool/SQL stages. The projection request uses the HTTP router.
    let response = timing
        .scope(request(
            &f.app,
            "GET",
            &format!("/api/v1/channels/{}/messages", f.channel),
            &f.token,
            Value::Null,
        ))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    observed(&[0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33]);

    let gate = hooks::register(f.channel, Phase::Registered, 0);
    let mut second = server.connect(&f.token).await;
    subscribe(&mut second, f.channel, 0).await;
    gate.entered().await;
    f.state.pool.close().await;
    gate.release();
    closed(&mut second, 1011).await;
    observed(&[0, 0, 3, 3, 6, 9, 12, 15, 18, 21, 24, 25, 27, 30, 33]);
}

#[fukulow_test::test]
async fn watermark_work_records_error_or_cancellation_only_in_active_stage(pool: PgPool) {
    use crate::observability::watermark_timing::TimingFixture;
    use futures_util::FutureExt;
    use messages::WatermarkCaller::SubscriptionInitial;
    let f = fixture(&pool).await;
    let timing = TimingFixture::new();
    timing
        .scope(async {
            // Admission needs a pool configured with reserved watermark capacity.
            // Occupy all slots in the real app pool to stop precisely at acquire.
            let mut occupied = Vec::new();
            for _ in 0..f.state.pool.options().get_max_connections() {
                occupied.push(f.state.pool.acquire().await.unwrap());
            }
            let mut pending = Box::pin(f.state.message_delivery.latest_seq(
                &f.state.pool,
                f.organization,
                f.channel,
                SubscriptionInitial,
            ));
            assert!(pending.as_mut().now_or_never().is_none());
            drop(pending);
            assert_eq!(timing.counts()[24..30], [0, 0, 1, 0, 0, 0]);
            drop(occupied);
        })
        .await;
    let organization = f.organization;
    let channel = f.channel;
    let mut lock = pool.acquire().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    sqlx::query(
        "SELECT pg_advisory_lock(hashtextextended($1::uuid::text || '/' || $2::uuid::text, 135))",
    )
    .bind(organization)
    .bind(channel)
    .execute(&mut *lock)
    .await
    .unwrap();
    timing
        .scope(async {
            let mut pending = Box::pin(f.state.message_delivery.latest_seq(
                &f.state.pool,
                organization,
                channel,
                SubscriptionInitial,
            ));
            let blocked = async {
                while Blocked::Advisory(Advisory::SharedBehind(pid))
                    .count(&pool)
                    .await
                    == 0
                {
                    tokio::task::yield_now().await;
                }
            };
            tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(5), blocked) => result.unwrap(),
                result = &mut pending => panic!("watermark finished at the barrier: {result:?}"),
            }
            drop(pending);
            assert_eq!(timing.counts()[24..30], [1, 0, 1, 0, 0, 1]);
        })
        .await;
    sqlx::query("SELECT pg_advisory_unlock_all()")
        .execute(&mut *lock)
        .await
        .unwrap();

    sqlx::query("ALTER TABLE channel_message_sequences RENAME TO withheld_watermark_sequences")
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        timing
            .scope(f.state.message_delivery.latest_seq(
                &f.state.pool,
                organization,
                channel,
                SubscriptionInitial,
            ))
            .await
            .is_err()
    );
    assert_eq!(timing.counts()[24..30], [2, 0, 1, 0, 1, 1]);
    assert_eq!(timing.counts()[30..], [0; 6]);
}
