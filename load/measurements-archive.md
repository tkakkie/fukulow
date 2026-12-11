# Measurement archive

History only, outside the normal reading path. Records are verbatim and append-only. See the [current summary](../docs/measurements.md). Issue #560 moved these records from `docs/measurements.md` at commit `b34a9be`. Relative links below keep their original `docs/` base and are not rewritten: read `workflow.md` as `../docs/workflow.md` and `spec/...` as `../docs/spec/...`.

# Measurements

Keep each area's current method, latest baseline and evidence for a current decision or open acceptance, including reproduction conditions and limits. Keep one home per result and replace or merge updates. When superseding a record, move it verbatim to a comment on the originating Issue or PR and replace it here with a pointer (area, date, `moved to #n`, reason). Omit routine and debug logs, raw artifacts and duplicates. [Writing rules](workflow.md#13-splitting-a-doc)

Past measurement records: values, conditions, compared targets, methods, limits and commits. Evidence only: nothing here is a performance, capacity or latency guarantee of `docs/spec.md`. Current decisions drawn from these records live in `docs/decisions.md`.

How to use: do not read this file whole. Search the Issue number or topic and read that section only, when doing performance work, load tests, regression investigation or comparing results. A `moved to #n` line means the full text is in that Issue or PR (searching `docs/measurements.md` history also works).

Rules for new records: keep results that affect a design decision, performance comparisons and important regression investigations; no routine test logs or debug output. State the conditions needed to reproduce and the limits. Do not commit large raw logs or artifacts. Do not compare runs with different methods or environments as a simple improvement rate. When a new measurement supersedes an old one, move the old record out as above. One measurement is recorded once.

Record text is copied verbatim from its source line(s) (values and conditions unchanged). Raw logs, artifact directories and `/private/tmp` paths named in records were kept outside Git; they are not in this repository and may no longer exist, so they cannot be restored from here.

## Raw data check (2026-11-18)

Moved verbatim from the `docs/measurements.md` header: Checked 2026-11-18 on the maintainer's Mac: gone for #137, #142, #151, #160 (except `i160-smoke-fix`), #195 send-drain logs, #196 B, #314 step 5 before-run, #469 smoke; still present for #153, #195 storms, #303, #314 step 5, #356, #409, #466, #486; Actions artifact `proxy-measure-43844208337-1` (#469) not yet expired.

## Moved records (#442, 2026-11-15)

- Subscription context round trips (#314 step 3b, 2026-11-13): moved to #314 (intermediate step; the decision lists the statement counts).
- Load baselines and before/after (#57, 2026-11-09/10): moved to #57 (historical before/after runs; method kept in "Load harness methods", conclusions in docs/decisions/load.md).
- Ambiguous-COMMIT recovery barrier (#135, 2026-11-09): moved to #135 (closed; the barrier is a current decision and its cost is stated there).
- Watermark and send admission (#147, #156, #158, #199, 2026-11-10/11): moved to #147 (closed; caps are current decisions in docs/decisions/realtime.md).
- Session fallback pass (#157, #146, 2026-11-10): moved to #157 (closed; the no-cap decision states its numbers).
- Restart policy (#163, 2026-11-10): moved to #163 (closed; checked by scripts/check-compose-restart.ts).
- Notification-failure signalling (#136, 2026-11-10): moved to #136 (closed; superseded by later delivery changes).
- Fan-out and reorder recovery (#57 item 4/6, #179, #190, 2026-11-10): moved to #57 (closed; reservation caps are current decisions).
- Module-direction check cost (#80, #318, 2026-11-14): moved to #80 (closed; the decision states the measured cost).
- Reply chain indexed paging (#139, 2026-11-11): moved to #139 (closed; the index and its limits are current decisions).
- RLS baseline before tenant RLS (#314 step 2/4, 2026-11-12/13): moved to #314 (superseded by the fresh before/after comparison kept below).
- Timeline statement persistence (#326, 2026-11-14): moved to #326 (closed; fixed and tested).
- Bounded web message windows (#308, 2026-11-14): moved to #308 (closed; caps are current decisions in docs/decisions/web.md).
- Organization activity REST reconciliation (#307 item 5, 2026-11-14): moved to #307 (closed; the debounce and jitter values are in docs/spec/realtime.md O3). Result that kept the 30 s period: 10,000 sockets, steady 967.57 REST requests/s, later periodic round trip p95 2 ms, no errors. Reproduction gap (#612): the checked-in `load/activity.ts` made no REST calls under k6 from #370 until #612, so it could not have produced these numbers; the generator source used for this run is unverified. #856 removed `load/activity.ts` and `load/activity-seed.ts`: archive-only harness, #307 done.
- Web first-paint and timeline waterfall (#345, 2026-11-14): moved to #345 (closed; findings were turned into follow-up Issues).
- Production-domain crate split Mac build reference (#378, 2026-11-15): moved to #378 (decided and deferred; the decision states the conclusion).

## Load harness methods (#20, #57)

Commands, metric definitions and limits of the load harness. Current rules: `docs/decisions/load.md` "Load testing and measurement".

### #20 heavy run command

- Source: [`docs/decisions.md` at 5023c62, line 72](https://github.com/tkakkie/fukulow/blob/5023c62a132d4bb986f5e0d14b61d4b0ced31c3e/docs/decisions.md#L72); added in 2dbc996 (PR #71).
- Issue: #20. Decision: `docs/decisions/load.md` "Load testing and measurement".

#20 manual heavy run once per milestone: `CHANNELS=1 SUBSCRIBERS=10000 PUBLISHERS=1 PUBLISH_INTERVAL_MS=100 DURATION_SECONDS=300 READY_TIMEOUT_SECONDS=60 make load` (same credentials/base URL as light); total sockets = CHANNELS × SUBSCRIBERS, PUBLISHERS is sends per batch distributed across Channels (superseded by #57 from in-flight workers); offered rate = PUBLISHERS × 1000 / PUBLISH_INTERVAL_MS, so this example offers 10 sends/s to 10,000 sockets (100,000 deliveries/s), and CHANNEL_VISIBILITY defaults to public (private also supported). Linux defaults to host networking; macOS uses `LOAD_DOCKER_NETWORK=bridge BASE_URL=http://host.docker.internal:8080`. Use a disposable database and record the commit, settings, server/database/generator resources and k6 output for identical before/after #57 comparisons; a single generator event loop can itself saturate, so this is not proof of server capacity.

### #20 metric definitions

- Source: [`docs/decisions.md` at 5023c62, line 73](https://github.com/tkakkie/fukulow/blob/5023c62a132d4bb986f5e0d14b61d4b0ced31c3e/docs/decisions.md#L73); added in 2dbc996 (PR #71).
- Issue: #20. Decision: `docs/decisions/load.md` "Load testing and measurement".

#20 metrics: concurrent_connections counts open sockets, subscribers_per_channel counts acknowledged subscriptions tagged by Channel index, concurrent_publishes counts outstanding HTTP sends, delivery_latency measures send-start to each unique WebSocket receipt on the generator clock, and publish_http_response_time includes the complete async HTTP round trip (http_req_duration is also tagged by operation). All sockets must acknowledge before publishing; missing deliveries, sequence gaps, protocol/HTTP errors and unexpected closes fail the run, with no reconnect masking loss. DB queries per send require separate database/server instrumentation in #57; the scaffold cannot infer them from the public API.

### #20 heavy-run limits

- Source: [`docs/decisions.md` at 5023c62, line 76](https://github.com/tkakkie/fukulow/blob/5023c62a132d4bb986f5e0d14b61d4b0ced31c3e/docs/decisions.md#L76); added in 2dbc996 (PR #71).
- Issue: #20. Decision: `docs/decisions/load.md` "Load testing and measurement".

#20 heavy-run limits: `make load` sets container `nofile` to 65536 (`LOAD_NOFILE` overrides it); check host/server limits and generator CPU before interpreting 10,000-socket results. External `timeout` can leave Docker running: CI names and explicitly removes its load container; manual bounded runs should set a unique `LOAD_CONTAINER_NAME` and remove it afterward. The modest #57 PR A baseline is recorded below; no 10,000-socket baseline or before/after optimization comparison has been collected.

### #57 `load-record` measurement command

- Source: [`docs/decisions.md` at 5023c62, line 95](https://github.com/tkakkie/fukulow/blob/5023c62a132d4bb986f5e0d14b61d4b0ced31c3e/docs/decisions.md#L95); added in 08d6364 (PR #132).
- Issue: #57. Decision: `docs/decisions/load.md` "Load testing and measurement".

#57 measurement command (macOS/Docker, disposable data): `CHANNELS=1 SUBSCRIBERS=20 PUBLISHERS=2 PUBLISH_INTERVAL_MS=100 DURATION_SECONDS=30 READY_TIMEOUT_SECONDS=15 DRAIN_TIMEOUT_SECONDS=10 LOAD_RESULT_DIR="$LOAD_ARTIFACTS" make load-record` (set `LOAD_ARTIFACTS` to a separate external artifact directory for each run). The runner creates a unique Compose project/image and dedicated PostgreSQL container, publishes only app port 18057 (`LOAD_PORT` overrides), uses bridge/host.docker.internal, and removes its own generator and Compose containers, network, disposable volumes and uniquely tagged app image. Shared PostgreSQL/k6 base images and Docker build cache remain; no global prune is used. It never uses shared `fukulow-pg-test`. `make load` remains the smoke scenario; use `load-record` for every before/after comparison. No new package: PostgreSQL's bundled pg_stat_statements extension is enabled only in the measurement Compose configuration.

### #57 artifacts and reporting method

- Source: [`docs/decisions.md` at 5023c62, line 96](https://github.com/tkakkie/fukulow/blob/5023c62a132d4bb986f5e0d14b61d4b0ced31c3e/docs/decisions.md#L96); added in 08d6364 (PR #132).
- Issue: #57. Decision: `docs/decisions/load.md` "Load testing and measurement".

#57 artifacts: metadata.json records source commit/dirty state, image IDs, host/Docker resources and transport; results.json records configured values, offered count/actual scheduling duration, offered sends/s (offered count divided by elapsed scheduling time), peak connections/publishes, k6 latency distributions/checks, timestamped docker stats CPU/memory/I/O samples (roughly every 2 seconds), and pg_stat_database/pg_stat_statements snapshots. SQL snapshots bracket publishing/draining after all subscriptions and before teardown; a one-second boundary pause allows capture. `handleSummary` replaces k6's readable console summary with the machine-readable LOAD_SUMMARY line. Queries exclude instrumentation. Report delta calls per offered send separately for top-level queries (excluding BEGIN/COMMIT/ROLLBACK), all top-level statements, and statements including nested FK checks. Session checks/fan-out SQL in this window are intentionally included. Inspect per-query deltas; pg_stat_database counters can lag and are supporting resource evidence, not the query-count denominator. CPU means include the one-second pre-publishing pause and the delivery drain (resource sampling spans the generator run). docker stats CPU uses 100% per core, memory is sampled container usage, and sampled peaks can miss short spikes. Preserve raw artifacts and repeat with identical configuration, image/tool versions, clean DB, Docker allocation and competing workload; no capacity conclusion from this modest single-generator run.

### #57 item 6 harness audit

- Source: [`docs/decisions.md` at 2599d3b, line 183](https://github.com/tkakkie/fukulow/blob/2599d3b9c0e79f336b5726c6f6fbbc31e5db08da/docs/decisions.md#L183); added in 2599d3b (PR #178).
- Issue: #57 item 6. Decision: `docs/decisions/load.md` "Load testing and measurement".

#57 item 6 audit: #132 already supplied response-independent absolute-deadline scheduling, SOCKETS_PER_SESSION, actual offered rate/peak connections and Docker/SQL resource recording. Final measurement adds baseline route compatibility, accepted/rejected rates and HTTP latency, Retry-After, reconnect counters, process RSS and failed-attempt provenance. Two initial single-batch windows ended before their configured 5 s; retain/exclude those artifacts, recheck deadlines after timer wakes (regression-tested), reject short windows, and rerun those points. No server contract or new dependency was introduced; measurement Compose pins the existing PostgreSQL image to 18.6.

## Topic projection paging feasibility (#137, 2026-11-11)

Target chosen before measurement: full in-process HTTP timeline-page p95 <=100 ms at concurrency 4, 50 items, both recent and deep W-relative boundaries. Query: aggregate immutable Messages <=W by Topic (min/max/count), union plain Messages, apply the exclusive boundary and descending LIMIT 51, then join only selected latest payloads/names; return ascending. Index: `messages (organization_id, channel_id, topic_id, seq)` plus the existing unique Channel/seq index. It does not establish page-size-bounded query work.

- Topic-only paging feasibility run (#137, 2026-11-11): moved to #137 (superseded by the round-1 mixed run kept below).

### #137 round-1 mixed timeline and concurrent-send remeasurement (2026-11-11)

This supersedes the preceding feasibility evidence for the current decision; the earlier Topic-only/VACUUM run remains historical. Same preselected <=100 ms timeline p95 target, four response-paced readers, 50 items, recent and deep W-relative pages. Production now fixes/validates W under the #135 barrier, releases the watermark slot and shared lock, then runs the immutable-prefix aggregate in a fresh authorization/data snapshot. No new read admission or history/candidate limits.

Reproduce sequentially with DATABASE_URL pointing at the test PostgreSQL, and no concurrent builds/tests/load probes: `MEASURE_TOPICS=5000 cargo test --release -p fukulow-server --lib measure_topic_projection_pages -- --ignored --nocapture`, then the same command with `MEASURE_TOPICS=10000` (the default). Committed runner: `server/src/messages/tests/topics/measurement.rs`; round-1 changes on base 74c1e02. Native optimized Rust 1.99.0, current-thread Tokio, 20-connection application pool, fresh SQLx database per size, Apple M5/10 CPUs/32 GiB, macOS 27.0.1 arm64, Docker 29.9.3/PostgreSQL 18.6 over loopback port 55432. Desktop/agent/background work was not isolated.

At T=5,000/10,000 Topics, seed 10 pre-W Messages per Topic plus 50,000/100,000 plain Messages, interleaved at odd/even seq, W=100,000/200,000. Every Topic moves once after W, so initial Channel size is 105,000/210,000 Messages. Run ANALYZE only; no forced VACUUM. Ten sequential warm-ups per boundary, then four readers ×100 requests (400 samples). Deep boundary is exclusive 95,000/190,000: 5,001/10,001 timeline positions consumed (about 100/200 pages). Responses verify W, all 50 exact mixed positions, and each Topic count=10 despite later activity.

During each timed window a fifth worker sends real HTTP Topic Messages to the same Channel/Topic every 50 ms (20/s nominal, first tick immediate); each send awaits its response, missed ticks are skipped. Actual rates below show no material offered-rate loss in these windows. Timings cover in-process HTTP authentication, authorization, barrier, query, serialization/decoding; send timings include persistence/COMMIT/ACK, not WebSocket receipt. They exclude fixture setup, TCP/proxy/TLS. Nearest-rank percentiles: reads sample 380/400; sends ceil(0.95×N).

| Initial Channel Messages | Boundary | Read N | Read p50 / p95 / max ms | Send N | Send p50 / p95 / max ms | Window s / sends per s |
|---:|---|---:|---|---:|---|---|
| 105,000 | Recent | 400 | 16.598 / 20.819 / 37.401 | 36 | 5.168 / 21.147 / 22.801 | 1.761 / 20.437 |
| 105,000 | Deep, exclusive 95,000 | 400 | 17.961 / 23.995 / 28.950 | 38 | 5.293 / 8.173 / 9.011 | 1.878 / 20.229 |
| 210,000 | Recent | 400 | 28.696 / 32.342 / 52.591 | 59 | 5.043 / 11.249 / 19.983 | 2.927 / 20.154 |
| 210,000 | Deep, exclusive 190,000 | 400 | 28.619 / 32.235 / 38.311 | 59 | 4.776 / 6.345 / 8.638 | 2.924 / 20.177 |

Both sizes/boundaries pass. The smaller Channel gained 74 Messages and the larger 118 over their two timed windows. A deliberately simple proportional projection from the larger point's worst read p95 crosses 100 ms at 210,000 ×100/32.342 ≈649,310 total Channel Messages (about 30,920 Topics, 618,390 pre-W mixed Messages at the same ratio). Treat ~649k as the planning stop-and-remeasure point; it is not a measured failure or safe capacity bound. Plan changes, heap visibility, cache pressure and contention can invalidate linear scaling; these single, short, warm-cache shared-host runs do not establish arbitrary-history, cold-cache or production performance. The smaller point is a scaling check, not a fitted capacity guarantee. No limits were added. Raw logs outside Git: `/private/tmp/topics-137-release-{5000,10000}.log`.

## Graceful shutdown and reconnect storm (#195, 2026-11-11 JST)

- Decision: retain 60 s overall drain / 75 s Compose grace; spread reconnect attempts with client full jitter. Source: c3f782b plus the #195 working-tree patch (production source and harness snapshots in artifacts). Docker release build, Rust 1.99.0, PostgreSQL 18.6, k6 1.8.2; Apple M5, 10 cores, 32 GiB, Docker Desktop 29.9.3 VM with 10 CPUs / 7.748 GiB. Pilot/initial runner Node 26.8.1; final runner and all image builds use pinned Node 26.13.0. Direct Docker-network HTTP, no TLS/proxy, one public Channel/Account/Member, fresh isolated DB, sequential runs. A small pilot validated the harness; both 10,000-socket runs had no concurrent test suite or publishing during restart.
- Reproduce: `LOAD_RECONNECT_STORM=1 LOAD_DIRECT_NETWORK=1 CHANNELS=1 SUBSCRIBERS=10000 SOCKETS_PER_SESSION=500 CONNECT_BATCH=100 CONNECT_INTERVAL_MS=100 PUBLISHERS=1 DURATION_SECONDS=3 PUBLISH_INTERVAL_MS=500 READY_TIMEOUT_SECONDS=120 DRAIN_TIMEOUT_SECONDS=30 make load-record`. Twenty sessions share 500 sockets each; descriptors 65,536, request timeout 45 s. Once all sockets subscribe, the runner sends SIGTERM by restarting only its isolated app; the generator uses the web client's full-jitter function, resets on `subscribed`, and resumes each gap-free cursor. Six 17-byte sends follow full recovery, expecting 60,000 deliveries. The 20-socket pilot used one session, one connect batch, readiness/drain timeouts 90/15 s; other publishing settings match.

| Sockets | All subscriptions recovered ms | Attempt count | Reconnect attempt ms min / median / p95 / p99 / max | First 1001 observed ms min–max | Docker restart command ms |
|---|---:|---:|---|---|---:|
| 20 pilot | 1,291 | 25 | 94 / 361 / 1,036.6 / 1,078.24 / 1,084 | 75–76 | 279 |
| 10,000 initial | 7,362 | 13,392 | 83 / 587 / 3,977 / 4,454 / 7,354 | 64–314 | 535 |
| 10,000 pinned repeat | 3,410 | 11,625 | 77 / 494 / 1,000 / 1,312.76 / 2,440 | 69–293 | 461 |

- Times start at the generator's restart trigger, before host command dispatch. Attempt distributions include every retry, not just the random sleep or successful reconnect. Close observations include generator scheduling/network time; Docker command time includes stop and startup, not a server-only drain measurement. The initial 10,000-socket run received exactly 10,000 shutdown 1001 frames, then transient 2,179 abnormal 1006 and 1,213 internal 1011 closes while reconnecting; zero 4008, missing deliveries, sequence gaps, load errors or send rejections. All six sends and 60,000 deliveries succeeded in each 10,000-socket run. The pinned repeat observed 10,000 shutdown 1001 and 1,625 transient 1006, no 1011/4008 or missing deliveries. The pilot had five transient 1006 and no 1011, with 120/120 deliveries. Transient failures are visible rather than treated as proof of loss; the existing per-Channel watermark admission budget limits this popular-Channel storm.
- Limits: one pilot and two 10,000-socket samples with different host runner Node versions, shared machine, k6 rather than a browser, small bodies, no traffic until subscriptions recover, no saturation of in-flight sends during this load run. No deterministic-backoff baseline or performance-improvement claim. SQL/resource snapshots span restart/replay plus publishing, so SQL/send ratios are not steady-state send costs. Controlled real-SIGTERM tests separately hold a pre-COMMIT send and detached notification, verify drain completion and short deadline expiry, then retry identical keys and replay without gaps. The 40 s admitted-send bound plus 10 s notification deadline leaves 10 s margin within 60 s; pre-admission authorization can exceed that work budget, so the overall deadline remains the unconditional escape hatch. Measurements support retaining provisional values, not a universal worst-case bound.
- Artifacts outside Git: `/private/tmp/fukulow-195-storm-20`, `/private/tmp/fukulow-195-storm-10000` and `/private/tmp/fukulow-195-storm-final-10000` hold metadata, image IDs, reconnect/Close samples, k6 metrics, SQL/resource snapshots and server logs. The final run was repeated with pinned Node and a complete source patch including newly added files; its source snapshot is authoritative for reproduction. The runner removed its containers, network, volume and uniquely tagged image after each run.

### #195 round 1 concurrent-send SIGTERM drain (2026-11-11 JST)

- Decision evidence: retain provisional 60 s overall drain / 75 s Compose grace. Three release probes drained in **777.360 / 813.652 / 804.816 ms** (median 804.816 ms, observed maximum 813.652 ms). This adds an in-flight-send measurement to the idle restart evidence above; it is not a universal upper bound or a before/after performance comparison.
- Source: 47673cd plus the PR #207 round-1 review fixes. Rust 1.99.0 native macOS arm64 release test binary, Apple M5 / 10 CPUs / 32 GiB; PostgreSQL 18.6 in a disposable Docker container, isolated random loopback port and fresh SQLx test database per run. Shared development host; no other validation suite from this worktree ran during the three timed probes. Direct loopback HTTP and Docker-published PostgreSQL, no TLS/proxy, production 20-connection application pool and admission/deadline settings.
- Reproduce with DATABASE_URL pointing to an isolated PostgreSQL 18.6 administrator database: run `cargo test --release -p fukulow-server --lib measure_sigterm_under_concurrent_sends -- --ignored --nocapture` three times. The parent sends real SIGTERM only after the child reports readiness. Establish 2,048 HTTP connections before the burst to avoid the host listen-backlog limit; send 13-byte bodies across eight public Channels in one Organization/Account Session. Pause each Channel's first transaction before COMMIT and wait for the work counter to reach 2,048: eight in-flight transactions and 2,040 queued sends. Release all eight gates immediately when shutdown begins; no artificial wait is added to the measured drain.
- Time starts when the real signal future resolves and ends when `serve` returns, including HTTP completion, detached persistence/notification and socket drain, and pool close; connection preparation, parent signal dispatch and replay verification are excluded. All three runs completed every HTTP request with 201, observed shutdown Close 1001 on the socket subscribed to all eight Channels, closed the pool and replayed all 2,048 canonical Messages in per-Channel sequence order with no duplicates or gaps.
- Limits: a native release test harness using the production router/drain, not the deployed main-process exit/runtime teardown or Compose SIGKILL path; one small-body Organization burst and one socket, not 10,000 subscribers during publishing. Gates establish the backlog but release immediately on signal, so this does not exercise prolonged COMMIT/notification stalls, admission expiry, pre-admission authorization/pool contention or a slow database. The 60 s application escape hatch / 75 s supervisor grace have substantial headroom over these samples; their worst-case sufficiency remains provisional because pre-admission SQL can exceed the work budget. Raw run logs remain outside Git at `/private/tmp/fukulow-207-send-drain-{1,2,3}.log`.

## Backup restore drill (#198 C)

Initial drill (2026-11-11 JST, #198 C): **1.82 seconds**, on Apple M5/arm64 macOS, Docker 29.9.3 with 10 CPUs / 8,319,438,848 bytes VM memory, Node 26.13.0, cached `postgres:18` = PostgreSQL 18.6 (`sha256:5a5a84b19854a9ffaa54082c166ff4ec27473a361e496e5ea167f298f2da9722`). A fresh, separately named Compose source had all 9 repository migrations, 2 Organizations, 1 Account, 2 Members with owner/guest Roles, 2 public/private Channels and grants, 2,000 synthetic Messages (seq 1–1,000 per Channel), and 3 Account Sessions. `node scripts/backup.ts` produced a 133,556-byte archive; `node scripts/restore-drill.ts` restored it with constraints, ended all Sessions and passed heap/index checks in a separate network-disabled tmpfs container, then removed it. This tiny synthetic dataset, cached image and memory-backed destination do not estimate VPS disk restore time or a full production outage. The source retained its original 2,000 Messages and 3 Sessions.

## Channel-list Unread read-position ranges (#142 review B1, 2026-11-11)

Compare the reviewed initial-seq aggregate with the production read-position query after merging main d1d5aaf. Reproduce using an isolated PostgreSQL 18.6: `DATABASE_URL=<throwaway database> cargo test --release -p fukulow-server --lib measure_unread_list_read_position_ranges -- --ignored --nocapture`; repeat with `MEASURE_HISTORY=5000` (default 50000). Committed probe: `server/src/messages/tests/unread/measurement.rs`, including the old SQL comparator; production: `server/src/messages/unread.rs::LIST_COUNTS_SQL`. No concurrent build, test suite, writer or load probe during either timed run. Native release Rust 1.99.0, Apple M5/10 CPUs/32 GiB, Darwin 27.0.0 arm64, Docker 29.9.3/PostgreSQL 18.6 over loopback port 55442, tmpfs database; desktop/background work was not isolated.

Shape: one Organization, two Members, 20 public Channels, 10 Topics per Channel (200 total). Each Channel has 5,000 or 50,000 immutable Messages, half plain (even seq), half evenly distributed across Topics (odd seq); all sent by the other Member. Total history is 100,000 or 1,000,000 Messages. There are 40 Channel positions, 200 explicit viewer Topic positions and 20 counters. Viewer initial_seq remains 0. Both Channel and Topic read positions are set to history size (fully read), then history size minus 100 (2,000 unread total: 1,000 plain plus 1,000 Topic Messages). Topic last_seq/counts match the fixture. ANALYZE all five query tables, without forced VACUUM or planner settings. Existing `messages_topic_seq (organization_id, channel_id, topic_id, seq)` supplies both range scans; no additional index is needed.

Each query/shape gets five sequential warm-ups then 50 response-paced samples on one SQLx connection pool, before then after; nearest-rank p95 is sample 48/50. Timings include pool acquisition, the count query over loopback and SQLx row decoding, excluding fixture setup, authentication, the separate visible-Channel query and HTTP/proxy/TLS. Every sample checks all 20 positions and exact plain/total counts. These are query timings, not endpoint latency or a concurrency capacity claim.

| History rows | Unread rows | Before p50 / p95 ms | After p50 / p95 ms |
|---:|---:|---:|---:|
| 100,000 | 0 | 17.320 / 18.323 | 0.602 / 0.731 |
| 100,000 | 2,000 | 17.358 / 18.053 | 0.987 / 1.065 |
| 1,000,000 | 0 | 162.140 / 174.414 | 10.559 / 11.157 |
| 1,000,000 | 2,000 | 204.778 / 255.727 | 13.773 / 14.202 |

EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON), captured after each sample window: before at 1M rows uses a Message Seq Scan (1,000,000 actual rows) with joins and grouped counts even when fully read; execution 272.273 ms fully read / 312.079 ms with the tail. After uses lateral aggregates and parameterized `messages_topic_seq` Index Scans with organization/channel/topic equality and `seq > read position`. Fully read: main scan 20 loops ×0 rows; Topic Message scan never executes (0 loops), because last_seq rejects all 200 Topics. Tail: main scan 20×50 rows, Topic scan 200×5 rows, exactly 2,000 Message rows total; no history filtering. Explain execution 9.962 / 12.322 ms. The small 200-row Topics table uses sequential scans per Channel (20×200 candidates), with 10 matching Topics per Channel; this is separate from Message history work.

Limits: at 1M rows the planner's conservative range estimates trigger JIT (69 functions, ~9.7/11.0 ms compilation in the two after plans), whereas the 100k after plans do not. Thus latency is not constant across history sizes despite eliminating reads of already-read Messages. This focused warm-cache comparison supports O(unread-range Messages + Channel/Topic lookup work), not arbitrary-history latency, cold-cache, many-Topic, simultaneous reconnect or production performance. Own Messages in unread ranges still require filtering. Raw plans/results remain outside Git at `/private/tmp/unread-142-measure-{5000,50000}.log`; older records above are unchanged.

Reproduce with the dataset and cached image above: follow [deployment: Operations](spec/deployment.md#operations-backup-and-restore-198-c), run `node scripts/backup.ts /absolute/private/backup-directory` in the separately named source Compose project, then `node scripts/restore-drill.ts /absolute/private/backup-directory/fukulow-EXAMPLE.dump`.

The measured drill time covers container startup, restore, ending Sessions and heap/index checks only. It excludes backup creation, download/image pull, incident detection, finding the right archive, permission reconciliation, database switch, app restart, client checks and human approval. Production dataset size, disk, CPU, contention and failure modes differ; measure a representative drill on the recovery hardware before estimating outage duration. No measured drill time is a guaranteed recovery deadline.

## Web Unread retained records (#272, 2026-11-12 JST)

Compare the same production Unread controller with retention disabled (`before`, only `needsUnreadRecord` replaced by always-true) and enabled (`after`). Probe: `web/src/unread-memory.test.ts`, skipped by default. From the repository root, run these separately, without concurrent tests/builds:

```bash
MEASURE_UNREAD=before npm --prefix web test -- src/unread-memory.test.ts --execArgv=--expose-gc --reporter=verbose --disableConsoleIntercept
MEASURE_UNREAD=after npm --prefix web test -- src/unread-memory.test.ts --execArgv=--expose-gc --reporter=verbose --disableConsoleIntercept
```

Conditions: main 706bb18 plus #272 working-tree changes, including PR #273 round-1 pruned-floor recovery and collect-order fixes. This rerun replaces the earlier measurement in this same unmerged PR. macOS 27.0.1 / Darwin 27.0.0 arm64, Apple M5, 10 CPUs, 32 GiB; Node v26.8.1 (local runtime, repository pin is 26.13.0), Vitest 5.1.0, default fork pool. One watched Channel, main plus Topics T/U, 100,000 distinct other-sender Messages. Bootstrap Message 1 is main; subsequent even seq are main, odd seq alternate T/U. Upstream sync retains only the current Message; projection history is empty with full coverage. Every 1,000 Messages, refetched Channel and Topic baselines advance all persisted positions to the current seq with zero counts. No visit, pending mark or HTTP retry is active. The real controller collects, merges baselines, prunes and computes snapshots; only upstream observations and HTTP results are deterministic doubles. Both modes assert zero aggregate Unread after each refresh. No per-Message mock call log or full history array is retained.

Each process warms one controller first, takes its starting `process.memoryUsage().heapUsed`, then samples after every 25,000 Messages and all baseline refreshes. `global.gc()` runs before every heap sample (`gc:true` in both runs). Starting heaps: before 11,258,072 bytes; after 11,258,816 bytes. Recorded results:

| Messages | Records before / after | Heap growth before / after (bytes) |
| --- | --- | --- |
| 25,000 | 25,000 / 0 | 5,864,072 / 338,392 |
| 50,000 | 50,000 / 0 | 11,410,048 / 359,600 |
| 75,000 | 75,000 / 0 | 17,864,808 / 381,352 |
| 100,000 | 100,000 / 0 | 22,494,176 / 395,688 |

Peak retained records: 100,000 before, 1,000 after. At 100,000 Messages, absolute post-GC heaps were 33,752,248 / 11,654,504 bytes (growth 21.452 / 0.377 MiB). This supports retaining the active baseline/aggregate/visit windows rather than all collected session history.

Limits: one deterministic process run per mode; heap includes controller metadata, Topic baseline identity bookkeeping and the test runtime, so it is not a per-Message byte estimate or an allocation/latency benchmark. Upstream sync and Topic caches, browser rendering and network scheduling are excluded. Baselines refresh every 1,000 Messages here; missing/stale scope baselines, a held aggregate or a long visit intentionally retain wider windows. The bound depends on those windows, not a fixed record cap. Separate regression tests cover baseline subtraction after local reads, held Topic positions, unresolved and advancing visits, duplicate replay, and seeded equivalence with shared events and out-of-order/backward baselines (pruned counts may be null until a post-position refetch recovers). Shared contract fixtures are unchanged.

## RLS before/after (#314 step 5, 2026-11-13 JST)

Purpose: isolate RLS enablement: B = a999a35^ (6dcadb7, context plumbing without policies), A = a999a35 (#343, RLS enabled). Fresh reruns replace the historical step 2 numbers as the comparison denominator; later context plumbing is present on both sides. Ran B/A/B/A/B/A in this session, 11:30–11:49 JST, with one fresh isolated PostgreSQL database per side/run for plans + latency and another fresh database for each end-to-end run. The detached B worktree was unchanged.

Conditions: Apple M5 / 10 CPUs / 32 GiB, macOS 27.0.1 arm64; Docker 29.9.3, VM 10 CPUs / 7.748 GiB; pinned PostgreSQL 18.6 image e3d24f69…, shared_buffers 128MB, work_mem 4MB, default JIT; k6 1.8.2 (00fdceba…); Rust 1.99.0 release images built separately from each source before timing, container Node 26.13.0, host orchestration Node 26.8.1. No competing cargo suite/build or load run was found before starting or during spot checks, so no wait was needed. Six pre-existing development PostgreSQL containers remained running, near idle; interactive desktop activity continued. No TLS/proxy, Docker bridge transport to the loopback-published app, no load warm-up. All app/pgbench/EXPLAIN connections used non-owner fukulow_app (NOBYPASSRLS).

Reproduce (test-only database/password variables supplied via environment; never record their values):

- Create B with `git worktree add --detach /private/tmp/fukulow-314-step5-before 6dcadb7`; use this worktree at a999a35 for A. Build a separate release Docker image from each source; run the same A measurement harness with `LOAD_SERVER_SOURCE` and `LOAD_APP_IMAGE` selecting that side. Before/after SQL harness files are identical. Exact runner and raw outputs: `/private/tmp/fukulow-314-step5/run.ts`, `before/run{1,2,3}/`, `after/run{1,2,3}/`; analysis and index-condition audit also stay there, outside Git.
- Plans: pinned fresh PostgreSQL 18.6, `sqlx migrate run --source "$SIDE_TREE/server/migrations"`, that side's `deploy/db-roles.sql` and `deploy/db-grants.sql`, then the unchanged `load/hot-plans/seed.sql` as owner. Same step 2 dataset: Org A 10,000 Members, 50 Channels, hot Channel 100,000 Messages (70,000 in 2,000 Topics), other Channels 2,000 each; Org B 1,000 Members and 10 × 5,000 Messages; 406,800 Channel positions and 2,000 measured-Member Topic positions, last-100 cut-off. As app role: `psql -X -v org_context=1 [-v generic=1] -f load/hot-plans/plans.sql`, six fresh-session passes per mode per run. Default's first executions are Custom; its repeated `auto.*` sections test Auto. All writes roll back. Tables use medians of passes 2–6, then the median of the three run medians; buffers are execution-root shared hits + reads, excluding planning, reported Custom; Generic. † marks >10% **and** >0.05 ms Execution Time growth in at least one mode.
- Latency: `HOTPLANS_CONTAINER="$DB" LATENCY_CTX=1 LATENCY_SECONDS=30 LATENCY_RESULT_DIR="$OUT/latency-reports" node load/hot-latency.ts`, prepared pgbench, 1 and 8 clients, three runs per side. Same historical harness: “History latest page” actually pages 51 Messages before a uniformly random cursor; Replay returns 50 after a random cursor. Each transaction uses BEGIN/local context/query/COMMIT. Each percentile and transactions/s is independently medianed across three runs; ranges are per-run p95.
- Load: `CHANNELS=1 SUBSCRIBERS=20 PUBLISHERS=2 PUBLISH_INTERVAL_MS=100 DURATION_SECONDS=30 READY_TIMEOUT_SECONDS=15 DRAIN_TIMEOUT_SECONDS=10 LOAD_RESULT_DIR="$OUT/load" LOAD_SERVER_SOURCE="$SIDE_TREE" LOAD_APP_IMAGE="$SIDE_IMAGE" make load-record`. Three runs per side, identical step 2 offered load, fresh DB and app each time.

| Query (Execution Time, ms) | Custom B → A (change) | Generic B → A (change) | Shared buffers C; G (B → A) |
|---|---:|---:|---:|
| `auth` | 0.029 → 0.037 (+27.6%) | 0.028 → 0.040 (+42.9%) | 6 → 6; 6 → 6 |
| `vis` | 0.018 → 0.023 (+27.8%) | 0.019 → 0.022 (+15.8%) | 5 → 5; 5 → 5 |
| `watermark.shared_lock` | 0.011 → 0.011 (+0.0%) | 0.012 → 0.013 (+8.3%) | 0 → 0; 0 → 0 |
| `watermark` | 0.007 → 0.011 (+57.1%) | 0.007 → 0.010 (+42.9%) | 1 → 1; 1 → 1 |
| `send.member_lock` | 0.018 → 0.021 (+16.7%) | 0.017 → 0.022 (+29.4%) | 4 → 4; 4 → 4 |
| `send.channel_public` | 0.005 → 0.006 (+20.0%) | 0.005 → 0.007 (+40.0%) | 1 → 1; 1 → 1 |
| `send.existing` | 0.020 → 0.013 (-35.0%) | 0.011 → 0.012 (+9.1%) | 3 → 3; 3 → 3 |
| `send.reply_parent` | 0.036 → 0.039 (+8.3%) | 0.038 → 0.042 (+10.5%) | 4 → 4; 4 → 4 |
| `send.channel_lock` | 0.005 → 0.005 (+0.0%) | 0.008 → 0.006 (-25.0%) | 0 → 0; 0 → 0 |
| `send.next_seq` | 0.045 → 0.046 (+2.2%) | 0.047 → 0.047 (+0.0%) | 11 → 11; 11 → 11 |
| `send.topic_join` | 0.042 → 0.038 (-9.5%) | 0.041 → 0.040 (-2.4%) | 17 → 17; 17 → 17 |
| `send.topic_id` | 0.007 → 0.007 (+0.0%) | 0.009 → 0.008 (-11.1%) | 5 → 5; 5 → 5 |
| `send.insert_message` | 0.201 → 0.181 (-10.0%) | 0.190 → 0.190 (+0.0%) | 30 → 30; 30 → 30 |
| `send.topic_record` | 0.031 → 0.034 (+9.7%) | 0.031 → 0.039 (+25.8%) | 12 → 12; 12 → 12 |
| `history.latest` | 0.035 → 0.039 (+11.4%) | 0.036 → 0.042 (+16.7%) | 8 → 8; 8 → 8 |
| `history.before_old` | 0.033 → 0.039 (+18.2%) | 0.035 → 0.041 (+17.1%) | 6 → 6; 6 → 6 |
| `timeline.latest` † | 36.760 → 41.628 (+13.2%) | 145.103 → 184.700 (+27.3%) | 5566 → 5566; 644704 → 644704 |
| `timeline.topic` | 0.135 → 0.161 (+19.3%) | 7.104 → 7.404 (+4.2%) | 336 → 336; 12478 → 12478 |
| `replay` | 0.052 → 0.056 (+7.7%) | 0.061 → 0.066 (+8.2%) | 10 → 10; 10 → 10 |
| `fanout.member_access_1024` † | 0.992 → 1.422 (+43.3%) | 1.105 → 1.560 (+41.2%) | 2181 → 2181; 3119 → 3119 |
| `fanout.access_rows_1024` † | 2.522 → 5.102 (+102.3%) | 2.679 → 2.746 (+2.5%) | 226 → 226; 9862 → 5819 |
| `unread.visible_list` † | 0.636 → 1.512 (+137.7%) | 0.700 → 1.535 (+119.3%) | 74 → 74; 74 → 74 |
| `unread.list_counts` | 20.512 → 22.418 (+9.3%) | 4.053 → 4.254 (+5.0%) | 3814 → 3864; 3814 → 3864 |
| `read.position_lock` | 0.012 → 0.015 (+25.0%) | 0.011 → 0.013 (+18.2%) | 7 → 7; 7 → 7 |
| `read.mark_channel` | 0.039 → 0.042 (+7.7%) | 0.036 → 0.038 (+5.6%) | 15 → 15; 15 → 15 |
| `read.topic_exists` | 0.011 → 0.013 (+18.2%) | 0.012 → 0.014 (+16.7%) | 3 → 3; 3 → 3 |
| `read.mark_topic` | 0.027 → 0.029 (+7.4%) | 0.026 → 0.029 (+11.5%) | 12 → 12; 12 → 12 |

| Auto (default cache mode) | Execution Time B → A, ms | Shared buffers B → A |
|---|---:|---:|
| `auto.timeline` † | 142.723 → 184.177 (+29.0%) | 644699 → 644699 |
| `auto.list_counts` | 3.828 → 4.034 (+5.4%) | 3814 → 3864 |

| Latency script / clients | B p50 / p95 / p99 ms | A p50 / p95 / p99 ms | p95 change (B; A ranges) | Transactions/s B → A |
|---|---:|---:|---:|---:|
| history-1 | 0.155 / 0.174 / 0.185 | 0.163 / 0.178 / 0.189 | +2.3% (0.172–0.179; 0.174–0.184) | 6326.8 → 6074.4 (-4.0%) |
| history-8 | 0.154 / 0.312 / 0.381 | 0.192 / 0.351 / 0.431 | +12.5% (0.306–0.358; 0.314–0.471) | 45324.1 → 38465.6 (-15.1%) |
| replay-1 | 0.151 / 0.165 / 0.174 | 0.151 / 0.166 / 0.177 | +0.6% (0.163–0.168; 0.161–0.170) | 6568.7 → 6537.8 (-0.5%) |
| replay-8 | 0.177 / 0.350 / 0.436 | 0.183 / 0.338 / 0.408 | -3.4% (0.291–0.383; 0.306–0.437) | 40492.2 → 40406.8 (-0.2%) |

| Load side/run | Accepted sends / s | Deliveries / missing / errors | Delivery median / p95 / p99 ms | Send HTTP median / p95 / p99 ms | Queries/send | Peak CPU app / DB / generator % |
|---|---:|---|---|---|---:|---|
| B1 | 600 / 19.9993 | 12,000 / 0 / 0 | 8 / 12 / 15 | 7 / 10 / 13 | 11.010 | 5.97 / 8.85 / 8.98 |
| A1 | 600 / 20.0000 | 12,000 / 0 / 0 | 8 / 14 / 16 | 7 / 12 / 14 | 11.010 | 5.83 / 13.12 / 8.82 |
| B2 | 600 / 20.0000 | 12,000 / 0 / 0 | 8 / 11 / 13 | 6 / 10 / 11 | 11.010 | 5.99 / 9.63 / 7.74 |
| A2 | 600 / 19.9993 | 12,000 / 0 / 0 | 8 / 12 / 14 | 7 / 10 / 12 | 11.010 | 6.03 / 13.19 / 8.49 |
| B3 | 600 / 19.9993 | 12,000 / 0 / 0 | 8 / 11 / 13 | 7 / 9 / 11 | 11.010 | 5.68 / 11.02 / 7.34 |
| A3 | 600 / 19.9993 | 12,000 / 0 / 0 | 8 / 12 / 14 | 7 / 10 / 12 | 11.010 | 6.01 / 11.64 / 7.95 |

Load medians: accepted rate 19.9993 → 19.9993/s (0.0%); send HTTP median/p95/p99 7/10/11 → 7/10/12 ms (p95 0.0%); delivery 8/11/13 → 8/12/14 ms (p95 +9.1%). Every run accepted 600/600 sends, delivered 12,000/12,000, passed all 1,244 checks, and peaked at 20 sockets / 2 publishes. Harness-reported top-level queries/send stayed 11.010 (transaction control excluded). CPU peaks above sample the whole generator run, including provisioning/boundaries/drain; 100% is one core.

Plan findings and analysis:

- Index names, scan methods and conflict-arbiter indexes are retained on every query. Node shapes are **not** identical. Added Result/One-Time Filter gates change `vis`, `watermark`, `send.member_lock`, `send.channel_public`, `send.existing`, `send.reply_parent`, `send.topic_id`, `send.topic_record`, `history.latest`, `history.before_old`, `timeline.latest`, `timeline.topic`, `replay`, `fanout.member_access_1024`, `unread.visible_list`, `unread.list_counts`, `read.position_lock`, `read.mark_channel`, `read.topic_exists`, `auto.timeline` and `auto.list_counts`. AUTH additionally gains the Account-policy users_account_id subplan (not executed with the Organization policy already true); timeline reorders access/w CTE joins and, for custom single Topic, the position joins. `fanout.access_rows_1024` retains node topology but gains policy filters. The two advisory locks, sequence upsert, Topic join, Message INSERT and Topic-position upsert retain node topology (write policy checks do not appear as separate nodes). Shape/index-name findings were stable across all retained passes.
- Policy expressions inline fukulow_current_org() as `NULLIF(current_setting('fukulow.organization_id', true), '')::uuid`. Single-Organization scans mostly get startup gates; users additionally has the Account-read OR predicate, evaluated per row. Generic/Auto timeline retains Incremental Sort + GroupAggregate over 70,000 Topic Messages, with 70,000 read-position and Topic-position probes each. Added Result gates evaluate context on those repeated probes: generic 145.103 → 184.700 ms (+27.3%), Auto 142.723 → 184.177 (+29.0%); buffer counts stay about 644,700. Custom timeline remains HashAggregate/bulk scans at 36.760 → 41.628 ms (+13.2%). This compounds the existing #326 generic-plan cost.
- Custom `access_rows` still scans 11,000 users and 5,000 grants: per-row context/Account OR filters raise 2.522 → 5.102 ms (+102.3%). `member_access` retains its bounded users index access but filters 1,024 Members and adds Channel gates per candidate: +43.3% Custom / +41.2% Generic. Unread visible list still hashes/scans 5,000 grants; their policy filter accounts for most of its increase (0.636 → 1.512 ms, +137.7%; Generic +119.3%). These and timeline.latest/auto.timeline are every † query; no other median meets both thresholds.
- Index bounds do change in two places. Generic `access_rows` adds Organization to channel_members_by_member's condition, reducing buffers 9,862 → 5,819. Conversely Unread Topic counts in Custom/Generic/Auto lose `seq > COALESCE(tr.read_seq, p.initial_seq)` from messages_topic_seq's Index Cond: it becomes a Filter (about 29 discarded rows per probe), raising that subscan's hits 46 → 96 and total hits 3,814 → 3,864. Index-name retention therefore does not establish identical index use. Custom counts also JIT-compiles 72 vs 69 functions; the measured total rises 9.3% (Generic 5.0%, Auto 5.4%). Other index conditions are unchanged except the added AUTH policy subplan and randomized idempotency keys.
- History's unchanged sequence index/buffers (8) gains a startup policy gate: Custom 0.035 → 0.039 ms, Generic 0.036 → 0.042. This supports incremental SQL overhead, but cannot attribute the full eight-client p95 increase (0.312 → 0.351 ms) to one node: transaction/context round trips and shared VM scheduling also contribute. Replay uses the same indexed page and authorization gates; its median p95 changes +0.6% / −3.4% at 1 / 8 clients.

Verdict: **report to the maintainer before merge**, because eight-client history p95 rises **12.5%**, exceeding #314's 10% criterion. One-client history is +2.3%; Replay stays below the criterion; offered-rate-bound accepted send throughput and send HTTP p95 are unchanged. First load pair alone had HTTP p95 10 → 12 ms (+20%), but the three-run medians are 10 → 10. The flagged hot-query costs and changed Unread index bound remain review points independently of the end-to-end send result.

Candidate mitigations, not implemented: test scalar-subquery/InitPlan context predicates to evaluate settings once, and a policy form that avoids repeated Account/Organization OR evaluation; reduce repeated timeline position probes or select a custom timeline plan (#326), rather than globally forcing custom (Unread custom pays JIT). Explore explicit Organization/candidate bounds for batch scans. For Unread, investigate RLS security ordering and predicate leakproofness before changing the correlated bound/query shape; the existing index already has the seq key. The context functions are already STABLE; that does not make each nested-loop invocation free. Do not mark a function LEAKPROOF without proving its error/data behavior. Any hoisting or policy change must preserve fail-closed semantics and revalidate one-statement context-before-read ordering, reuse and cancellation under both plan modes; no production mitigation was made here.

Limits: one shared desktop/VM and dataset, short warm-plan samples with EXPLAIN overhead, small end-to-end offered load, millisecond generator timing and sampled CPU peaks; no capacity claim. Eight-client p95 ranges overlap substantially, and performance drifts across runs (history B 0.306–0.358, A 0.314–0.471 ms; replay B 0.291–0.383, A 0.306–0.437); the history threshold breach is reported, not claimed to be a fully isolated causal estimate. pgbench measures explicit context transactions, not the server's single-statement adapter. The maintainer decision is recorded below ("Maintainer decision"); the extra pairs below ran on the same shared host, so a steadier isolated rerun is tracked in #357. Harness-only changes expose pgbench's actual transactions/s and optionally preserve its raw report; workload SQL, durations and plans are unchanged on both sides. `node --test load/*.test.ts` passed all 34 tests. All created containers/images and the detached worktree were removed; raw reports remain outside Git.

### Mitigation candidates (#314 step 5)

Follow-up on HEAD 56e0d21 (same machine, Docker allocation, pinned PostgreSQL 18.6 and seed as above). B/A schemas were extracted with `git show` from 6dcadb7/a999a35 into external scratch directories; no production file was changed. Confirmation ran five further interleaved B/A pairs, fresh container/database per side/run, unchanged prepared pgbench SQL, `LATENCY_CTX=1 LATENCY_CLIENTS=8 LATENCY_SECONDS=30`. One A setup failed before timing and was retried after a TCP-readiness check; the failed setup is excluded. Retained all completed timing runs. The original three plus five new runs give the following independently medianed percentiles; for eight values, median is the mean of the central two.

| Script | B median p50/p95/p99 ms | B min–max p50; p95; p99 ms | A median p50/p95/p99 ms | A min–max p50; p95; p99 ms | p95 change |
|---|---|---|---|---|---:|
| history-8 | 0.1735/0.3350/0.4090 | 0.090–0.293; 0.292–0.688; 0.347–1.166 | 0.2095/0.3890/0.4850 | 0.094–0.289; 0.301–0.743; 0.348–1.267 | 16.1% |
| replay-8 | 0.1925/0.3665/0.4510 | 0.084–0.262; 0.269–0.616; 0.324–0.948 | 0.2025/0.3895/0.4835 | 0.098–0.267; 0.283–0.668; 0.346–1.128 | 6.3% |

History-8 still exceeds +10% on the requested pooled medians (**+16.1%**); Replay-8 is +6.3%. This does not establish a repeatable causal +16.1% RLS cost: the new-five medians alone are History 0.520→0.409 ms (−21.3%) and Replay 0.553→0.438 ms (−20.8%); median within-pair changes are +3.1%/+5.2%. All five new p95 pairs (ms), in order: History 0.292→0.301, 0.298→0.409, 0.520→0.743, 0.688→0.670, 0.626→0.369; Replay 0.269→0.283, 0.299→0.438, 0.553→0.668, 0.616→0.615, 0.584→0.342. Large shared-host drift, overlapping ranges and the last-pair setup retry limit attribution. Spot checks found no competing suite/build; the six pre-existing PostgreSQL containers stayed near idle; no thermal warning was recorded.

Forms: **a** hoists every Organization policy predicate, both USING and WITH CHECK, and Account predicates (including the Organizations EXISTS) into scalar-subquery InitPlans. **b** adds `(SELECT fukulow_current_account()) IS NOT NULL AND ...` to both Account-read policies. **c** instead puts both Account-read expressions inside `CASE WHEN (SELECT fukulow_current_account()) IS NULL THEN false ELSE ... END`. These are policy-only changes, applied as owner after seeding; context functions, queries, indexes, grants and data are unchanged.

Plans below are Execution Time ms, Custom/Generic; the last two rows are Auto. Each side/form uses six fresh-session `plans.sql` passes per mode with `org_context=1`, medians of passes 2–6; B/A were remeasured in confirmation run 4, not reused from the earlier three-run table. Candidate plans use run 1; latency uses three fresh databases per form, a/b interleaved, then c.

| Query | B C/G | A C/G | a C/G | b C/G | c C/G |
|---|---:|---:|---:|---:|---:|
| `auth` | 0.029/0.026 | 0.041/0.042 | 0.057/0.053 | 0.061/0.061 | 0.071/0.079 |
| `vis` | 0.021/0.022 | 0.021/0.021 | 0.020/0.021 | 0.020/0.020 | 0.022/0.024 |
| `watermark.shared_lock` | 0.011/0.012 | 0.011/0.013 | 0.011/0.013 | 0.012/0.013 | 0.013/0.014 |
| `watermark` | 0.007/0.008 | 0.009/0.009 | 0.010/0.010 | 0.011/0.011 | 0.012/0.012 |
| `send.member_lock` | 0.018/0.017 | 0.021/0.023 | 0.022/0.023 | 0.022/0.022 | 0.024/0.026 |
| `send.channel_public` | 0.005/0.005 | 0.007/0.006 | 0.006/0.007 | 0.007/0.007 | 0.008/0.008 |
| `send.existing` | 0.010/0.010 | 0.011/0.011 | 0.010/0.012 | 0.011/0.011 | 0.014/0.017 |
| `send.reply_parent` | 0.036/0.036 | 0.038/0.039 | 0.038/0.040 | 0.037/0.038 | 0.048/0.043 |
| `send.channel_lock` | 0.005/0.008 | 0.005/0.005 | 0.004/0.006 | 0.005/0.005 | 0.005/0.007 |
| `send.next_seq` | 0.043/0.047 | 0.048/0.048 | 0.045/0.057 | 0.044/0.053 | 0.054/0.065 |
| `send.topic_join` | 0.038/0.037 | 0.036/0.036 | 0.037/0.040 | 0.038/0.039 | 0.044/0.041 |
| `send.topic_id` | 0.007/0.008 | 0.006/0.009 | 0.006/0.008 | 0.006/0.009 | 0.008/0.009 |
| `send.insert_message` | 0.173/0.182 | 0.181/0.192 | 0.182/0.194 | 0.176/0.189 | 0.203/0.207 |
| `send.topic_record` | 0.026/0.029 | 0.036/0.035 | 0.031/0.033 | 0.031/0.036 | 0.039/0.041 |
| `history.latest` | 0.031/0.034 | 0.034/0.036 | 0.036/0.040 | 0.037/0.039 | 0.046/0.050 |
| `history.before_old` | 0.033/0.035 | 0.038/0.040 | 0.038/0.045 | 0.042/0.042 | 0.051/0.047 |
| `timeline.latest` | 36.179/144.268 | 41.744/184.199 | 41.070/157.209 | 41.513/158.278 | 50.695/191.599 |
| `timeline.topic` | 0.127/7.070 | 0.164/7.295 | 0.145/7.045 | 0.151/7.376 | 0.186/8.260 |
| `replay` | 0.050/0.061 | 0.054/0.066 | 0.056/0.076 | 0.054/0.070 | 0.069/0.079 |
| `fanout.member_access_1024` | 0.959/1.113 | 1.384/1.531 | 1.059/25.950 | 1.107/27.330 | 1.298/1.394 |
| `fanout.access_rows_1024` | 2.499/2.628 | 4.929/2.625 | 2.526/2.243 | 2.542/2.310 | 3.007/2.789 |
| `unread.visible_list` | 0.620/0.700 | 1.472/1.482 | 0.699/0.707 | 0.691/0.743 | 0.871/0.900 |
| `unread.list_counts` | 20.380/4.012 | 22.087/4.187 | 21.723/4.136 | 22.163/4.155 | 26.335/5.099 |
| `read.position_lock` | 0.012/0.012 | 0.015/0.012 | 0.016/0.013 | 0.016/0.013 | 0.018/0.016 |
| `read.mark_channel` | 0.039/0.035 | 0.042/0.036 | 0.044/0.038 | 0.041/0.038 | 0.050/0.043 |
| `read.topic_exists` | 0.011/0.011 | 0.012/0.013 | 0.012/0.014 | 0.012/0.015 | 0.015/0.015 |
| `read.mark_topic` | 0.029/0.026 | 0.029/0.026 | 0.032/0.028 | 0.032/0.029 | 0.037/0.033 |
| `auto.timeline` | 141.143 | 180.588 | 154.145 | 155.276 | 192.513 |
| `auto.list_counts` | 3.799 | 4.013 | 4.008 | 3.973 | 4.982 |

Latency p95 medians [run min–max], ms; B/A use all eight runs for 8 clients, original three for 1 client; every candidate uses three runs per cell. One-client controls were not rerun in this follow-up. Cells are descriptive comparisons, not isolated improvement estimates. Full p50/p95/p99 and transactions/s medians, ranges and individual runs are in external `summary.json`.

| Script/clients | B | A | a | b | c |
|---|---:|---:|---:|---:|---:|
| history-1 | 0.1740 [0.172–0.179] | 0.1780 [0.174–0.184] | 0.1960 [0.178–0.204] | 0.1980 [0.182–0.201] | 0.1940 [0.189–0.195] |
| history-8 | 0.3350 [0.292–0.688] | 0.3890 [0.301–0.743] | 0.5260 [0.327–0.542] | 0.5140 [0.437–0.552] | 0.5140 [0.509–0.527] |
| replay-1 | 0.1650 [0.163–0.168] | 0.1660 [0.161–0.170] | 0.1840 [0.167–0.184] | 0.1790 [0.165–0.187] | 0.1780 [0.173–0.178] |
| replay-8 | 0.3665 [0.269–0.616] | 0.3895 [0.283–0.668] | 0.4830 [0.347–0.516] | 0.4760 [0.461–0.532] | 0.4800 [0.474–0.517] |

Candidate p95 change vs B / vs A, in the same row order:

| Form | History-1 | History-8 | Replay-1 | Replay-8 |
|---|---:|---:|---:|---:|
| a | +12.6% / +10.1% | +57.0% / +35.2% | +11.5% / +10.8% | +31.8% / +24.0% |
| b | +13.8% / +11.2% | +53.4% / +32.1% | +8.5% / +7.8% | +29.9% / +22.2% |
| c | +11.5% / +9.0% | +53.4% / +32.1% | +7.9% / +7.2% | +31.0% / +23.2% |

Recommendation: **none for production from this investigation**. a/b remove much of Custom access_rows and visible-list overhead, but introduce a large Generic fan-out regression: member_access 25.950/27.330 ms versus B 1.113 and A 1.531. Every retained Generic pass uses a Nested Loop with 523,776 discarded join pairs (users estimate 2, actual 1,024). c changes that to a Hash Join and 1.394 ms, but still estimates only 4 users; this is a fragile join-choice tipping point, not a demonstrated cardinality fix. Its Custom access_rows/visible-list costs are 3.007/0.871 versus A 4.929/1.472 ms, while Generic timeline is 191.599 versus B 144.268/A 184.199 and Custom counts 26.335 versus B 20.380/A 22.087. All queries in this later c batch are generally slower, so do not attribute the entire raw difference to CASE. The latency table does not demonstrate that any form clears History-8's +10% criterion under steady matched conditions. c is the best partial follow-up for fan-out, not a merge recommendation.

Unread Topic counts: **none restores the sequence bound to Index Cond**. All five retained passes in Custom/Generic/Auto keep `seq > COALESCE(tr.read_seq, p.initial_seq)` as a Filter for A/a/b/c; B has it in Index Cond. No LEAKPROOF claim or query/index change was attempted. Scalar subqueries do execute settings through InitPlans, but their unknown parameter selectivity changes planning, and per-loop gates/InitPlan reads still have costs.

Exact tested c SQL follows (investigation artifact, not a proposed production migration). a uses the same ten Organization policy replacements with plain Account equality/EXISTS; b adds the non-NULL AND guard; full literal scripts for all three remain in the external artifact directory.

```sql
BEGIN;
DROP POLICY org_isolation ON organizations;
CREATE POLICY org_isolation ON organizations FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON users;
CREATE POLICY org_isolation ON users FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON channels;
CREATE POLICY org_isolation ON channels FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON channel_members;
CREATE POLICY org_isolation ON channel_members FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON channel_message_sequences;
CREATE POLICY org_isolation ON channel_message_sequences FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON messages;
CREATE POLICY org_isolation ON messages FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON topics;
CREATE POLICY org_isolation ON topics FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON channel_read_positions;
CREATE POLICY org_isolation ON channel_read_positions FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON topic_read_positions;
CREATE POLICY org_isolation ON topic_read_positions FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY org_isolation ON invites;
CREATE POLICY org_isolation ON invites FOR ALL USING (organization_id = (SELECT fukulow_current_org())) WITH CHECK (organization_id = (SELECT fukulow_current_org()));
DROP POLICY account_read ON users;
DROP POLICY account_read ON organizations;
CREATE POLICY account_read ON users FOR SELECT USING (CASE WHEN (SELECT fukulow_current_account()) IS NULL THEN false ELSE account_id = (SELECT fukulow_current_account()) END);
CREATE POLICY account_read ON organizations FOR SELECT USING (CASE WHEN (SELECT fukulow_current_account()) IS NULL THEN false ELSE EXISTS (SELECT 1 FROM users u WHERE u.organization_id = organizations.organization_id AND u.account_id = (SELECT fukulow_current_account())) END);
COMMIT;
```

Semantics: every form passed the psql substitute for the requested Rust suites: 60 table×context×plan-mode cells (ten target tables, unset/Organization-only/Account-only, Custom/Generic), with expected SELECT visibility, INSERT-other denied (42501), UPDATE/DELETE-other affecting zero rows, context-free/Account-only writes denied, and Organization moves rejected (42501; users identity trigger P0001). Same-Organization other-Account Members stay hidden in Account context. Both-context SELECT union and Account-only write denial also passed. Prepared copies of the production materialized-CTE/correlated-LATERAL wrapper passed 80 alternating-Organization reads plus 80 unset follow-ups per plan mode/form on the same backend, with identical Member/Channel IDs in both Organizations. The semantic clone alone temporarily disabled Member triggers for fixture truncation and re-enabled them before seeding/checks; timing data was never changed. This is not execution of `server/src/database/tests/rls.rs` or `server/src/messages/tests/rls_statements.rs`: their SQLx fixtures recreate production policies. Full production-path assertions, cancellation/abort behavior, private-Channel authorization and Account-context performance remain unverified for these forms.

Reproduction/raw evidence (outside Git): `/private/tmp/fukulow-314-step5/mitigation/` contains `run.ts`, `case-run.ts`, `candidate-{a,b,c}.sql`, `semantics.ts`, `analyze.ts`, `summary.json`, conditions, complete plan outputs and pgbench reports. Run `node run.ts` for confirmation/a/b, then `node case-run.ts` for c; completion markers skip retained runs, so use a new external root for an independent repeat. The scripts extract schemas, migrate, apply role/grant SQL, run the unchanged seed, apply candidate SQL, collect plans and invoke `load/hot-latency.ts` with 30 seconds and 1/8 clients for candidates; passwords are ephemeral environment values. Failed fixture/setup attempts remain separately named and are excluded from summaries. No end-to-end send-load rerun, production mitigation, new dependency or LEAKPROOF/IMMUTABLE annotation. All created containers/volumes were removed; no worktree or app image was created. Shared desktop/VM, one seed, short EXPLAIN samples, one plan set per form and sequential form groups limit generalization; the original single-statement adapter is not the explicit-transaction latency harness.

### Maintainer decision: exception to the 10% criterion (#314 step 5, 2026-11-13)

The maintainer accepted the current RLS policies with this regression as a **one-time, recorded exception** to #314's 10% criterion:
- Accepted: History p95 at 8 clients 0.335 → 0.389 ms (+16.1%, about +0.05 ms per page; medians of 8 interleaved runs per side). Replay +6.3%; send throughput and send p95 0.0%.
- The causal regression rate is not established: ranges are wide (before 0.292–0.688, after 0.301–0.743 ms) and the 5 extra pairs alone favoured RLS.
- This does **not** relax the performance criterion for later changes. Small, shared-host, synthetic measurements here are not a production performance guarantee.
- Current policies stay; candidates a/b/c are not adopted; no optimisation may weaken the security guarantees.
- Follow-ups: fan-out `access_rows`/`member_access` (#354), Unread list/counts (#355), Unread Topic-count `seq` index bound (#356), History re-measurement on a stable host with realistic API-path load and query-level improvements (#357). The timeline Generic-plan cost, increased by RLS, stays tracked in #326.

## Sign-in admission under a credential flood (#196 C, 2026-11-13 JST)

Reproduce from the repository root, one run at a time, nothing else running (add `LOAD_MALLOC_MMAP_THRESHOLD=131072` for the allocator check):

```bash
LOAD_PORT=18096 SIGNIN_CONCURRENCY=64 SIGNIN_RATE=500 SIGNIN_SECONDS=60 SIGNIN_READ_RATE=2 SIGNIN_ACCOUNTS=1000 SIGNIN_IP_POOL=10000 SIGNIN_CORRECT_EVERY=10 SIGNIN_TIMEOUT_SECONDS=45 SERVER_REF=<commit> make load-signin
```

Conditions: Apple M5, 10 CPUs, 32 GiB, macOS 27 / Darwin 27.0.0; Docker 29.9.3 (10 CPUs, 7.7 GiB); Node v26.13.0; app and PostgreSQL from `load/compose.yml`, release image built per commit. 500 sign-ins/s for 60 s from at most 64 client requests in flight, over 10,000 client IPs: half wrong passwords for known Accounts, 40% unknown emails, every tenth a correct password; plus 2 Organization B reads/s. Credentials are random per run and never logged. Base = f11ba03 (merge base), pre-fix = 47280c5/1a563cf (admission after the Account lookup), fixed = 9677ca6 (admission before the lookup). Runs alternated base/branch.

| Run | Sign-ins sent | Correct succeeded | 503 | Success p95 (ms) | App RSS peak (MiB) | DB connections in use, peak | App CPU mean |
| --- | --- | --- | --- | --- | --- | --- | --- |
| base, 3 runs | 24,325–26,264 | 100% | 0 | 240–286 | 735–869 | 5–6 | 346–382% |
| pre-fix, 3 runs | 29,996–30,000 | 81–87% | 3,900–5,553 | 132–170 | 870–1,440 | 7–20 | 358–379% |
| fixed | 30,000 | 85.2% | 4,297 | 153 | 660 | 5 | 373% |
| fixed + mmap threshold | 29,991 | 83.7% | 4,353 | 143 | 90 | 5 | 356% |

Organization B reads succeeded 120/120 in every run, p95 ≤ 6.4 ms. Rejected sign-ins (429/503) answered in about 1 ms at p50. Base sent fewer sign-ins because its slower responses hit the 64 in-flight cap, so base queueing is under-reported. Base returned some 429 for unknown emails (key cap); the branch evicts idle email buckets instead.

Results:
- The branch sheds overload uniformly with 503: 13–19% of correct sign-ins are rejected under this flood, in exchange for success p95 about half of base and no unbounded queue.
- Admission before the lookup removes the DB lookup from a 503; the pre-fix runs reached 15–20 pool connections twice, the fixed run stayed at 5 (single run; one pre-fix run also stayed at 7).
- RSS: base also reached 735–869 MiB, so the growth is not new in this PR. Idle RSS 12 s after drain was 376–472 MiB without the threshold and 14 MiB with it; peak dropped from 660 to 90 MiB at equal throughput and CPU. Freed 19 MiB Argon2 blocks retained by glibc malloc explain it, not live request state.

Limits: one host, loopback, short 60 s runs, one to three runs per variant; DB connection peaks varied between runs. The client caps in-flight requests at 64, so it does not model an attacker with unbounded concurrency. The allocator setting was tested only as a run-time environment variable, not as an image default.

## WebSocket socket caps, frame budget and read buffer (#196 A, 2026-11-13 JST)

Reproduce in `server/` against a local PostgreSQL (`DATABASE_URL` set), `ulimit -n 100000`, nothing else heavy running:

```bash
MEASURE_READ_BUFFER=8192 cargo test --release --lib realtime::tests::limits::measure_idle_socket_rss_by_read_buffer -- --ignored --exact --nocapture
MEASURE_SECONDS=30 MEASURE_FLOODERS=8 cargo test --release --lib realtime::tests::limits::measure_reconnect_flood_subscribe_load -- --ignored --exact --nocapture
```

Add `MEASURE_UNLIMITED=1` to the flood run for the no-limit variant. RSS and CPU time come from `ps -o rss=,time=` on the test process, sampled 5 s and 25 s after the ready line it prints.

Conditions: Apple M5, 10 CPUs, 32 GiB, macOS 27 / Darwin 27.0.0; release test binary at this PR's head; PostgreSQL in Docker; server and loopback clients in one process. Another build/test job ran on the host during some runs.

**Idle sockets.** 10,000 subscribed idle sockets, two rounds per variant:

| Server read buffer | RSS (MiB), rounds 1 / 2 | CPU time over 20 s idle (s) |
| --- | --- | --- |
| 128 KiB (tungstenite default) | 2,693 / 2,693 | 0.64 / 0.69 |
| 16 KiB | 1,595 / 1,595 | 0.60 / 0.62 |
| 8 KiB (chosen) | 1,516 / 1,516 | 0.53 / 0.62 |
| 4 KiB | 1,477 / 1,476 | 0.55 / 0.59 |

The process also holds the 10,000 client sockets, so only differences are meaningful: 128 KiB -> 8 KiB saves about 1.15 GiB (1,177 MiB) (~120 KiB per socket); 8 KiB -> 4 KiB saves about 40 MiB.

**Reconnect flood.** One Account, 8 sockets looping subscribe/unsubscribe as fast as possible and reconnecting at once on any close or refusal, for 30 s. Meanwhile a Member of another Organization re-subscribes every 500 ms (1 s deadline). App pool in use sampled every 5 ms. Three runs per variant:

| Variant | Subscribes/s | Upgrades accepted | Upgrades refused (503) | Pool in use, peak | Other Organization ok / failed | Other p50 / p99 (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| no limits | 299–306 | 8 | 0 | 5 | 58 / 0 | 24–25 / 31–40 |
| budget, upgrade admitted when empty (first version) | 15.6–15.7 | 19,059–19,848 | 0 | 5 | 56 / 0 | 35–37 / 51–56 |
| budget + refusal at upgrade when empty (chosen) | 12.1–13.8 | 247–457 | 74,611–91,552 | 5 | 23–28 / 0 | 26–37 / 35–43 |

Results:
- The budget cuts subscribe work (authorization query, two watermark transactions, replay) from ~300/s to ~13/s for a flooding Account.
- Admitting an exhausted Account turned the flood into ~660 upgrades/s, each with a session check, and the other Organization's p50 rose. Refusing at upgrade removed those connections.
- No other-Organization probe failed in any run. Its lower count with refusals is client-side: the flood and the probe share one test runtime.

Limits: one host, loopback, short runs, server and clients in one process, so absolute RSS and the probe's timing include client cost. Each refused upgrade still runs one authentication query (~3,000/s here); handshake admission and accept pacing are #212. The per-Account (32) and global (12,000) caps were not load-tested beyond the cap tests; their values come from the 10,000-socket target and the RSS above. Not a fairness guarantee between Accounts.

## Sustained write throughput (#309, 2026-11-13 JST)

Reproduce from the repository root, one mode at a time, nothing else running:

```bash
THROUGHPUT_SCENARIO=many THROUGHPUT_RATES=50,100,250,500,1000,2000,4000 THROUGHPUT_STEP_SECONDS=60 THROUGHPUT_VUS=20 THROUGHPUT_MAX_VUS=100 REQUEST_TIMEOUT_SECONDS=3 make load-throughput
THROUGHPUT_SCENARIO=hot THROUGHPUT_RATES=50,100,250,500,1000,2000,4000 THROUGHPUT_STEP_SECONDS=60 THROUGHPUT_VUS=20 THROUGHPUT_MAX_VUS=100 REQUEST_TIMEOUT_SECONDS=3 make load-throughput
```

Conditions: server and harness 6f95221 (clean). Apple M5, 10 CPUs, 32 GiB; Docker Desktop 29.9.3 VM with 10 CPUs and 7.748 GiB; k6 1.8.2 on the same host; HTTP without TLS or proxy; fresh database per mode. k6 constant-arrival-rate steps of 60 s each, 4 Members, no subscribers. `many` routes over 200 public Channels and `hot` sends to 1. Sends per second accepted inside each step's window:

| Offered/s | many: accepted/s | many: p50/p95/p99 ms | hot: accepted/s | hot: p50/p95/p99 ms |
| ---: | ---: | --- | ---: | --- |
| 50 | 50 | 3 / 5 / 6 | 50 | 3 / 4 / 6 |
| 100 | 100 | 2 / 4 / 5 | 100 | 2 / 4 / 5 |
| 250 | 250 | 1 / 3 / 5 | 250 | 1 / 2 / 3 |
| 500 | 500 | 1 / 2 / 3 | 500 | 1 / 2 / 3 |
| 1,000 | 998* | 1 / 2 / 6 | 998* | 1 / 4 / 42 |
| 2,000 | 1,996* | 1 / 4 / 8 | 1,788* | 54 / 64 / 75 |
| 4,000 | 3,968* | 5 / 21 / 36 | 1,749* | 55 / 68 / 85 |

\* k6 dropped iterations: `many` 145 / 225 / 1,881, `hot` 115 / 12,654 / 134,985. k6 drops an iteration when all 100 VUs are busy, so these steps did not run at their offered rate; dropped iterations alone cannot tell generator capacity from server response time. There were zero 429, 503, other errors and incomplete requests in any step. Both modes ran 8 top-level queries and 12 statements (including nested FK checks) per send. Peak sampled CPU, where 100% is one core: `many` app 165%, DB 254%, generator 137%; `hot` app 61%, DB 66%, generator 40%. Peak app RSS was 141 / 122 MiB.

Result: across many Channels, one node sustained about 4,000 accepted sends/s with p95 21 ms. At 4,000/s the generator used 137% CPU on the shared host and server p95 stayed low, so the generator likely set that ceiling, but this run cannot prove it. So the `docs/spec.md` "thousands of writes/s per node" target holds for spread writes on this host. One hot Channel reached about 1,750 accepted sends/s under these conditions (at most 100 VUs): p50 jumps to about 55 ms while app and DB CPU stay low. The leading hypothesis is the one-send-at-a-time-per-Channel serialization (about 0.57 ms per send), a per-Channel limit rather than a node limit; this run does not isolate it.

Limits: one run per mode on a shared single host, with the generator competing for the same CPUs. At most 100 VUs means at most 100 requests in flight, so open bursts larger than that (the #57 2,048-send burst that returned 87% 503) are not exercised here. 17-byte bodies, one Organization, no WebSocket fan-out load and no TLS. The server ceiling for `many` is unmeasured. Raw artifacts stay outside Git (`LOAD_RESULT_DIR`).

- Image default MALLOC_MMAP_THRESHOLD_=131072 (#340, 2026-11-13): moved to #340 (closed; the decision states the RSS and throughput result).

## Direct messages preliminary single-host measurement (#151, 2026-11-14 JST, not acceptance)

**Not an acceptance result. Formal acceptance measurement is NOT DONE.** The maintainer authorized a preliminary Mac measurement on 2026-11-14; the adopted budgets in `spec/dms.md` remain unchanged. This run found and corrected query-plan, statement-count and JIT costs, but the combined workload still overloads this environment. Good isolated latencies do not establish the acceptance gate.

- DM preliminary conditions, fixes, results and storage tables (#151, 2026-11-14): moved to #151 (not acceptance; absolute budgets move to #431; summary kept below).

Summary of the moved Mac records (one Organization, 10,000 Members, 14,998 DMs, app, PostgreSQL 18.6 and generators sharing one Docker VM; no Caddy/TLS):

- Isolated REST probes met the adopted p95/p99 budgets after the query-plan fixes (first/deep page, refresh and resolve about 2.2-2.3 ms p95, delta 1.21 ms; actual lapsed-grant renewal 3.46 ms p95). Quiet recovery drained 500/500 pending discoveries in 270.057 s (budget 332 s) over ten O5 runs.
- Combined load did not pass. At 2,000 offered sends/s the final 10,000-connection run accepted at most 56.79% of offered sends (counted including drain, so an upper bound on accepted-in-window), with all 10,000 sockets unexpectedly closed, ACK p95/p99 814/1,045 ms and pool acquisition p95 168 ms; 5,000 and 2,000 attempts also failed. A first-page probe right after bulk-loading 500,000 Messages missed the budget (p95 248.64 ms) when every Message was unread.
- Bottleneck investigation: the shared VM was about 94% busy with CPU-pressure stalls at 2,000 connections and no memory or I/O saturation. Directory sort and delta lookahead cost were implementation problems and are fixed; heavy notice, Unread and replay work still needs isolated Linux attribution.
- Storage: logical coalescing held at D live rows, but no physical file plateau between 1M and 10M recipient changes; WAL was about 708-788 bytes per recipient change before Message and index WAL.
- Not measured: separate capped Linux hosts, the ten-Organization 500,000 DM / 50M Message fixture, three full runs, one-second resource and lock-wait distributions. Acceptance is NOT DONE and moves to #431.

### Reproduction and dedicated-hardware procedure

Preliminary runner (from repository root; output must be outside the checkout):

```bash
export PATH=/private/tmp/node-v26.13.0-darwin-arm64/bin:$PATH
npm --prefix load ci
npm --prefix load run check
node --test load/*.test.ts
docker build -t fukulow-151m:final .
DM_INSTRUMENT_OUT=/private/tmp/dm-instrument DM_INSTRUMENT_IMAGE=fukulow-151m:instrumented-final node load/dms-instrument.ts
LOAD_APP_IMAGE=fukulow-151m:instrumented-final LOAD_RESULT_DIR=/private/tmp/dm-run DM_SOCKETS=10000 DM_CONNECT_INTERVAL_MS=2000 DM_SEND_START=90 DM_SECONDS=95 DM_PROBE_SAMPLES=1000 DM_HISTORY=1 DM_STORAGE=1 DM_STORAGE_EVENTS=10000000 node load/dms-record.ts
node load/dms-summary.ts /private/tmp/dm-run
```

Use new output directories each time. `DM_SKIP_LOAD=1` selects SQL/REST probes; `DM_RATE=0` selects socket/O5 without fixed arrivals; `DM_RECOVERY=1` adds the 30-second-start-spacing lost-notice window. `DM_HISTORY_SETTLED_ONLY=1` on `dms-history.ts` reuses an already seeded history fixture after explicit VACUUM and records a separate settled window; it must not be mixed into post-bulk percentiles. DB/app container ids, seed path, output and `BASE_URL` are passed by `dms-record.ts`. `private-state.json` is mode 0600 and contains ephemeral credentials plus exact Compose arguments for emergency cleanup. The runner uses an isolated `load/compose.yml` project, named generators and `down -v`; signal handling removes only its own containers. It now returns failure for nonzero generator exits, while retaining all failed attempts. Do not attach raw directories: they contain credentials, server logs and source snapshots. Retain summaries, metadata/source hashes, source copies, statements, EXPLAIN plans and resource samples externally, not in Git.

Formal execution requires all of the following; **the preliminary command above is not a formal runner**:

The SSH operator entry point is now `node load/dms-formal-run.ts /absolute/private/formal.env` (owned mode-0600 env and new external output directory). Use a separate env with `DM_FORMAL_MODE=smoke` for plumbing checks; all smoke artifacts are NON-ACCEPTANCE. The runner retains all attempts, the common minute-10–40 core and a separate four-minute sample extension at unchanged rates; deferred scenarios and missing evidence remain NOT EVALUATED.

1. Provision three separate isolated Linux hosts, record CPU/RAM/SSD/filesystem/kernel and synchronize clocks: app capped at 8 vCPU / 4 GiB, PostgreSQL at 8 vCPU / 32 GiB with ≥500 GiB local SSD, generator ≥8 vCPU / 16 GiB. Measure ≤1 ms app↔DB/generator RTT. Load the exact production release image and pinned PostgreSQL/k6 images onto the hosts; retain digests and source SHA/patch. Run production Caddy HTTPS in front of the app. Use pool 32 / PG max 64, reserve ≥8 operational connections, RLS/restricted app role, production socket and 1/s/burst-10 send limits. Record proxy, allocator, kernel FD/source-port and Docker caps. On the DB host, use the existing Compose `db`/`migrate` services with a private writable disposable data volume; on the app host run only the app/proxy with `DATABASE_URL` pointing to that DB. Typical lifecycle: `docker compose --env-file <external-env> -p dm-formal -f load/compose.yml up -d --no-build db migrate`; app container flags `--cpus=8 --memory=4g -e FUKULOW_DB_MAX_CONNECTIONS=32`; DB override `cpus: 8`, `mem_limit: 32g`, `max_connections=64`. Do not reuse the Mac stack or a shared test database.
2. Fresh database per scenario/run; fixture/sign-in outside timing. On the dedicated DB host run `DM_FORMAL_SEED=1 DM_DB_CONTAINER=<db-container> DM_FORMAL_OUT=<external-output>/formal node load/dms-formal-seed.ts`. This guarded builder provisions ten 1,000-Member Organizations, 500,000 distinct regular-graph pairs and 50M 1-KiB alternating-sender Messages, then VACUUM/ANALYZE. Exactly 100 historical DMs/Member, 10% Guests, two Sessions for 10%. Each Organization deliberately has 90,000 current-revision grants and 10,000 prepared old-revision peer grants for actual renewal; watched reciprocal pairs stay current. Current Member revision 1, baseline read_seq 0, zero Mentions; only usable grants enter the current discovery projection. A renewal initializes only the newly usable peer position at seq 100. Record actual per-Member degree/usable-grant/read/Mention/skew histograms before and after timing, not merely these intended totals. `DM_FORMAL_SMOKE=1` is explicitly a **non-acceptance** SQL smoke fixture (one Organization, one Message/DM); it must never be used for formal timing. A disposable SQL/HTTP/k6 smoke run verified the one-Organization/one-Message variant: positive Member/Guest lists, Guest open denial, lapsed-peer send denial, explicit renewal then successful send, and 100 sockets with history replay. The full-size builder was not executed on this Mac. **#151 maintainer decision (2026-11-15):** select `DM_FORMAL_SCENARIO=main` for exactly 100 DMs/Member without supplemental empty pairs. Separately select `held200`: the same 500,000 historical pairs/50M Messages plus 1M empty pairs, totaling 1.5M pairs/300 DMs per Member; 2.9M current and 100,000 old-revision grants across ten Organizations supply ≥200 current authorized rows for the held cohort. These totals exclude the separately recorded browsing Organization and preflight mutations.
3. Transfer the ten mode-0600 seed files privately to the generator host. Start ten independent k6 processes/containers, one seed/Organization each, through HTTPS, one Member/Session per socket. The following per-Organization parameters give 1,000 sockets, 200 distinct senders at 200/s and two opens/s. Across ten generators that is 10,000 sockets, ≥2,000 senders, ≥1,000 pairs, 2,000 sends/s and 20 opens/s. Ramp sockets for five minutes; writes start at minute 5, warm for five minutes, measure minutes 10–40, then drain. Increase VUs/generator capacity until there are **zero** dropped iterations; never reduce offered rate in analysis.

```bash
# Repeat for i=0..9, with disjoint output directories; keep all exit codes.
docker run --rm --name dm-formal-org-$i --ulimit nofile=65536:65536 \
  --sysctl 'net.ipv4.ip_local_port_range=1024 65535' \
  -v "$CHECKOUT:/work:ro" -v "$OUT/formal/org-$i.json:/seed.json:ro" \
  -v "$OUT/shard-$i:/output" -e BASE_URL=https://chat.example.test \
  -e DM_SOCKETS=1000 -e DM_OFFSET=0 -e DM_SHARD=0 -e DM_SENDERS=200 \
  -e DM_RATE=200 -e DM_OPEN_RATE=2 -e DM_BROWSE_RATE=0 -e DM_LEDGER=1 \
  -e DM_CONNECT_INTERVAL_MS=30000 -e DM_SEND_START=300 -e DM_SECONDS=2105 \
  grafana/k6:1.8.2 run --out json=/output/metrics.json /work/load/dms.ts
```

4. Provision the allowed 10,000-Member / 9,999-focal-DM scale fixture for deep browsing, using `dms-seed.ts` and `dms-probe.ts` to save a Session-bound cursor after 5,000 rows (the main 100-DM/Member fixture cannot supply that cursor). Explicitly record this extra Organization/fixture rather than mislabeling a shallow page. Add an independent browser-only generator on that seed: `DM_BROWSER_ONLY=1 DM_BROWSE_RATE=100 DM_SECONDS=2105`, timed alongside main writes, half first/half deep. Place it on the same dedicated generator host with sufficient headroom or another recorded generator host. Preflight all seed/renewal pools for the full window, verify 1-KiB bodies and per-Member offered intervals, and assert Guest permission-positive/denial paths. The normal preliminary seed has no prepared renewal pool; it cannot replace the formal seed for the timed renewal quarter.
5. Run **three consecutive** 5+5+30-minute attempts per main scenario, no discarded attempts. Use raw timestamps to select the exact common minute-10–40 interval for each Organization and operation; `DM_SHARDS=10 DM_WINDOW_FROM=<epoch-ms> DM_WINDOW_TO=<epoch-ms> node load/dms-summary.ts <output>` supports a common window. Retain per-Organization/per-run results too. Extend if any main latency class has <10,000 samples: the prescribed 5 create + 5 renewal opens/s yield only 9,000 each in 30 minutes. Observe completed five-attempt DM rounds separately from partial/backoff work and do not count a short three-attempt round as evidence for that class. Provision 0/50/200 held-row and all five eligible-lane mixes explicitly; the preliminary small-degree sockets do not provide this for every Member. **#151 maintainer decision (2026-11-15):** run three consecutive fresh-database attempts for each of `main` and `held200`, each with O5 and the full 10,000 connections/2,000 sends/s mixed load and identical ramp/warm/measured timing; isolated held-200 work cannot pass. Main records only available held cohorts (runner: 0/50), without 200-held evidence. The ≥10,000/class/attempt minimum is summed over ten Organizations; retain the unchanged-rate extension and request additional measurement if it is insufficient. Also record and judge per-Organization counts and p95/p99. No per-Organization minimum was specified: conservatively require ≥10,000/class/Organization pending maintainer confirmation; fewer samples are NOT EVALUATED, requiring additional measurement. The four-minute extension alone cannot meet this conservative create/renew minimum.
6. Separately repeat 1,000 Members × ten sockets and all 10,000 Members in one Organization. Run scale probes at 100/1,000/10,000 Members, focal degrees 10/100/N−1, histories 0/100/10,000, fully-read/100-tail/all-unread, retained rows 0/50/200 and Mention density 0 before #152 (then 0/10/100%). Keep ≥1,000 samples/extreme/cold shape, with cold DB/filesystem caches on the dedicated host in separate runs. Run the hot-DM 100/s serialization scenario with a recorded test-only limiter override and enough Sessions for its two Members; this does not validate production per-person rate. Repeat notice loss, delayed COMMIT, renewal, bootstrap, continuous-write and quiet 500/501/9,999-debt windows through the same five-attempt protocol, with actual starts ≤33 s and final responses ≤2 s. The supplied quiet recovery probe is a basis, not coverage of all these cases.
7. Collect client full-response and peer-receipt p95/p99, samples/bytes/errors/dropped arrivals, offered/accepted-in-window/drained sends and Message ids/seqs. Save each generator’s stdout (DM_LEDGER=1 emits DM_SEND id/seq/outcome records without credentials or bodies), compare its client ids to durable rows, and reconstruct same-id/same-body drain retries from the recorded start timestamp/padding; assert no missing/duplicate durable Messages and exact counts. Collect server-only RSS, no-socket versus settled idle RSS/connection, first/last steady five-minute RSS, one-second app/DB CPU, pool acquisition/occupancy/timeouts, journal lock-wait distributions, WAL/IO/fsync/checkpoints/deadlocks. Repeat extracted production EXPLAIN custom/generic/auto plans for page/refresh/delta and aggregates; count top-level SQL separately from BEGIN/COMMIT/context and nested triggers/FKs. Exercise fully read ranges, 500k-entry count extremes and lookahead identity bounds. At 0/1M/10M recipient changes over fixed/growing D, record endpoint-sampled and continuously sampled peak/settled relation/index sizes, dead tuples, autovacuum/revision-reclamation lag, counter/upsert counts and WAL per event. Include backup/restore/reindex/vacuum time/bytes/CPU/IO, WAL replay and restored counter/row/permission consistency with Sessions ended, against an identical pre-DM fixture. None is inferred from logical O(D).
8. Pass only if **every run** meets every adopted `spec/dms.md` budget: opens 150/300 ms; page/id/delta and ACK 100/250 ms; peer receipt 200/500 ms; completed five-attempt O5 work 1/2 s; 500 quiet pending ≤10 successful runs/332 s; operation SQL limits 16/8/16 and all bounded-plan/range rules; pool acquisition 10/50 ms, active p95 ≤24/peak ≤32, no timeout; app/DB average ≤6 cores and one-second p99 ≤8; app RSS ≤2 GiB, idle increment ≤128 KiB/connection and idle CPU ≤1 core, ≤5% steady RSS growth, bounded client state. Require ≥99% of 2,000 offered sends/s committed inside timing and every remaining offered request successful in drain, **zero** unexpected HTTP/429/503/timeout/close/gap/duplicate or generator failure. Same-hardware pre-DM ordinary endpoint p95/p99/CPU regression must be ≤10%. Any miss, including a plan/resource/generator failure, fails acceptance and returns to the maintainer; keep all thresholds unchanged. Remove disposable containers/networks/volumes after retaining external summaries and private raw evidence. **#151 maintainer decision (2026-11-15):** both `main` and `held200` must pass all three attempts; any Organization latency FAIL fails that budget even with an aggregate PASS. Any Organization needing additional measurement is NOT EVALUATED, never PASS. Every summary names its scenario; other required scenarios remain separately judged.

**#151 procedure item 7 addition (2026-11-15).** The runner retains app stderr across Docker rotation up to 64 MiB per attempt. Require complete capture and exact production `pool_stats` fields with `application_after_connect` and `uncovered_paths=startup_connect,migration_commands`. Reject `measure_hold` and `measure_pool`. The runner derives the layout from the tree of the pinned build SHA (`DM_FORMAL_SHA`): `split` if it contains `server/src/database/pool/split.rs`, otherwise `single`. It records the layout per attempt in `pool-layout.json`. An unavailable layout, missing manifest, stream mismatch or invalid evidence is NOT EVALUATED. For single pools, subtract cumulative counters from the last row at or before core start to the first row at or after core end. For split pools (#1576), require v3 `general`, `send_preflight` and `send_admitted`. Group samples by app timestamp, starting a new group after a gap greater than the 100 ms clock-agreement tolerance. Use the last group whose first sample is at or before core start and the first group whose last sample is at or after core end. Every group between those endpoints, inclusive, must contain one sample per pool and span at most 100 ms. Sum wait buckets, acquisitions and outcomes across these shared endpoints. For each group overlapping the inclusive core, sum `in_use` and take the nearest-rank p95 and maximum of those sums. For both layouts, require endpoints within 2 s of the core, consecutive sequences, nondecreasing counters, positive acquisitions overall, occupancy deltas matching emitted samples, no wall/elapsed gap greater than 2 s, wall/elapsed agreement within 100 ms and at least 99% of expected one-second samples. On every row from baseline through end, require nondecreasing wait and occupancy buckets with the last bucket at most the histogram count. Histogram percentiles use the first inclusive bucket reaching `ceil(q×count)` with the existing 10,000/50,000 µs wait edges and occupancy edge of 24. The single-pool peak uses raw `in_use` inside the core. Occupancy samples can miss peaks between ticks.

**#151 procedure item 8 addition; Q3/Q4 supersession (2026-11-15):** preserve the historical provisional interpretation above; it is superseded by ≥1,000 samples/class/attempt for each of the ten mixed-load Organizations and ≥10,000 for their aggregate. Record each count and p95/p99; insufficiency or a miss flags additional measurement or cause investigation and blocks acceptance. First/deep (>5,000 rows) browsing instead uses the separate browsing Organization, ≥10,000 samples/class/attempt, inside the same fixed core with full 10,000 connections, 2,000 sends/s, opens and O5. Exclude first/deep from the ten-Organization rows; no deep continuation is inferred from 100 DMs. Missing full-load evidence, rates below target or an out-of-core browsing window is NOT EVALUATED. Three attempts per scenario and formal Linux conditions are unchanged.

**#151 instrumentation-overhead procedure addition (2026-11-15):** pool-overhead is a recorded, deferred NOT EVALUATED scenario and blocks acceptance. The pre-#427 main commit (1aed680^) has no DM implementation and cannot supply an identical mixed-load baseline. Proposed alternative: a reviewed instrumentation-only revert patch on the formal DM SHA, retaining checkout behavior/deadlines/limits, compared with the production release image on the same formal hosts and restored fixture. Use three alternating pairs, each with 5 min ramp/5 min warm/5 min full-load core. Retain SHAs, patch/image digests, raw outcomes and ≥99% one-second resource coverage; report app mean CPU, each request-class p95/p99 and peak RSS baseline/candidate/deltas. Each regression must be ≤10%; missing/incompatible evidence is NOT EVALUATED. No such run has been performed. This shortened check does not replace full formal attempts.

- DM bounded bottleneck investigation on Mac (#151, 2026-11-14): moved to #151 (not acceptance; summary kept above).

## Invite list expiry range and Organization locking (#303, 2026-11-14 JST)

Conditions: this Mac, Apple M5 / 10 CPUs / 32 GiB, macOS 27.0.1; Docker 29.9.3, VM 10 CPUs / 7.748 GiB; pinned repository PostgreSQL 18.6, shared_buffers 128 MiB, work_mem 4 MiB, effective_cache_size 4 GiB, max_connections 100, random_page_cost 4, jit/fsync/synchronous_commit on. Rust 1.99.0 release tests, Node 26.13.0, source 3b36d69 plus the expiry-range patch. Restricted non-owning NOBYPASSRLS app role; owner-only seeding/DDL. Local Docker DB transport, in-process Router for operation requests, no HTTP network/TLS/WebSockets.

Dataset: measured Organization with 10k/100k/1M expired Invites preceding 260 live, five accepted and five revoked; every twentieth row Owner-Role. Another Organization initially holds 10k expired plus the same 270 mixed rows; its creation controls add 1,200 live rows over the run. VACUUM ANALYZE precedes each scale; ten warm-ups then 100 sequential samples per Role/page/variant; nearest-rank percentiles. List transaction timings include context, Organization/actor locks, lookups, fetch and commit/cleanup, excluding HTTP auth/JSON. Owner first-page ms (p50 / p95 / p99):

| Expired | Creation-order index / clock-only predicate | Expiry index / stable bound plus clock check |
|---:|---:|---:|
| 10000 | 2.28 / 2.57 / 3.73 | 1.73 / 2.59 / 3.87 |
| 100000 | 8.21 / 8.56 / 8.73 | 1.68 / 2.15 / 3.46 |
| 1000000 | 100.41 / 135.79 / 147.55 | 1.68 / 2.00 / 2.58 |

At 1M expired, Admin first-page p50/p95/p99 was 102.48/107.32/110.87 -> 1.67/1.89/2.00 ms; Owner expired-anchor continuation 38.07/43.95/47.15 -> 1.86/2.09/2.16 ms. EXPLAIN ANALYZE BUFFERS covers Owner/Admin first pages, live/expired cursor pages and both anchor lookups, including forced generic plans: before discards up to 1M expired rows, fixed uses an expiry index range and sorts live candidates. Opaque and id/time anchors remain indexed independently of lifecycle.

Four concurrent Owner-list bursts per operation, 100 successful Router requests each, timer starting after the first list acquires its Organization/actor locks: at 1M expired, Invite-create idle 2.34/3.00/4.00 ms versus burst 212.92/429.17/448.61; fixed idle 2.20/2.51/3.12 versus burst 2.68/4.78/5.43. Accept/revoke/Role-change burst p99 fell from 472.25/427.51/407.15 to 6.17/4.51/6.93 ms. These share Organization NO KEY UPDATE; lists retain actor SHARE too. Sign-in has no direct Organization-row conflict, but burst p50 rose 13.22 -> 24.81 ms before (fixed 12.29 -> 12.05); resource contention can affect compatible operations. Public sends and other-Organization create controls were also measured, preserving production admission limits (one send per fresh Member).

Tradeoff control, two other Organizations each with 1k expired + 270 mixed rows: 100k all-live Invites, first-page transaction p50/p95/p99 1.56/1.69/4.15 -> 39.77/41.19/41.58 ms. Dropping the creation-order index makes work depend on the live set; page size does not bound scan work. This supports fixing expired-history lock amplification here while documenting the live-sort cost; #223 remains storage cleanup and must preserve existing cursor anchors.

Reproduce both probes and optional #385-first migration test with INVITE_DM_MIGRATIONS=/path/to/codex-151/server/migrations node load/invite-scan.ts, using pinned Node; requires Docker, sqlx CLI and Rust. The script owns/removes its randomly named/ported DB container and anonymous volumes. INVITE_SAMPLES defaults to 100; INVITE_COUNTS to 10000,100000,1000000. Exact production after SQL, original before SQL, trimmed/full plans and distributions come from ignored Rust probes. Main raw artifacts: /var/folders/_0/jyg6ltzd6rd3k10yg_bp97x00000gn/T/fukulow-invite-scan-KnHEHt; live control: /private/tmp/invite-303-live.log. Limits: one warm/OS-cached shared-host run, ordered variants, 100-sample approximate tails, up to four lists per burst rather than sustained saturation; separate list/Router pools; no own concurrent builds during timing, other host activity uncontrolled. No VPS, disk-cold, production-capacity or fixed latency guarantee.

## Search engine comparison (#153, 2026-11-15 JST, preliminary, Mac)

This is a **relative preliminary comparison on a Mac**. Production Linux performance is unverified; the formal **p95 <= 500 ms** judgement is on Linux later. No formal performance pass is declared. The target remains 1,000,000 Messages and 5 concurrent searches, with a 180-day search range.

Reproduce from the repository root, with Docker running and Node **26.13.0** active: `node load/search-engines/run.ts`. It builds one measurement-only image, creates an isolated container with a random local password and no published ports, runs the comparison, writes artifacts outside Git, and removes its container/volume. `SEARCH_RESULT_DIR` optionally selects a fresh external output directory; its parent must exist, and an existing output directory is rejected before any artifacts are written. The recorded cohort uses `/private/tmp/fukulow-search-153-cohort/`; source is `21e1fa84` plus this harness. Raw pgbench logs/reports, SQL, full plans, seed/query metadata, small dumps, result JSON and source hashes stay there. Earlier incomplete setup/verification attempts are excluded.

Conditions: Mac model identifier **Mac17,2**, Apple M5 / 10 CPUs / 32 GiB, macOS 27.0.1 arm64; Docker 29.9.3, VM 10 CPUs / 7.748 GiB. Node 26.13.0 orchestrates container-local PostgreSQL 18.6 pgbench over Unix sockets. No HTTP, TLS, proxy, API authorization round trips or WebSockets. No other load test, build or test suite runs during timing; desktop activity continues. Guest filesystem caches are retained, so this is not a cold-storage test.

The common image starts from the repository's pinned `postgres:18.6@sha256:e3d24f69…`. PostgreSQL server/client/development headers remain **18.6-1.pgdg13+2**; pg_trgm is bundled; pg_bigm is built from official release tag **v1.2-20250903**, archive SHA-256 `4d4fb48161e3f9e99207851299379c83b3e5d1d3c1a07c35f6a3153d577b3142`; PGroonga **4.1.0-1** and libgroonga0 **16.1.3-1** come from the official Groonga APT repository. These are measurement-only dependencies, needed to compare Japanese/short-substring indexes; they do not approve a production dependency.

Every condition uses shared_buffers 128MB, work_mem 4MB, maintenance_work_mem 64MB, effective_cache_size 4GB, random_page_cost 4, max_connections 100, max_worker_processes 16, container shared memory 1GB; JIT, fsync and synchronous_commit on; WAL level replica. PGroonga's WAL resource manager and primary crash-safer are preloaded for **all** variants, including the no-search-index control, with `pgroonga.enable_wal_resource_manager=on` and `pgroonga.enable_crash_safe=on`. The legacy `pgroonga.enable_wal` is not enabled. This includes PostgreSQL WAL costs for PGroonga rather than comparing its default no-WAL mode against durable GIN writes. Recorded settings/package versions are in metadata.json.

Data: seed **153202611**, original synthetic business-chat phrases mixed with kana/kanji/ASCII and deterministic identifiers, not a copyrighted corpus. Exactly **1,000,000 Messages**, 3 Organizations (approximately 60/25/15%), 40 Channels per Organization (half public/private), a 20% hot-Channel bias, and 8 Topics per Channel. **755,926** Messages have Topics; **199,973** are Replies, inheriting their root's Topic. Body scalar-length p50/p95/p99 is **155/676/754**, with a long-message bucket around 1,800 characters. **100,001** Messages are older than 180 days; three records straddle the exact boundary by -1/0/+1 second. The frozen search clock is **2026-11-15 00:00:00 UTC**, with both lower/upper timestamp bounds. The measured migration schema has no DM kind/participation schema, so no DMs are generated.

All existing migrations and app-role/grant SQL are applied. A measurement-only stored normalized_body column and common `(organization_id, channel_id, created_at DESC, id DESC)` B-tree support every variant. Only the search index differs: pg_trgm GIN, pg_bigm GIN or PGroonga. Each condition clones the same seeded base before installing/initializing PGroonga; live Groonga files are not copied through TEMPLATE. A serial `pgroonga_command('status')` runs before concurrent clients after restart. Copying initialized Groonga files in an excluded setup attempt caused an invalid-keys-table error; the runner avoids that lifecycle.

Normalization is **NFC -> Unicode default case folding -> NFC**, using PostgreSQL 18's casefold with builtin PG_UNICODE_FAST, then deterministic C collation for substring comparison. Full case folding handles non-ASCII letters and expansions such as Straße/STRASSE; lower under C would not meet that requirement. Queries trim Unicode White_Space at their edges, matching Rust str::trim; internal whitespace and BOM remain. Scalar counts are taken after normalization. LIKE escapes `%`, `_` and `\` as literals. Every engine indexes that same stored form. PGroonga disables its additional normalizer and uses TokenNgram with unify_alphabet/unify_digit/unify_symbol false: its defaults would introduce different normalization and miss internal ASCII partial matches ([normalization/case folding](https://www.postgresql.org/docs/18/functions-string.html), [PGroonga index configuration](https://pgroonga.github.io/reference/create-index-using-pgroonga.html)).

Method: engine order is control/trgm/bigm/PGroonga, then bigm/PGroonga/control/trgm, then PGroonga/trgm/bigm/control. Each gets a fresh clone, timed index build and DB restart. Only the three indexed variants get one identical complete query warm-up sweep and search samples; the control gets neither. For each indexed variant, each of 28 query classes then runs 5 clients × 20 prepared transactions: **100 samples/class/repetition**, including BEGIN, transaction-local set_config, query and COMMIT. Timed searches use non-owning NOSUPERUSER/NOBYPASSRLS fukulow_app with current Organization context; Account context remains unset, as in Organization helpers. Visibility is materialized from active Member Role/current-revision grants before per-Channel lateral reads; current non-Guests can read public Channels, private Channels and Guests require grants. The actor sees 24/40 Channels. Each Channel contributes at most its newest 20 hits, followed by global newest-first 20, ordered by created_at/id descending. Plans and completeness checks run after query timing, outside latency samples.

For writes, all variants reserve the same hot Channel sequence and INSERT a Message with FK checks, normalization and COMMIT: 50 warm-up inserts, CHECKPOINT, then 5 writers × 200 committed inserts. Reported WAL is cluster LSN growth / 1,000 inserts, including full-page images after that checkpoint. This is an isolated insert/sequence workload, not complete send API throughput or sustained mixed read/write load. GIN uses default fastupdate/pending-list settings. Synthetic historical Message UUIDs are deterministic and ordered; new measured insert UUIDs are random, so write/index locality is workload-specific.

Results: 12 completed conditions, 3 repetitions per variant, **25,200 timed searches** and **12,000 timed inserts**. The cohort ran **11:28–13:02 JST**. Each table reports the median of the three per-run values; brackets are min–max across repetitions, not confidence intervals. Each search percentile is independently medianed from 100 samples/run (300 samples/class/engine overall). p99 has limited tail precision. Aggregate statistics and all percentile ranges remain in summary.json; full per-run logs are under the round directories.

| Variant | Search index MiB, median [range] | Build seconds, median [range] | SQL inserts/s, median [range] | Write p50 / p95 / p99 ms | Write p95 range ms | PostgreSQL WAL bytes/insert, median [range] |
|---|---:|---:|---:|---:|---:|---:|
| Control (no search index) | 0.000 [0.000–0.000] | — | 5507.4 [5475.3–5515.1] | 0.790 / 1.457 / 2.319 | 1.371–1.488 | 9352.5 [9334.3–9368.3] |
| pg_trgm GIN | 224.016 [224.016–224.125] | 17.868 [17.791–17.883] | 4975.0 [4943.4–5001.5] | 0.877 / 1.601 / 2.722 | 1.601–1.637 | 10312.3 [10308.6–10317.0] |
| pg_bigm GIN | 194.328 [194.234–194.344] | 17.105 [17.042–17.471] | 5074.4 [5041.9–5136.5] | 0.850 / 1.578 / 2.576 | 1.544–1.624 | 10325.5 [10325.3–10326.0] |
| PGroonga | 1168.027 [1168.027–1168.027] | 20.631 [20.601–20.771] | 4194.8 [2787.9–4238.4] | 1.061 / 1.932 / 3.019 | 1.919–3.238 | 9814.2 [9806.7–9818.0] |

GIN size is pg_relation_size(search_body). PGroonga returns zero there, so its size is **DB-directory apparent-size growth** (du -sb before/after index creation), including its external files and small catalog changes; it is not an allocated-block measurement. The control includes the same normalization column, production indexes and common Channel/date B-tree. Build time includes the CREATE INDEX client invocation, excluding extension installation and ANALYZE. Relative insert-throughput changes paired to the control in each round are **pg_trgm GIN -9.2% [-10.4–-9.1%]; pg_bigm GIN -7.3% [-8.5–-6.9%]; PGroonga -23.8% [-49.4–-22.6%]**. These short, non-adjacent pairs are not isolated causal estimates. WAL means PostgreSQL LSN bytes; PGroonga internal-file logging/I/O is not totalled by that counter.

Query results below are **p50 / p95 / p99 ms [p95 min–max]** for the app role at five clients. Hit counts are the complete visible/recent result sets, not just the first page. ASCII length coverage is a/ph/pha, with rare zx/QZX; ø is an additional non-ASCII Latin case.

| Query/input | Scalars after normalization | Visible hits | pg_trgm | pg_bigm | PGroonga |
|---|---:|---:|---:|---:|---:|
| 開 | 1 | 153,727 | 0.836 / 1.826 / 21.762 [1.610–1.855] | 0.833 / 1.727 / 21.758 [1.632–1.805] | 0.843 / 1.649 / 21.831 [1.608–1.735] |
| 麒 | 1 | 344 | 1019.947 / 1032.340 / 1038.236 [1027.032–1048.194] | 1019.114 / 1046.712 / 1099.173 [1039.525–1058.099] | 1017.609 / 1043.473 / 1107.961 [1029.295–1045.610] |
| 開発 | 2 | 153,727 | 993.844 / 1048.475 / 1065.774 [1027.884–1070.284] | 991.057 / 1016.233 / 1046.909 [1016.154–1024.235] | 993.372 / 1047.352 / 1101.343 [1033.640–1076.161] |
| 麒麟 | 2 | 344 | 1032.322 / 1060.176 / 1094.535 [1052.507–1196.550] | 1025.140 / 1049.617 / 1082.612 [1037.762–1063.053] | 1028.701 / 1074.117 / 1107.967 [1050.968–1094.096] |
| 確認し | 3 | 226,960 | 1001.717 / 1065.171 / 1088.458 [1019.562–1162.551] | 1008.735 / 1059.356 / 1093.752 [1040.662–1087.319] | 1001.693 / 1020.699 / 1072.578 [1012.325–1039.327] |
| 特殊照合 | 4 | 344 | 1036.073 / 1084.677 / 1119.554 [1048.960–1248.146] | 1033.821 / 1054.309 / 1096.601 [1042.510–1055.756] | 1030.806 / 1057.512 / 1108.910 [1056.926–1107.981] |
| a | 1 | 289,060 | 0.543 / 1.299 / 19.553 [1.061–1.310] | 0.541 / 1.097 / 19.274 [1.088–1.206] | 0.547 / 1.163 / 20.508 [1.134–11.282] |
| ph | 2 | 156,414 | 0.852 / 1.783 / 19.093 [1.705–1.870] | 0.851 / 1.674 / 18.660 [1.650–1.745] | 0.862 / 1.805 / 19.077 [1.798–1.955] |
| pha | 3 | 156,414 | 0.843 / 1.849 / 18.127 [1.765–2.215] | 0.838 / 1.918 / 18.646 [1.839–1.957] | 0.850 / 1.780 / 18.660 [1.779–1.782] |
| ø (non-ASCII Latin) | 1 | 344 | 1018.425 / 1049.928 / 1070.995 [1028.887–1221.468] | 1015.519 / 1032.384 / 1032.632 [1027.541–1044.018] | 1017.635 / 1034.450 / 1046.780 [1030.102–1046.616] |
| zx | 2 | 344 | 1019.123 / 1054.767 / 1103.086 [1034.559–1213.381] | 1019.577 / 1034.482 / 1112.860 [1030.731–1279.564] | 1018.356 / 1029.415 / 1043.703 [1027.532–1029.612] |
| QZX | 3 | 344 | 1021.656 / 1056.596 / 1193.487 [1041.339–1198.004] | 1025.143 / 1056.272 / 1072.606 [1034.196–1160.122] | 1021.718 / 1031.088 / 1075.598 [1030.813–1047.324] |
| がぎ (NFC) | 2 | 3,623 | 1199.871 / 1218.079 / 1245.796 [1214.313–1274.023] | 1205.191 / 1229.809 / 1256.027 [1219.846–1284.051] | 1198.860 / 1219.036 / 1240.418 [1211.035–1230.859] |
| がぎ (NFD input) | 2 | 3,623 | 1205.283 / 1259.938 / 1273.448 [1259.574–1315.447] | 1201.266 / 1232.521 / 1290.476 [1221.043–1236.446] | 1199.428 / 1224.796 / 1248.474 [1221.777–1227.463] |
| CAFÉ | 4 | 3,623 | 1005.202 / 1051.776 / 1058.939 [1027.431–1112.268] | 1007.116 / 1032.551 / 1061.243 [1021.835–1055.340] | 1007.051 / 1064.466 / 1068.350 [1053.029–1065.252] |
| STRASSE | 7 | 3,623 | 1008.421 / 1057.927 / 1063.361 [1027.375–1120.030] | 1017.281 / 1072.647 / 1076.984 [1047.203–1074.693] | 1012.519 / 1029.607 / 1083.323 [1026.093–1056.243] |
| ΣΊΣΥΦΟΣ | 7 | 3,623 | 997.577 / 1027.070 / 1053.553 [1015.326–1045.673] | 996.444 / 1014.650 / 1053.777 [1008.633–1018.598] | 997.324 / 1009.325 / 1052.000 [1006.708–1025.641] |
| 照合z9 | 4 | 344 | 1016.309 / 1034.712 / 1079.134 [1033.434–1039.065] | 1014.856 / 1030.839 / 1066.878 [1030.304–1031.958] | 1014.295 / 1067.471 / 1088.087 [1064.321–1081.255] |
| 開発 API (one space) | 6 | 1,704 | 1013.497 / 1026.905 / 1063.137 [1026.233–1069.768] | 1012.044 / 1062.786 / 1063.036 [1046.976–1076.296] | 1012.321 / 1030.900 / 1070.608 [1021.318–1033.082] |
| 開発  API (two spaces) | 7 | 1,704 | 1013.355 / 1035.155 / 1071.713 [1031.960–1049.002] | 1015.405 / 1031.615 / 1059.686 [1030.207–1070.703] | 1010.473 / 1033.076 / 1068.177 [1020.225–1035.467] |
| x%y | 3 | 1,704 | 380.457 / 390.663 / 402.226 [389.162–411.525] | 381.141 / 391.327 / 400.622 [385.157–399.542] | 380.344 / 390.950 / 400.737 [385.893–403.042] |
| a_b | 3 | 1,704 | 381.910 / 393.911 / 402.836 [388.101–421.338] | 383.067 / 393.068 / 400.953 [386.587–397.698] | 381.142 / 393.843 / 449.837 [388.125–400.127] |
| c\d | 3 | 1,704 | 379.916 / 386.937 / 400.291 [382.361–397.119] | 381.047 / 389.131 / 404.333 [388.308–389.595] | 382.054 / 390.272 / 400.438 [384.692–395.034] |
| 開発 (edge White_Space) | 2 | 153,727 | 988.051 / 1055.119 / 1055.200 [1000.764–1068.759] | 986.367 / 1045.769 / 1057.517 [999.599–1052.236] | 983.746 / 999.484 / 1039.294 [992.647–1010.023] |
| BOM + 開発 + BOM | 4 | 0 | 1008.254 / 1089.909 / 1150.414 [1023.372–1154.335] | 1007.022 / 1024.557 / 1052.393 [1013.084–1024.786] | 1003.263 / 1017.161 / 1053.562 [1016.622–1034.500] |
| ｶﾀｶﾅ | 4 | 3,623 | 1019.673 / 1089.510 / 1156.101 [1040.483–1128.159] | 1007.203 / 1030.188 / 1055.282 [1018.539–1044.108] | 1005.500 / 1041.035 / 1064.281 [1031.631–1055.483] |
| ＡＢＣ | 3 | 3,623 | 1010.200 / 1051.500 / 1071.154 [1036.171–1089.489] | 1006.628 / 1045.944 / 1047.279 [1024.414–1046.210] | 1011.773 / 1028.812 / 1057.850 [1019.268–1033.229] |
| 🦉 | 1 | 344 | 1029.156 / 1053.478 / 1113.140 [1041.005–1103.272] | 1025.344 / 1035.118 / 1052.978 [1033.957–1046.358] | 1025.166 / 1040.020 / 1054.305 [1036.470–1061.367] |

All engines have app-role cases above 500 ms on this Mac. Worst median p95 is **pg_trgm GIN 1259.938 ms [1259.574–1315.447]; pg_bigm GIN 1232.521 ms [1221.043–1236.446]; PGroonga 1224.796 ms [1221.777–1227.463]**, each for NFD がぎ (normalized to the same two-character query as NFC). Many per-query ranges overlap. The app plans do not use the search indexes, so these timings do not demonstrate an app-path full-text-index benefit.

Completeness: **224/224 full result-set comparisons per engine** match, plus 28 ordered first-page comparisons per engine. The reference disables index, index-only and bitmap scans and joins one sequential Message scan to the visible Channels, using strpos(normalized_body, normalized_query)>0. The candidates use escaped LIKE. All six actors are checked: Owner with grants to only some private Channels (30 visible), Member (24), Guest with grants (8), Guest without grants (0), reactivated Member with stale private grants (20 public only), and deactivated Member (0). Cross-Organization context, unset context and Account-only context expose no Messages. Separate owner checks force index access so fallback scans cannot hide tokenizer misses. Full sorted ids are compared for scoped results; direct whole-corpus index checks compare count/ordered-id digest. No missed hits were found, including two-character Japanese and internal ASCII substrings. NFC/NFD inputs normalize identically; internal spaces, width distinctions and literal wildcard characters retain reference semantics.

Representative EXPLAIN evidence is from repetition 1, outside latency samples. For **麒麟**, the app role returns **344** visible/recent hits overall; the first page has 20. All three app plans use the scoped Channel/date B-tree and a body LIKE **Filter**, not the search index. The rare two-character app EXPLAIN execution times are trgm **912.888 ms**, bigm **912.350 ms**, PGroonga **910.865 ms**. Example pg_bigm excerpt (predicate values abbreviated):

```text
Bitmap Heap Scan on messages m (... rows=14.33 loops=24)
  Recheck Cond: organization_id=OrgA AND channel_id=v.id AND created_at in range
  Filter: normalized_body ~~ '%麒麟%'
  Heap Blocks: exact=289670 lossy=33383
  -> Bitmap Index Scan on search_channel_recent
       Index Cond: organization_id=OrgA AND channel_id=v.id AND created_at in range
Execution Time: 912.350 ms
```

There is no full Messages sequential scan in that timed-query plan: the index bounds retain Organization, visible Channel and 180-day range. However, lossy bitmap pages recheck unrelated rows on those pages (8,048 rows removed by index recheck per loop on average). This is **not** evidence of zero work on other Channels' rows/pages. The requested healthy search-index plan under RLS was **not demonstrated**. Owner-only diagnostics can use search_body, while the app-role body predicate remains after RLS; PostgreSQL's security ordering restricts promotion of non-leakproof predicates ([RLS evaluation rules](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)). This is the main unresolved query/RLS constraint, not a reason to bypass RLS.

The following diagnostic removes visibility/range filtering and runs as the **owner**, forcing index access on the same million normalized bodies. It is one EXPLAIN execution per engine, **not five-client app latency**:

| Direct owner lookup for 麒麟 | pg_trgm GIN | pg_bigm GIN | PGroonga |
|---|---:|---:|---:|
| Execution Time (ms) | 1464.646 | 2.479 | 3.995 |
| Matching Messages | 1,003 | 1,003 | 1,003 |
| Heap rows rechecked/retrieved | 1,000,000 | 1,003 | 1,003 |

pg_trgm cannot extract a trigram from this two-character substring pattern: its forced GIN lookup degenerates into a full-index search, followed by rechecking **998,997** non-matches and returning all **1,003** correct hits. Lossy bitmap representation reports 390,494 rows at the bitmap index node; that is not the number of heap rows examined. The app planner instead uses scoped B-tree filtering. Thus two-character queries are **complete**, not silently empty, but lack selective trigram access. pg_bigm and the configured PGroonga have selective two-character access in the owner diagnostic; this potential is unavailable in the measured app/RLS query.

Dump/restore: each variant gets a 1,000-Message database using the same migrations, fixture and engine index. The owner runs pg_dump -Fc, restores into a new database with pg_restore --exit-on-error --no-owner --no-acl, then reapplies deploy/db-grants.sql. Row count and ordered id/body digest are identical before/after (`1000 | 68271355798ed2122a55d62ef4738d65`); all restored visibility/RLS controls and 28 page comparisons also match. Extension SQL versions are pg_trgm **1.6**, pg_bigm **1.2**, PGroonga **4.1.0**.

| Restored index | Restore wall time (ms) | Full result-set comparisons | Data digest |
|---|---:|---:|---|
| pg_trgm | 175.372 | 224/224 equal | equal |
| pg_bigm | 165.009 | 224/224 equal | equal |
| PGroonga | 196.395 | 224/224 equal | equal |

Operating cost: pg_trgm ships with the pinned PostgreSQL image. pg_bigm adds a checksum-pinned source build and matching PostgreSQL headers; it uses PostgreSQL's GIN/WAL/backup machinery. PGroonga adds the official Groonga package repository, libgroonga and its package compatibility, external index files, WAL/recovery settings and background workers. Both extra engines require a custom database image and matching extension binaries before restore; these small SQL dump/restore drills succeeded on the common image, not on the unmodified official image. The measurement image retains build tools and is not a proposed optimized production image.

For PostgreSQL major upgrades, install extension binaries for the target major and validate a restore/upgrade before rollout; a major-version upgrade was not executed here ([PostgreSQL upgrade requirements](https://www.postgresql.org/docs/18/pgupgrade.html)). For pg_bigm, rebuild against the target PostgreSQL and apply extension SQL updates when its extension version changes. PGroonga's compatible upgrades update the binary/extension; incompatible changes require recreating its indexes ([PGroonga upgrade path](https://pgroonga.github.io/upgrade/)). Its primary crash-safer is still documented as experimental; WAL resource-manager and primary recovery are separate configuration responsibilities ([WAL resource manager](https://pgroonga.github.io/reference/modules/pgroonga-wal-resource-manager.html), [primary crash-safer](https://pgroonga.github.io/reference/modules/pgroonga-crash-safer.html)). These costs are operational, not a measured hosting-price estimate. Standby/PITR and actual crash recovery were not tested. Any Unicode/case-folding change also requires refreshing stored normalized values and rebuilding indexes, followed by completeness checks, for every engine.

Limits: one shared Mac/VM, one synthetic seed with a small phrase vocabulary, retained guest filesystem caches, no production Linux hardware or full API path. Prepared statements contain a constant pattern per class; generic-plan reuse across different terms, mixed query traffic, concurrent search/send load and sustained write maintenance were not measured. The fixed repeated-text insert payload and 1,000-insert windows do not establish amortized GIN pending-list cleanup, Groonga compaction or total physical write amplification. The first write repetition follows plans/completeness diagnostics; later ones follow query timing, with the same 50-insert warm-up and checkpoint, so cache/history differences may contribute to the write variance. Historical IDs/time placement and message-length/vocabulary distributions are synthetic. DMs could not be included because the measured schema has no DM implementation. No healthy full-text-index plan under the required app/RLS path was obtained; the scoped B-tree plans still have lossy page rechecks. Containers/volumes were removed after completion; the measurement image and external artifacts remain. Load TypeScript checks (including the new directory), all 35 existing load unit tests and git diff --check succeeded.

Provisional recommendation: **pg_bigm GIN, with two-character queries enabled, for the next RLS-safe/Linux prototype**. Its selective two-character lookup, smaller measured index, PostgreSQL GIN backup/WAL model and higher measured insert throughput than PGroonga justify investigating that new dependency; pg_trgm remains complete for two-character queries but cannot selectively prune this substring pattern. This recommends the next candidate to test; it does not clear the implementation gate or approve a production dependency. Before implementation, investigate an RLS-compatible indexed query shape, reduce repeated per-Channel/lossy heap work, and measure work_mem/shared_buffers/JIT alternatives under the same visibility/denial checks. Then repeat on Linux with **1,000,000 Messages, 5 concurrent searches, the same 180-day semantics and p95 <= 500 ms**. The current Mac app-role path exceeds 500 ms across many classes. **Production Linux performance is unverified and no formal performance pass is declared.** No decisions entry was added.

## Search quality comparison (#153, 2026-11-15 JST)

Method fixed before execution: `load/search-engines/quality/{dataset,metrics,modes,run}.ts`. Original authored Japanese business-chat examples plus 2,400 deterministic background Messages; stable UUIDs and explicit gold ids encode intent, never engine output. Each label class has a relevance/irrelevance reason; all unlisted ids are irrelevant. Quality is evaluated against intent even when it intentionally exceeds today's literal semantics. The same query text and gold set apply to all modes, including explicit future query-syntax probes. Thresholds are exploratory fixed choices, not tuned on results or a held-out set.

For each query, full visible/recent result sets give TP, FP and FN; precision=TP/(TP+FP), recall=TP/(TP+FN), F1=2PR/(P+R). Empty gold + empty results scores P/R/F1=1; exactly one empty scores all three 0. Micro sums TP/FP/FN before computing rates; macro averages query P/R/F1 independently (including empty-gold queries), within each class and overall. Classes are not equally weighted in overall macro. Missed-hit and false-positive lists contain complete Message ids per query in external JSON. Ranked modes additionally use binary nDCG@20: DCG=sum(relevant/log2(rank+1)), divided by ideal DCG for min(20, gold count); empty gold scores 1 for empty results, otherwise 0. Ties use ascending Message UUID. Unranked modes have no ranking metric. Metrics and hand-computed unit cases precede the run; no latency is measured.

Reproduce with pinned Node 26.13.0 and Docker: `node load/search-engines/quality/run.ts`; `SEARCH_QUALITY_DIR` selects a fresh external directory (existing destinations refused); `SEARCH_SKIP_BUILD=1` reuses #416's common measurement image. Same migrations, stored NFC → Unicode default casefold → NFC form, Rust-compatible edge trim, escaped literal LIKE, Member visibility, 180-day bounds and non-owning NOSUPERUSER/NOBYPASSRLS app role as #416. One fresh database clone/index per mode; Groonga initialized only after cloning. Same-body controls outside the Organization, in an inaccessible private Channel and outside the date range are irrelevant; ungranted Guest and inactive Member must get no results for every mode/query. Container and anonymous volume cleanup applies on success, failure and SIGINT/SIGTERM. Exact DDL, per-query SQL, settings, source hashes, versions, complete results and scores are saved outside Git. This is an offline retrieval-quality comparison, not an API permission certification or a timing run.

Mode SQL is defined in `quality/modes.ts` and saved verbatim for every query. Literal modes use each #416 index and `normalized_body LIKE <escaped %q%> ESCAPE E'\\'`; pg_bigm `likequery(q)` is a separate equivalent mode. Native GIN modes also use normalized_body: pg_trgm `%` at similarity_threshold 0.1/0.3, `q <% body` at word_similarity_threshold 0.3/0.6, ordered by similarity/word_similarity descending; pg_bigm `=%` at similarity_limit 0.1/0.3, ordered by bigm_similarity descending. These are whole-Message comparisons except word_similarity; no term dictionary or reranker is added. Native PGroonga modes index original body, using `body &@ (q,NULL,'search_body')::pgroonga_full_text_search_condition` or the same with `&@~`, ordered by `pgroonga_score(tableoid,ctid)` descending. Naming the index also selects its normalizer during fallback scans. Three configurations are crossed with both operators: **auto** = NormalizerAuto + TokenBigram; **kana** = `NormalizerNFKC150("unify_kana", true, "unify_kana_case", true)` + TokenBigram; **split** = that kana normalizer + `TokenNgram("unify_alphabet", false, "unify_symbol", false, "unify_digit", false)`. No synonyms, kanji readings or fuzzy-distance expansion are enabled. All modes use full result sets, UUID tie ordering and no display pagination; this does not change the product's newest-first contract.

Recorded conditions: source `6280d222` plus this harness, Apple M5 macOS arm64, Node 26.13.0; reused #416 image `sha256:af98e87cf2b786d5ec4d4aacf342892773de8afe585aff61a8fbf76c4f8f1c77`. PostgreSQL 18.6, pg_trgm 1.6, pg_bigm 1.2 (2025.09.03), PGroonga 4.1.0, Groonga 16.1.3. **2,628 rows**: 57 targeted examples + 2,400 background Messages visible in one public Channel, plus 171 same-body scope/range controls; **33 queries, 14 classes, 72 relevant query–Message pairs**. Frozen clock is 2026-11-15 00:00 UTC. Final artifacts: `/private/tmp/fukulow-search-quality-153-reviewed/`; earlier exploratory/failed attempts excluded. No timings or performance inference from this run.

Overall values are **precision/recall/F1**, rounded to three decimals; nDCG is query macro. The three literal modes and bigm-likequery returned identical ids for every query. These intent scores do not signal literal-substring incompleteness.

| Mode | Micro P/R/F1 | Macro P/R/F1 | nDCG@20 |
|---|---|---|---:|
| trgm-literal | 0.809/0.528/0.639 | 0.814/0.649/0.672 | — |
| bigm-literal | 0.809/0.528/0.639 | 0.814/0.649/0.672 | — |
| pgroonga-literal | 0.809/0.528/0.639 | 0.814/0.649/0.672 | — |
| trgm-sim-0.1 | 0.792/0.528/0.633 | 0.720/0.588/0.587 | 0.624 |
| trgm-sim-0.3 | 1.000/0.028/0.054 | 0.061/0.061/0.061 | 0.061 |
| trgm-word-0.3 | 0.679/0.528/0.594 | 0.715/0.612/0.578 | 0.649 |
| trgm-word-0.6 | 0.892/0.458/0.606 | 0.707/0.530/0.564 | 0.569 |
| bigm-likequery | 0.809/0.528/0.639 | 0.814/0.649/0.672 | — |
| bigm-sim-0.1 | 0.786/0.611/0.688 | 0.788/0.706/0.686 | 0.731 |
| bigm-sim-0.3 | 1.000/0.028/0.054 | 0.061/0.061/0.061 | 0.061 |
| pgroonga-auto-term | 0.846/0.611/0.710 | 0.794/0.710/0.712 | 0.729 |
| pgroonga-auto-query | 0.839/0.722/0.776 | 0.844/0.785/0.773 | 0.801 |
| pgroonga-kana-term | 0.862/0.694/0.769 | 0.794/0.768/0.753 | 0.773 |
| pgroonga-kana-query | 0.853/0.806/0.829 | 0.844/0.843/0.813 | 0.845 |
| pgroonga-split-term | 0.815/0.736/0.774 | 0.779/0.798/0.755 | 0.803 |
| pgroonga-split-query | 0.813/0.847/0.830 | 0.829/0.874/0.815 | 0.876 |

- Search quality per-class table and feature comparison (#153, 2026-11-15): moved to #153 (detail behind the kept overall table; D rows were not run).

Notable misses/false positives (stable keys resolve to UUID/body in dataset.ts and dataset.json): literal `京都` returns **tokyo** (東京都); `AI` returns **aiNegative** (MAIL); `在` returns **stockNegative** (存在). `v2.3` also retrieves **versionNegative** (v2.30); `3月末` retrieves **marchNegative** (13月末) and misses **march2** (３月末). `打ち合わせ` misses **meeting2/3/4** (打合せ/うちあわせ/ウチアワセ); `サーバー` misses **server2/3/4**. `見積` intentionally asks for quantity preparation and retrieves four unrelated quote Messages. Literal NFC/NFD and full casefold cases are perfect, including Straße/STRASSE, but width/kana variants remain distinct. These are intent errors permitted by the current spec.

Native tradeoffs: PGroonga auto fixes width, avoids MAIL/AI and v2.30 in these probes, but misses internal ASCII **BC** in ABC; split tokenization restores those hits and reintroduces MAIL, 13月末 and v2.30 noise. Kana normalization recovers script/small-kana variants, yet cannot infer kanji readings, okurigana equivalence or a removed long vowel: **meeting2**, **estimate2/3**, **server2** remain missed by the corresponding split-query searches. Native PGroonga misses **strasse** for STRASSE, and query syntax consumes the backslash in `c\d`; neither behavior may replace current-spec matching. The query modes satisfy AND/OR/NOT/quoted-phrase intent here but treat the exact-spacing probes as AND and return **backup2/3** for the one-space query. pg_bigm similarity 0.1 recovers the backup typo and large-kana cache spelling, while also confusing API連携/API連結 and collapsing spacing intent. At 0.3 both whole-Message similarity modes recall only 2/72 gold pairs; short-query similarity against an entire Message is length-sensitive. PGroonga scores are nonzero (1 or 2 here) but mostly tied; nDCG reflects deterministic UUID ordering within ties, not a learned relevance model. Literal and native GIN probe plans use sequential body filtering; all six native PGroonga probes use a search_body bitmap scan under RLS. These are small-data EXPLAIN plans without ANALYZE; they establish no latency advantage or current-spec indexed path.

Spec versus future: today's Issue contract is trimmed NFC/default-casefold literal substring, internal whitespace/punctuation literal, visibility/range enforcement and newest-first results. All three literal modes cover that matching rule; bigm-likequery is equivalent. It does **not** support width/kana folding, readings/synonyms, typo expansion, token-boundary exclusions, relevance ordering or boolean/phrase query syntax. None is silently adopted here. Likely later needs are width-insensitive matching (PGroonga auto, or custom preprocessing for either GIN engine), kana/small-kana variants (PGroonga kana/split), spelling/kanji/okurigana variants (curated expansion for any engine; PGroonga provides a native helper), typo suggestions (GIN similarity or separately evaluated PGroonga fuzzy search), advanced expressions (PGroonga query or a custom SQL compiler), and relevance/snippets (PGroonga scores/helpers or custom GIN scoring/excerpts). Avoiding 京都/東京都 noise while retaining intended internal substrings requires a separate intent/word-boundary policy; no tested mode solves both universally.

Limits: one small synthetic vocabulary, author-defined binary relevance and one intent per query; no human relevance study, held-out threshold tuning or graded ranking labels. Most background rows are easy negatives; the targeted 57 examples carry the difficult distinctions. Repeated queries within classes weight overall results. Query-syntax probes intentionally exceed literal semantics, so cross-mode aggregate F1 is not a drop-in compatibility test. All target Messages are short and in one visible Channel; no production distribution, Topics/Reply-chain diversity, DMs (absent from this schema), concurrency, pagination, revocation matrix or API behavior is certified. No Linux performance measurement, index access-path guarantee, maintenance, crash or replication drill or performance claim is made. Source hashes and exact SQL/settings in external artifacts bound reproducibility; label changes require a fresh run.

Proposal for the maintainer: **pg_bigm GIN remains the proposed engine for the current-spec implementation**, with two-character queries retained subject to the unresolved RLS-safe/Linux performance gate. Quality is identical across current-spec engines; PGroonga's strongest native mode improves intent recall to 0.847 versus literal 0.528, but changes normalization, punctuation, token boundaries and ordering, and still misses notation variants. #416's Mac evidence favors pg_bigm's selective two-character owner lookup and smaller index/lower write overhead over PGroonga; its app/RLS path did not demonstrate search-index use, so those advantages are not a production speed claim. PGroonga is the stronger built-in future-feature candidate if the maintainer prioritizes width/kana/query syntax enough to accept its operational cost and the measured tradeoffs. This is a **proposal for the maintainer**, not a formal engine decision or implementation-gate pass: **Linux performance is still unverified**, and **changing current-spec semantics is a separate decision**.

## Search evaluation freeze and lifecycle procedure (#153, 2026-11-15 JST)

Follow-ups to the preliminary #416/#420 records: `load/search-engines/manifest-v1.json` freezes the next evaluation before execution. Its SHA-256 covers the versioned payload: generator version/seed and frozen clock; source hashes for the generators, harness, modes, metrics, migrations and role/grant SQL; corpus/query/relevance hashes, explicit query texts and relevant fixture keys with class policies; 2,457 visible quality Messages / 2,628 total rows, 33 queries, 14 classes and 72 relevant pairs; the 1,000,000-Message performance dataset, 28 queries, engine order, concurrency, repetitions, warm-ups and transaction counts; pinned base-image digest and PostgreSQL/extension package versions; PostgreSQL settings, shared memory, range and lifecycle deadlines. Source/query/label/condition changes require a reviewed new manifest version before another run; neither runner rewrites the manifest. Existing size/transaction overrides that differ from the freeze are refused. Node must match the frozen version. After startup, actual PostgreSQL, available extension versions, packages and selected settings must match before data loading or scoring/timing. `SEARCH_SKIP_BUILD=1` still performs these checks. Results and summaries record the manifest hash; the exact manifest is copied beside artifacts.

Both entrypoints now run their synchronous SQL work under a signal-responsive supervisor. It owns a unique container and explicitly named data volume before creation is attempted, kills the worker/client process group on SIGINT/SIGTERM, and removes and verifies both resources after success, exceptions or deadlines. Docker calls are bounded at 120 seconds, builds/psql/pgbench at 900 seconds, and each cleanup/removal/verification call at 10 seconds. A psql deadline escapes startup retries immediately. Command failures omit raw command input/output. `run-status.json` records whether cleanup was verified and whether the run is valid; a failed cleanup or verification cannot produce a valid run. Retained external results are artifacts, not temporary scratch directories; SQL and pgbench scratch files inside the container disappear with its data volume. The reusable measurement image/build cache remain.

No evaluation was run for this change; verification uses small local fake-process tests, including interrupted hung clients, manifest/runtime mismatches and failed cleanup verification. The freeze does not retroactively validate old results, provide bit-identical rebuilds of unpinned transitive build packages, control host/VM load or certify Linux performance. An unavailable Docker daemon, SIGKILL of the supervisor or host failure can prevent physical removal; failed or unverifiable cleanup is reported, never treated as valid. The current-spec semantics and every quality/performance threshold remain unchanged; pg_bigm and PGroonga adoption remain on hold.

- Search freeze corrections and real-Docker smoke (#153, 2026-11-15): moved to #153 (correction history; the frozen state lives in manifest-v1.json).


## Search engine comparison, frozen manifest v1 (#153, 2026-11-17 JST, Mac)

**p95 target missed by every engine; no engine decision here.** Frozen manifest `19927163…` at source `65fc9b3`, `node load/search-engines/run.ts` 04:09–05:43 JST then `node load/search-engines/quality/run.ts` 05:43–05:45, alone after the other overnight runs. Apple M5 / 10 CPUs / 32 GiB, Docker 29.9.3 with a 10-CPU / 19.5 GiB VM (the 2026-11-15 cohort had 7.748 GiB, so the two are not an improvement comparison), Node 26.13.1, PostgreSQL 18.6-1.pgdg13+2, pg_trgm 1.6, pg_bigm 1.2, PGroonga 4.1.0 / libgroonga0 16.1.3-1. Fresh images: performance `sha256:25503d9e…`, quality `sha256:efc0bb7f…`. Both runs valid with cleanup verified; desktop activity continued. Data and queries as frozen (1,000,000 Messages, no DMs, 5 clients, 3 rounds, 28 query classes). Medians of three rounds:

| Variant | Index MiB | Build s | Inserts/s (median paired Δ vs control) | Write p95 ms | WAL B/insert | Worst query p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| Control | 0 | — | 5295 | 1.474 | 9586 | — |
| pg_trgm GIN | 224.1 | 17.49 | 4962 (−6.3%) | 1.636 | 10538 | 1237.3 |
| pg_bigm GIN | 194.4 | 17.22 | 4947 (−6.0%) | 1.605 | 10555 | 1227.9 |
| PGroonga | 1168.0 (DB growth) | 20.72 | 4025 (−23.5%) | 1.998 | 10044 | 1254.2 |

- **Latency.** For every engine 21 of 28 classes exceed p95 500 ms (mostly 1.0–1.25 s); only the single-scalar frequent Japanese and 1–3 character ASCII classes (~1–2 ms) and the three literal-wildcard classes (~390 ms) stay under.
- **Index under RLS: not met.** App-role plans use `search_body` in 0 of 28 classes for every engine; they use `search_channel_recent` with heap recheck (for example 麒麟-class plan 920 ms). Owner diagnostics do use the search index (pg_trgm 14, pg_bigm 18, PGroonga 21 of 28 classes). No Seq Scan on Messages in app plans. Same finding as the 2026-11-15 record.
- **Completeness and failures.** 224/224 equal to the reference sequential `strpos` scan per engine (round 1) and after dump/restore; 0 failed transactions in all pgbench runs; statement_timeout 10 s verified. #198 drill, #316 restore and upgrades NOT EVALUATED.
- **Quality.** Identical to the 2026-11-15 quality record: literal modes micro P/R/F1 0.809/0.528/0.639; pgroonga-split-query 0.830 F1 (recall 0.847).
- **Limits.** No DMs in the frozen dataset, so the DM part of the gate is NOT EVALUATED; plans and completeness from round 1 only; one shared Mac/VM. Whether this Mac run is the formal judgement (Issue body) or Linux remains (record above) is a maintainer decision. Raw artifacts outside Git.
## Search engine comparison, P2 definer at 1M (#153, 2026-11-18 JST, Mac)

**Measured performance subset only: PGroonga with P2 passes latency, index use, completeness and denial checks on this dataset; pg_trgm and pg_bigm miss latency. The DM part (no DMs in the dataset), P2's security evaluation and deploy/restore evidence are not covered, so the implementation gate is not cleared. No adoption: P2 relies on `BYPASSRLS` and stays held (maintainer, 2026-11-18).** One formal run of frozen manifest v2 `9b649cf9…` at `main` `df13a2c` (#510 P2 `SECURITY DEFINER` search path, #518 denial cases and pre-registered judgement), 2026-11-18 02:00–02:40 JST, `node load/search-engines/run.ts` then `quality/run.ts`. Apple M5 / 10 CPUs, Docker 29.9.3 with a 10-CPU / 19.5 GiB VM, Node 26.13.1, PostgreSQL 18.6-1.pgdg13+2, pg_trgm 1.6, pg_bigm 1.2, PGroonga 4.1.0. Fresh image `sha256:972aec5f…`. Run status `valid: true`, cleanup verified, exit 0, no retry. Gate unchanged: 1,000,000 Messages, 5 concurrent searches, 3 rounds × 28 query classes × 300 samples, p95 ≤ 500 ms per class (median of rounds), search-index use, completeness equal to the reference scan, permission denials.

| Engine | Overall | Classes over 500 ms | Worst class p95 ms | Index use (classes) | Completeness | Denials |
|---|---|---:|---:|---:|---|---|
| pg_trgm (P2) | FAIL | 6 / 28 | 2568.7 (`literal-backslash`) | 14 | PASS | PASS |
| pg_bigm (P2) | FAIL | 3 / 28 | 1154.9 (`ja1-rare`) | 18 | PASS | PASS |
| PGroonga (P2) | **PASS** | 0 / 28 | 309.9 (`space2`; worst round 315.0, worst p99 314.2) | 20 | PASS | PASS |

Write and build cost (median of 3; recorded, not part of the gate):

| Variant | Index build s | Relation growth MiB | Write TPS (Δ vs control) | Write p95 ms | WAL B/insert |
|---|---:|---:|---:|---:|---:|
| Control | — | 0 | 4515 | 1.785 | 9564 |
| pg_trgm GIN | 18.5 | 225.7 | 4158 (−6.9%) | 1.988 | 10523 |
| pg_bigm GIN | 17.4 | 195.6 | 4123 (−8.5%) | 1.937 | 10544 |
| PGroonga | 21.6 | 1168.0 (DB growth) | 2505 (−44.5%) | 3.430 | 10029 |

- **Against the v1 record above:** P2 restores search-index use for all three engines (v1 app-role plans: 0 of 28). The write micro-benchmark changed with the schema (#526 adds a BEFORE INSERT trigger on `messages`), so its TPS deltas are not an improvement or regression comparison with v1 (PGroonga −23.5% there).
- **Quality** (same run, evaluation only): best micro F1 PGroonga `split-query` 0.830 and `kana-query` 0.829; the three literal variants 0.639. Unchanged from the 2026-11-15 quality record.
- **Limits.** Developer-Mac comparison, not a formal #431 budget. No DMs in the frozen dataset. The write figures are a pgbench insert micro-benchmark, not the send path (#153 M1 measures that). Security of P2 (Member binding, cross-Organization leakage, timing, restore privileges) is not evaluated here (#153 E1). Raw artifacts outside Git.
- **Re-run policy (maintainer, 2026-11-18):** this result stands without another run until an input changes (schema, engine or image version, queries, normalization or the gate).

## DM Q4 concurrent offered-work evidence (#151, 2026-11-15)

Procedure clarification, superseding whole-core totals/cardinality as Q4 concurrency evidence; no formal measurement was performed. Retain fixed 60-second buckets aligned to the common core, with exact boundaries, connection intervals, actual offered sends and opens separately by resolve/create/renew, and browsing offers separately by first/deep. Each of the ten Organizations must maintain 1,000 connections and offer 200 sends/s plus 2 opens/s (half resolve, quarter create, quarter renew); the separate browsing Organization offers 100 reads/s (half first, half deep). Every bucket overlapping the browsing sample window must qualify; the runner conservatively checks the entire fixed core, which supplies those samples. Historical artifacts without this evidence are NOT EVALUATED with an explicit reason.

Bucket coverage tolerance is 99%, applied independently to each offered component, rounding required counts upward; totals in other buckets cannot compensate. Open and browsing components also must be at most 101% of their target, rounding downward, so excess in one kind cannot mask a wrong mix. Thus a full bucket needs at least 11,880 sends per mixed-load Organization, exactly 60 resolve/30 create/30 renew offers (integer rounding), and 2,970–3,030 first plus 2,970–3,030 deep offers in the browsing Organization. This uses the existing 99% coverage convention to tolerate bucket-edge scheduling, without changing configured rates, latency budgets, whole-core send/open requirements or zero dropped-arrival/error rules.

Retain every offered O5 round's Member, held cohort, start timestamp and five offered request lanes, associated with that start even if requests cross a bucket/core boundary. Require at least ceil(0.99 × 1,000 × bucket_seconds / 30) starts per Organization/bucket and every Member's applicable delta/coverage/browse/recovery/held mix in each recorded round. Require each Member's consecutive starts, including across bucket edges, to be no more than 33 seconds apart, with a start within 33 seconds of each bucket boundary. The 33-second bound comes from the adopted 30-second period with ±3-second jitter; checking individual gaps avoids demanding exactly two starts in each minute despite that jitter. Require five offers per round; completed-round latency and existing successful-lane evidence remain separate. Missing cadence/lanes, wrong mixes, light buckets or absent connection coverage make browsing NOT EVALUATED. This proves concurrency at minute resolution for sends/opens/browsing, not within-bucket pacing; O5 retains individual timestamps. Three attempts per main/held200 and dedicated formal Linux conditions remain unchanged.

**#151 Q4 procedure correction (2026-11-15):** this supersedes the 99%/101% offered-work wording and aggregate 99% O5 floor above; neither is an adopted workload tolerance. Every whole-core offered component must reach its full rate × core-duration target: sends 200/s and resolve/create/renew 1/0.5/0.5 per second per mixed-load Organization, and first/deep browsing 50/s each, with whole-core first/deep totals differing by at most one (alternation remainder). Each bucket permits only an absolute one-offer deviation per component from rate × bucket duration: constant-arrival-rate spaces arrivals uniformly, opens repeat resolve/resolve/create/renew, and browsing alternates first/deep, so cutting a cycle at bucket boundaries can move one component offer. A bucket deficit must reconcile to the full whole-core target; sustained missing offers, including 2,970+2,970 or 2,970+3,030 browsing offers per minute, are NOT EVALUATED. O5 is judged solely from actual per-Member schedule evidence: all 1,000 Members cover the whole core with starts within 33 seconds of both core boundaries, consecutive gaps at most 33 seconds (adopted 30 s ±3 s jitter), and five offered lanes with the applicable held cohort in every round; no aggregate round-count percentage applies. Connection coverage, successful-lane evidence, completed-round latency, zero dropped-arrival/error rules, three attempts per scenario and formal Linux conditions remain unchanged. This is a procedure correction; no formal load or overhead measurement was performed.

**#151 instrumentation-overhead adopted procedure (2026-11-15): NOT EVALUATED.** This records the maintainer's adopted decision and supersedes the earlier “proposed alternative” wording; it is not a measurement result. The baseline is the same formal DM SHA plus the reviewed `load/pool-overhead-baseline.patch`, never the pre-DM tree. Patch SHA-256: `6b3d2641bfedfb895a4c89df1e14da3f1026437788628164507ffc6cc099e0a7` (generated against `cac03983a1d5c67d0fb47eef9182588d740facbc`). Only production pool counters/histograms, wait bookkeeping and the per-second reporter/log are disabled or removed. Every application checkout still traverses `database::acquire`/`begin`; SQLx acquisition, transaction construction, deadlines, errors, pool options/limits and DM processing are unchanged. Test-only statistics remain available; no instrumentation test is removed. The exact path/hunk allowlist and applicability test must pass, and the actual baseline diff must be reviewed before any measurement. No production switch or server-tree edit is introduced by this harness work.

Reproduce after review using the repository's pinned Node/Rust and the existing dedicated formal Linux app/DB/generator setup (same hardware, resource limits, release builds, Caddy HTTPS, RLS, pool 32/DB 64 and main fixture). Compute the patch digest with `shasum -a 256 load/pool-overhead-baseline.patch`, review `git apply --check` and the resulting diff on a detached checkout of the full formal SHA, then set `DM_FORMAL_REVIEWED_PATCH_SHA256` to that reviewed digest in the owned mode-0600 external runner config. Set `DM_FORMAL_SCENARIO=pool-overhead`, `DM_FORMAL_MODE=formal`, `DM_FORMAL_ATTEMPTS=3`, the full `DM_FORMAL_SHA`, the existing three SSH alias settings and a new external `DM_FORMAL_OUTPUT`. The candidate pool layout follows item 7 and is derived from the pinned build. Execute `node load/dms-formal-run.ts /absolute/private/overhead.env` only when formal measurement is authorized. The runner builds candidate and baseline release images from that SHA, verifies exact instrumentation-only hunks before building the baseline, and records the SHA, patch digest, pinned and actual build toolchains, runtime toolchains and image digests. It restores the identical stopped-DB fixture snapshot before each of six arms, in B/C, C/B, B/C order. Each arm has 300 s ramp, 300 s warm-up and a separate 300 s judged core with the identical full main mixed load (10,000 connections, 2,000 sends/s, opens, O5 and concurrent first/deep browsing); it retains raw evidence and sample counts. `DM_SECONDS=605` supplies 600 s of arrivals starting after the 300 s ramp; sockets remain through drain. Shortened low-rate p99 populations are disclosed and do not replace the full formal latency sample gates.

Judgment is fixed: report app mean CPU, peak server RSS and every request-class p95/p99, separately per arm and pair. For each metric, every pair's `100*(candidate/baseline-1)` and the arithmetic mean of its three pair regressions must each be <=10%; any miss is FAIL. Record baseline/candidate/regression min, max and absolute range, plus baseline percentage spread. Baseline `100*(max/min-1)>10%` makes that metric NOT EVALUATED for noise. Exactly 10% is allowed; finite positive baselines are required. Any missing/incomplete logs, <99% distinct one-second CPU/RSS coverage, missing candidate production pool_stats evidence, container restart/changed start time, errors/dropped arrivals, or differing hosts, resource limits, snapshot, generator configuration, offered work, toolchains, source SHA or image provenance makes the whole comparison NOT EVALUATED. The Q4 offered-work validator applies unchanged, including full component targets, one-offer bucket boundaries and per-Member O5 cadence. `overhead-comparison.json`, per-arm judgments and raw archives provide the comparison and reproduction evidence. Overall acceptance still requires this evidence and all other adopted gates. No remote execution or formal overhead measurement was performed here; no performance PASS is claimed.

**#151 instrumentation-overhead patch digest correction (2026-11-15):** Empty unified-diff context lines in `load/pool-overhead-baseline.patch` now omit their space marker so the containing repository diff has no trailing whitespace. The current patch SHA-256 is `a803ace6b4b4930d1db76d9712332878137842dfe037ee58b8696d732172e744`, superseding the digest recorded above. Applied source content and instrumentation-only scope are unchanged; the exact path/hunk applicability test remains required. No formal overhead measurement was performed; status remains NOT EVALUATED.

**Measurement environment change (maintainer, 2026-11-15):** no dedicated cloud environment is set up for formal pre-deploy acceptance. The #151 absolute budgets (10,000 connections, 2,000 sends/s, p95/p99, pool, CPU and memory), the reclamation/storage/VACUUM and backup/restore checks and the #196 cap confirmation move to #431: hourly-rented Linux servers after the first deploy, using the procedure above unchanged. Until then those budgets are NOT EVALUATED; the Mac preliminary results above remain reference only and are not a pass. Budgets, thresholds, attempt counts and sample minima are unchanged. The #426 instrumentation-overhead A/B (three alternating pairs, the approved 10% rules and validity conditions) runs on the developer Mac as a same-machine comparison instead of the formal Linux environment; its result is a relative comparison only.

**#151 / #426 Mac relative instrumentation-overhead procedure (2026-11-15): NOT EVALUATED.** Procedure only; no comparison result is recorded. The maintainer's environment change above permits the developer Apple Silicon Mac with Docker Desktop for this relative A/B. All three roles share the Mac's CPU, memory and Docker Desktop Linux VM; the generator competes with the app and DB. This is labelled **MAC-RELATIVE**, never FORMAL acceptance, an absolute-budget pass or a capacity claim. The dedicated Linux `main`/`held200` procedure and its budgets remain unchanged; local mode refuses both scenario names even in smoke mode. A separate `smoke` scenario is non-acceptance only.

Use the repository's pinned Node and locally available pinned PostgreSQL, Caddy and k6 images. Local execution uses owned process groups, bounded commands/copies, the same deadline cleanup reserve, signal cleanup, isolated role directories, run-labelled containers/volumes and retained private raw archives. It clones the requested full SHA from the local checkout, uses Docker release images, HTTPS with a private Caddy CA, RLS, pool 32 and DB 64, and restores the same stopped-DB main fixture before every comparison arm. Before execution, run `node load/dms-formal-run.ts <config> --prepare-image > image-pins.json`. Preparation builds online from detached local revisions and prints the verified revision and ID for each image. Set `DM_FORMAL_IMAGE_ID` from `candidate.imageId` and `DM_FORMAL_BASELINE_IMAGE_ID` from `baseline.imageId`. The run verifies the IDs and revision labels before seed and records each arm in `metadata.json`. Local runs never build or pull. Prepared images, base images, build cache and private scratch evidence survive cleanup.

Put `DM_FORMAL_TARGET=local`, `DM_FORMAL_SCENARIO=pool-overhead`, `DM_FORMAL_MODE=formal`, `DM_FORMAL_ATTEMPTS=3`, `DM_FORMAL_SHA=<full local source SHA>`, `DM_FORMAL_REVIEWED_PATCH_SHA256=<reviewed current patch digest>`, `DM_FORMAL_LOAD_SCALE=1/10` and a new external `DM_FORMAL_OUTPUT` in an owned mode-0600 external config. For both pilot and overhead runs, the candidate pool layout is derived from the pinned build per item 7. SSH aliases are unnecessary. The reviewed instrumentation-only patch gate is unchanged. Resource settings are optional `DM_FORMAL_APP_CPU`, `DM_FORMAL_APP_MEMORY`, `DM_FORMAL_DB_CPU`, `DM_FORMAL_DB_MEMORY`, `DM_FORMAL_GENERATOR_CPU`, `DM_FORMAL_GENERATOR_MEMORY`; defaults are app 2 CPUs/2g, DB 2 CPUs/4g and **each** of eleven generator containers 1 CPU/1g. Memory units are positive integer `m`/`g`. Requested limits and actual container limits are retained and must match across arms.

The one canonical rational scale, in `(0,1]`, uniformly multiplies total connections, sockets per Organization, sender count, sends/s, opens/s (resolve/create/renew 1/2, 1/4, 1/4) and browsing/s (first/deep 1/2 each). All ten mixed-load Organizations remain. Socket cohorts preserve 10% Guests, half quiet/half watching, the 0/50 held split and four equal ordinary-target lanes; all sender/peer pairs remain connected. Thus sockets per Organization must be divisible by twenty and senders even: `1/50` is the smallest supported scale; `1/100` is refused rather than rounding away a mix. At `1/10`, record 100 sockets and 20 senders per Organization, 1,000 sockets total, 20 sends/s per Organization (200 total), 0.2 opens/s per Organization (2 total; resolve/create/renew 0.1/0.05/0.05 per Organization), and 10 browsing requests/s (5 first + 5 deep). k6 uses integral arrivals over an exact time unit for fractional rates. O5 remains 30 s with ±3 s jitter, five offered lanes and unchanged limiter defaults. Factor and every derived target are retained in metadata and arm conditions; any scale mismatch invalidates the comparison. Q4 still requires each scaled whole-core component target, exact rational arithmetic, only ±1 offer per bucket and full reconciliation, connection coverage and each selected Member's O5 cadence. No percentage workload tolerance is introduced.

First reproduce a **candidate-only pilot**, separately from the comparison: add `DM_FORMAL_PILOT_SECONDS=30` and run `node load/dms-formal-run.ts /absolute/private/pilot.env --pilot`. Use a new output for each pilot. It uses 15 s ramp, 15 s warm-up and the configured 10–120 s diagnostic core; the pilot fixture retains ten Organizations and main pair cardinalities but only one historical Message per pair. `pilot.json` reports zero errors, zero dropped arrivals, complete evidence and `sustained`; incomplete evidence cannot establish zero outcomes. Prepare the candidate alone with `--prepare-image --pilot` and set `DM_FORMAL_IMAGE_ID`. The pilot-only `DM_FORMAL_PILOT_IMAGE` alias remains available. Pilot timing, fixture and outputs are never comparison evidence and cannot enter the six-arm judgment. Choose a sustainable scale from pilots; then remove all pilot settings and run `node load/dms-formal-run.ts /absolute/private/overhead.env` only when the comparison is authorized.

For the same-revision comparison, preparation applies the reviewed instrumentation patch to the baseline and records its digest on the image. For different revisions, set `DM_FORMAL_BASELINE_SHA` before preparation and retain it with the baseline ID. Both builds must use matching toolchain pins. The comparison uses B/C, C/B, B/C, the full main historical fixture and 300 s ramp + 300 s warm-up + 300 s judged core per arm. Every pair and the arithmetic mean must satisfy CPU, every request-class p95/p99 and RSS regressions ≤10% with exact integer comparisons. Baseline spread >10% makes that metric NOT EVALUATED. Missing/incomplete logs, insufficient one-second coverage, missing candidate pool_stats, restarts, errors, dropped arrivals or any differing condition invalidate the whole comparison. Pool_stats parsing and Q4 strictness are unchanged. Reduced populations are disclosed per class and do not satisfy formal sample minima. No full comparison or performance PASS is recorded by this procedure note.

## #160 log comparison: smoke validation (2026-11-15)

Functional validation only; no full comparison results or adoption conclusion exist. The DB-level harness compares the current counter/Message shape, thin `channel_events` (creations in `messages.seq`, changes on the same counter), and independent `channel_log` (all operations), with `ids` and immutable `snapshot` policies for both candidates. Every arm includes Organization-scoped keys, production Message/Topic/Reply indexes, `history_generation`, and original-send digest receipts. Current state replaces deleted bodies with tombstones; snapshot old-body retention is reported as a cost. Neither replay semantics nor deleted-body retention is adopted.

Commands from the repository root: `node load/log-compare/run.ts --help`; short functional smoke: `node load/log-compare/run.ts --smoke --out /private/tmp/i160-smoke`; full isolated comparison: `node load/log-compare/run.ts --full --out /private/tmp/i160-full --rates 50,250,1000 --seconds 30 --max-seconds 15 --clients 16 --rounds 3`. `--diagnose --out /private/tmp/i160-diagnose` selects only create-1-17 and mixed90-200-4000 at 50/250 ops/s, three alternating rounds of all five arms (60 fixed-rate samples, 30 minutes scheduled work; allow roughly 1–2 hours with setup/I/O); it skips maximum, replay and migration. Optional `--settle-fixture` runs VACUUM (FREEZE, ANALYZE) on fixture tables before the sample checkpoint, is off by default and records a different condition; FPI-excluded WAL spread is diagnostic only and never affects gates. Full runs are expected to take roughly 6–12 hours plus machine-dependent seeding/I/O time; do not run them alongside another measurement. The script uses the pinned PostgreSQL image from `load/compose.yml`, bundled pgbench/psql, a uniquely named container/volume, no published ports, deterministic fixtures, and explicit cleanup. Artifacts stay outside Git and record source SHA/dirty patch/file hashes, machine/Docker resources, image ID/digest, PostgreSQL settings, seed, independent seeded fixed-rate schedules, operation outcomes, transaction logs and actual accepted work. No new dependency or production migration is used.

Full conditions: 1 hot Channel and 200 Channels; 17-byte and maximum 4,000-scalar/16,000-byte bodies; creations with Replies/new Topics; 90/5/3/2 and 50/20/20/10 Create/Edit/Move/Delete, repeated edits and an eight-Message Reply-chain Move. Each fixed offered rate and unthrottled maximum step uses fresh identical seeds, at least three alternating rounds per arm. Fixed-rate work uses independently generated seeded Poisson deadlines and operation identities/mix, persistent psql client queues, and complete drain; scheduled = completed + failed + skipped + still-missing, and actual offers/mix must match the independent schedule and paired arms. Maximum steps remain completion-paced pgbench diagnostics, with no matched offered-load claim. Fixed latency includes host/psql transport; pgbench maximum latency excludes scheduling lag. An expected-effects ledger is written before state/log changes in the same transaction; successful operation identities are reconciled with driver completions, all replay-source positions (including creation_snapshots) and final state are checked against it. Every historical Delete is checked against later records and final state; full replay reduction carries state across pages. The oracle's WAL/storage and write costs are charged equally to every arm, so results are not comparable with earlier harness runs without it. Report transaction p50/p95/p99 and accepted ops/s, WAL and relation/index bytes per operation, and full raw plans/buffers/physical scan tuples for 50-entry recent/deep replay pages at 100k/1M logical positions across creation/mixed/deleted ranges. PG-cold pages restart PostgreSQL; filesystem/VM caches may remain warm (host-wide eviction would disturb other work). Backfill uses 1M baseline Messages and a blocking SHARE-lock cutover, with an observed concurrent candidate-aware writer lock wait; it does not establish an online migration strategy.

Gates are reported only and never relaxed: zero missing/out-of-order positions, resurrected deleted bodies, or retry/rollback position consumption; accepted throughput at least 90% and p95 at most 110% of baseline at the highest valid common sustainable offered rate; creation WAL and total storage at most 2× baseline. Every offered rate is reported. Errors, dropped/skipped offered work, latency-limit overruns, mismatched conditions, insufficient rounds, or spread `(max-min)/median > 10%` invalidate the comparison. A short smoke establishes no performance conclusion. Output is **MAC-RELATIVE**; absolute budgets are **NOT EVALUATED (#431)**. This synthetic owner-role DB harness excludes authentication/RLS/Unread/Mentions, end-to-end WebSocket replay and client migration; baseline mixed replay cannot recover changes because the current design has no durable mutation positions.

Condition 5 is **not validated**: history_generation use/rotation in replay/bootstrap, snapshot_expired and its projection-expiry watermark, an explicit bootstrap cursor, and mutation-operation idempotency (receipts, expected_version, conflicts/no-ops) are **not implemented**, and their DB costs are omitted. The retry-position probe covers original sends only. This DB-shape comparison cannot validate condition 5 or qualify adoption. Exploratory assumptions differ from the provisional design in docs/spec/realtime.md: incrementing per-Message versions rather than event-position versions; one position per Message in a Move (eight for the fixture chain) rather than one per chain operation; tombstone-inclusive Topic counts rather than nondeleted counts. Immutable snapshots retain historical bodies as an exploratory cost. No wire protocol, replay semantics or retention policy is decided here.

Validation on Node v26.13.0: type check and all 61 tests passed. The corrected short real-DB smoke (`node load/log-compare/run.ts --smoke --out /private/tmp/i160-smoke-fix`) completed 60 fixed-rate arms, 60 maximum steps, 15 replay fixtures and four migrations. All 139 correctness summaries had zero missing/resurrected/retry positions; all fixed-rate schedules balanced and matched paired actual offers/mix. Fault injections detected a deleted creation snapshot at position 500 and a historical Delete followed by revival in all five arms. All four fixed-rate performance comparisons were INVALID from spread over 10%; replay/migration summaries were invalid from insufficient smoke repetitions. Combined summary validity includes correctness and, for maximum steps, work acceptance/errors as well as spread. The historical-body metric covers candidate replay archives; the benchmark oracle separately retains expected bodies and is included in whole-schema storage/WAL. No owned containers/volumes remained. Raw artifacts/log: /private/tmp/i160-smoke-fix{,.log}; an earlier bounded attempt stopped on an operation-string collation mismatch, corrected by canonicalizing both identity arrays in JavaScript and covered by a new negative test. No full comparison was run.

## #160 log comparison: full run, INVALID (2026-11-16 JST)

**No comparison result; no design conclusion.** The full command above ran once at `1662d5d` (Apple Silicon Mac, Docker Desktop, PostgreSQL 18.6, nothing else running), 01:35–09:57 JST: 540 fixed-rate arms, 180 maximum steps, 90 replay fixtures, 12 migrations, exit 0. Output is **MAC-RELATIVE**; absolute budgets **NOT EVALUATED (#431)**.

- **Correctness.** All 540 fixed-rate correctness summaries had zero missing/out-of-order positions, resurrected bodies and retry positions.
- **Fixed-rate gates: 0 of 36 groups valid** (12 scenarios × 50/250/1000 offered). Invalidation reasons: `walPerOp` spread over 10% (112 arm-groups of 180; overall median spread 26%, maximum 574%), p95 spread (23), heap per op (15), storage per op (7), dropped work or unsustainable load at 1000/s (3: mixed50-1-17, mixed50-1-4000, mixed90-1-4000), tps spread (1). No scenario has a valid common sustainable rate, so the 90%/110%/2× gates are not evaluated. The 14 regressions flagged inside invalid groups are not evidence.
- **Other summaries.** Maximum-step spread valid 56 of 60 (invalid: baseline, events-ids, events-snapshot, log-snapshot in one scenario each); replay spread valid 3 of 30; migration spread valid for events-snapshot, log-ids, log-snapshot, invalid for events-ids (WAL 13%, blocking 13%).
- **Suspected cause, not verified.** WAL per op differs up to several-fold between rounds of the same arm and rate (for example 14,190 vs 45,695 bytes), which fits checkpoint or full-page-write timing rather than the arm. A harness change that isolates this (for example a checkpoint before each sample) is needed before a rerun; until then a rerun is expected to be invalid the same way. Isolated in the diagnose record below.
- **Limits.** One run; condition 5 and the spec differences in the smoke record still apply. Raw artifacts stay outside Git.

## #160 log comparison: WAL variance diagnose (2026-11-17 JST)

**Cause isolated; no comparison result, no design conclusion.** `node load/log-compare/run.ts --diagnose` ran at `13820c4` (PR #499) twice, without and with `--settle-fixture` (01:55–02:32, 02:32–03:08 JST), alone on the Apple M5 Mac, Docker 29.9.3, PostgreSQL 18.6 (`data_checksums=on`, `full_page_writes=on`, `wal_log_hints=off`), Node 26.13.1; 60 fixed-rate samples each (create-1-17 and mixed90-200-4000 at 50 and 250 ops/s, five arms, three rounds). Output is **MAC-RELATIVE**; absolute budgets **NOT EVALUATED (#431)**.

- **Cause.** No checkpoint completed in any sample; three unsettled mixed90-200-4000 250/s snapshot samples started a requested checkpoint (`XLOG/CHECKPOINT_REDO`), one of them with 21.3 KB/op hint-bit FPIs (`mixed90-200-4000-250-2-log-snapshot`). Otherwise, unsettled, every high-WAL round coincides with in-window autovacuum or autoanalyze of the freshly seeded fixture tables, and the excess is `Heap2/VISIBLE` full-page images (for example create-1-17 50/s round 1: baseline `walPerOp` +31,472 B/op over log-ids, of which 31,102 B/op `Heap2/VISIBLE` FPI). Hint-bit FPIs are under 1 KB/op in the other 119 samples. Which arm gets a high round follows timing, not the arm. Unsettled fixed-rate groups valid: 0 of 4.
- **Settled.** All four groups valid (`walPerOp` spread at most 2.2%, under 1% in 17 of 20 arm-groups) and the harness gates pass. Unsettled samples without in-window vacuum are 0–5.1% below the settled medians (within 2.5% in 15 of 17), so settling removes the pending fixture vacuum, not arm writes; in-window autovacuum still occurs. Whether settling hides an arm cost awaits maintainer review (#499).
- **Correctness.** Zero missing, resurrected and retry positions, errors and drops in all 120 samples.
- **Latency.** Settled p95 medians are 4.5–4.8 ms (create-1-17, spread 0.6–4.1%) and 17.2–17.7 ms (mixed90-200-4000, spread 0.02–0.34%), nearly equal across arms even where WAL differs 1.5× (unsettled create-1-17 50/s p95 spread 11–24%); it is measured on the host through `docker exec` psql, so it is a transport floor and DB-side differences are NOT EVALUATED.

| Settled medians: WAL B/op | baseline | events-ids | events-snapshot | log-ids | log-snapshot |
|---|---:|---:|---:|---:|---:|
| create-1-17 50/s | 14,261 | 14,249 | 14,927 | 14,530 | 14,920 |
| create-1-17 250/s | 5,190 | 5,197 | 5,835 | 5,434 | 5,854 |
| mixed90-200-4000 50/s | 56,576 | 56,788 | 78,144 | 57,922 | 77,618 |
| mixed90-200-4000 250/s | 42,511 | 42,703 | 63,466 | 43,051 | 61,708 |

- **Limits.** Two of 12 scenarios; no 1000/s, maximum, replay or migration; one run per condition; condition 5 and the smoke-record spec differences still apply. Raw artifacts stay outside Git.

## #160 log comparison: replay and migration reference (2026-11-17)

**Reference only; not evidence of a performance pass.** These values come from the INVALID full run (2026-11-16, `1662d5d`) above. They were used, with the settled diagnose WAL, as design input for the #160 decision (maintainer, 2026-11-17: independent `channel_log`, current-state reconciliation). Output is **MAC-RELATIVE**; absolute budgets **NOT EVALUATED (#431)**.

| 50-entry recent page, deleted range (mixed range within about 5%; median of 3; ms / shared buffers) | baseline | events-ids | log-ids |
|---|---|---|---|
| 100k positions, cold | 0.43 / 236 | 13 / 3,723 | 0.45 / 209 |
| 1M positions, cold | 0.57 / 235 | 118 / 34,126 | 0.66 / 209 |
| 1M positions, warm | 0.25 / 222 | 7.4 / 6,675 | 0.25 / 199 |

- **Replay.** Buffer counts were identical in all three rounds at 1M positions; at 100k, one of three rounds per candidate arm differed on recent pages (cold: events-ids 3,706 vs 3,723, log-ids 299 vs 209; warm similar). Timing spread exceeds the 10% rule. The events-ids page merges `messages_organization_id_channel_id_seq_key` with `channel_events`. At 1M positions its index scan returned 45 rows but read 33,808 buffers, because Edit/Move/Delete churn left dead versions in the recent range. log-ids reads the append-only log, then does 45 primary-key lookups. Pages not in the table: creation-only pages are about equal; deep mutated pages read 9–52% more buffers than baseline in both candidate arms (24–52% at 1M), all under 1 ms. Settled (vacuumed) replay was not measured.
- **Migration** (1M Messages, blocking SHARE-lock cutover, three rounds; WAL and storage within 0.1% for log-ids and the snapshot arms; events-ids spread 13%, invalid, see the full-run record):
  - log-ids: about 3.7 s of writer blocking, 455 MiB WAL, +153 MiB storage (+16.1%).
  - events-ids: about 40 ms.
  - snapshot arms: about 6.3 s of writer blocking, 830–838 MiB WAL, +545 MiB.

  This is not an online-migration claim.
- **Unevaluated, handed to #515, #141, #287 and #431.** This covers:
  - #515: 1000/s and maximum steps; 10 of 12 write scenarios; DB-side latency; settled replay; condition 5 costs; RLS, Unread, Mention and WebSocket paths;
  - #141: per-chain Move positions;
  - #287: Edit/Delete costs;
  - #431: absolute budgets.

  The list and its owners are in #515.

## #426 Mac relative instrumentation overhead: attempts, NOT EVALUATED (2026-11-16 JST)

**No comparison result.** Procedure as in the #151 / #426 Mac relative record above, at `1662d5d`, patch SHA-256 `a803ace6…e744`, scales tried largest first (1/10, 1/25, 1/50), 30 s pilots, then three B/C, C/B, B/C pairs at the largest sustained scale.

- **Attempts 1–3 (01:34, 09:57, 10:14): infrastructure failure in build.** The runner script's `umask 077` made the cloned source mode 0600; the local offline build (`--network=none`) then missed the cached `npm ci` layer and failed to resolve the npm registry. A networked warm build before attempt 3 did not help, since the cache was present and only the file mode differed. Runner fault, not a harness or app result. Fixed by `umask 022` after creating the private output directory.
- **Attempt 4 pilots (10:16–10:34).** 1/10 not sustained: 0 errors, 3 dropped arrivals, incomplete offered-work evidence, generator restarted or missing. 1/25 sustained.
- **Attempt 4 comparison at 1/25 (10:34–11:12): infrastructure failure in seed.** Seeding, fixture checks and probes finished at 11:02; the fixture-histogram query then ended at the harness's 600 s `psql` timeout (exit 128) on the 10-Organization, 5,000,000-Messages-per-Organization fixture. No arm ran.
- **Next.** A reviewed harness change for the seed-phase timeout on the Mac is needed before the comparison can run. CPU 10%, p95/p99, RSS, spread and missing-evidence rules are unchanged.
- **Attempt 5 (2026-11-17 03:08 JST, `65fc9b3`): infrastructure failure in build after 4 s; no pilot ran.** The local base-image check passed (the harness inspects pins by digest). The offline legacy build (`--network=none`) missed the build cache from Step 3 of the new `wasm` stage and failed at Step 5 (`rustup target add wasm32-unknown-unknown`) with a DNS failure downloading `rust-std-1.99.1-wasm32-unknown-unknown`. The earlier 1/10 pilot at 00:36 the same night (`d1f58b6`) failed on the stage-alias base-image check fixed by #502. Environment/harness fault, not an app result; the comparison stays NOT EVALUATED until the offline build has a complete cache for every stage (or a reviewed harness change).

## Unread candidate bounds (#355, 2026-11-16 JST)

Adds Organization/Member/revision bounds to the visible list's manager-grant lookup and materializes unread Topic candidates once in the count statement. RLS policies, authorization, `access_rows_sql()`, `member_access`, indexes and the #356 Topic seq bound are unchanged. Baseline: production SQL at `1662d5d`. Full record (conditions, method, per-round medians, plan findings, validation): moved to #355 as a comment.

Method: the actual `channels::visible_list` SQL and `messages::unread::LIST_COUNTS_SQL`, prepared as `fukulow_app` (NOBYPASSRLS, JIT off as in the app pool), each in `REPEATABLE READ READ ONLY` with transaction-local context, on `load/hot-plans/seed.sql` (Org A Member 2, 50 visible Channels, hot Channel 100,000 Messages). Forced Custom/Generic and Auto; three B/A A/B B/A rounds, median of 5 `EXPLAIN (ANALYZE, BUFFERS)` samples each; before/after rows matched exactly. Apple M5 Mac, Docker, PostgreSQL 18.6, shared host.

| Query | Mode | Before → after ms | Change | Root shared hits | Key scan |
|---|---|---:|---:|---|---|
| visible list | Custom | 0.177 → 0.069 | −61.0% | 101 → 37 | manager grants filtered 5,000 → 10 |
| visible list | Generic | 0.179 → 0.128 | −28.5% | 101 → 37 | same |
| visible list | Auto | 0.178 → 0.117 | −34.3% | 101 → 37 | same |
| counts | Custom | 5.115 → 3.486 | −31.8% | 3,707 → 502 | Topic tuples examined 100,000 → 2,000 |
| counts | Generic | 4.539 → 3.271 | −27.9% | 3,707 → 550 | same |
| counts | Auto | 5.477 → 3.677 | −32.9% | 3,707 → 550 | same |

- **Evidence strength.** Round medians overlap, so the percentages are observed, not isolated causal estimates. The scan and buffer reductions are stable in every sample.
- **Unchanged cost.** The Topic Message scan (`messages_topic_seq`, seq still in Filter) is unchanged; restoring that bound is #356.
- **Limits.** One synthetic fixture with no accepted Mentions, warm plans, no concurrent send load or Linux run. Not a performance acceptance (#431).

## Bounded fan-out candidates (#354, 2026-11-16 JST)

Bounds Organization/Member candidate work in `access_rows` and one-statement `member_access`; RLS policies, permission predicates and context helpers are unchanged. Baseline: production SQL at `1662d5d`. Full record (conditions, per-node row/Index Cond audit, loaded-host rounds, rejected `member_access_in` point version): [#354 comment](https://github.com/tkakkie/fukulow/issues/354#issuecomment-6896824496).

Method: `node load/hot-plans/fanout.ts <container> <database> <out>` exports the real Rust builders through the ignored `export_fanout_plan_sql` test and runs them as `fukulow_app` (NOBYPASSRLS) on `load/hot-plans/seed.sql` (11,000 Members, 5,000 grants, 248,000 Messages). `EXPLAIN (ANALYZE, BUFFERS)`, forced Custom/Generic plans. The table records B/A A/B B/A rounds: each arm discarded one warm-up pass and kept **5 measured passes**; each reported time is the median of the three arm medians (15 retained samples per side, not a pooled 15-sample median). Raw plans and summaries: `target/rls354/pair{5,6,7}-{before,after}/`, `target/rls354/final-comparison.json`. Apple M5 Mac, Docker, PostgreSQL 18.6; host load 6–9. The current harness records HEAD/dirty state and SQL hashes, discards one warm-up pass, and collects **15 measured passes per invocation**; the table has not been remeasured with that method.

| Query / candidates | Custom ms before → after | Generic ms before → after | Shared hits Custom; Generic |
|---|---:|---:|---:|
| `access_rows`, single statement / 1,000 | 5.424 → 2.960 | 296.334 → 2.561 | 972 → 7,003; 845 → 5,004 |
| `access_rows`, snapshot chunk / 1,000 | 5.283 → 3.000 | 2.932 → 2.518 | 229 → 7,000; 5,702 → 5,004 |
| `access_rows`, snapshot tail / 24 | 0.178 → 0.192 | 0.183 → 0.237 | 124 → 124; 124 → 124 |
| `member_access`, single statement / 1,024 | 2.305 → 1.995 | 84.613 → 1.981 | 2,308 → 5,160; 2,308 → 5,160 |
| `member_access_in`, unchanged / 1,024 | 1.543 → 1.539 | 1.654 → 1.684 | 2,181 → 2,181; 3,119 → 3,119 |

- **Removed work.** Generic plans no longer reject 499,500 Member and 5,000,000 grant join pairs (`access_rows`) or 1,047,552 pairs (`member_access`); Members and grants are now index-bounded per candidate.
- **Tradeoff.** Point probes raise shared-buffer hits. The 24-row tail was already bounded.
- **Limits.** Shared Mac, warm cache, no DMs in the timing fixture, no Linux or concurrent send-load run. The Generic pathology fix is clear; no stable Custom-latency improvement is claimed. Not a performance acceptance (#431).

## Proxy comparison harness (#469 part 3) — results pending

Moved from `docs/measurements.md`: Send workloads use one publishing Member and burst/refill raised to 1,000,000. See `load/proxy-compare.ts`.

Method fixed by the approved #469 plan; this section records no comparison results. Dispatch `proxy-measure.yml` with `preset=full` and `scenarios=1,2,3,4,5,6`. Each scenario runs in its own GitHub-hosted `ubuntu-latest` job (one job cannot hold all scenarios within 6 h); both proxies run sequentially on that runner using one app image, PostgreSQL 18.6, and a fresh database per run (per step for connections). Each scenario discards one warm-up per proxy, then measures five runs each in alternating ABBA blocks: C N N C, N C C N, C N. The default proxy remains Caddy pending maintainer review.

Harness fixes after full run 43844208337 (all inconclusive; approved on #469 2026-11-17): (A) sockets are spread over separate Accounts, never more than 32 per Account (#196 A `per_account`, unchanged): socket i belongs to Account ⌊i/32⌋, each Account has one Account Session, Account 0 is the Owner and the rest are invited Members of the same Organization; before measuring, every Account's Organization membership and read access to each Channel its sockets subscribe to are checked. 1,000/5,000/10,000 sockets use 32/157/313 Accounts; the same count and allocation apply to both proxies and are recorded per run in `summary.json` `conditions`. (B) every record run has a hard deadline (k6 setup + scenario + teardown limits plus 600 s for Compose; first display 1,800 s + 600 s); on expiry the run gets SIGTERM, SIGKILL for its whole process group after 180 s, then removal of its Compose project's containers, network and volumes and its named k6 container, and is recorded invalid with the reason; job limits are 90/240/355 min for smoke/preflight/full (smoke needs room for the fixed 2,580 s first-display bound), and a run whose budget plus grace would end later than the job limit minus 600 s is not started and is recorded invalid (`conditions[].skipped`), so a scenario whose runs exceed the job is inconclusive rather than cancelled midway. (C) `preset=preflight` runs one full-size discarded warm-up per proxy per scenario, stops at the first invalid run or a ladder whose first step fails, and is never counted among the five measured runs.

Harness fixes after preflight 43913061872 (approved on #469 2026-11-17; criteria, run counts, load conditions, pool size, connect rate and socket limit unchanged): (D) the generator runs the expanded `make load` recipe directly, so k6's own exit code reaches the harness; `make` had turned k6's exit 99 (failed thresholds) into 2, so a connection or delivery limit was recorded as a harness error. (E) every proxy run keeps app-side aggregates from the app's existing structured events for the window from generator start until k6 starts closing its sockets (`LOAD_PROGRESS`; later Session revocation closes are teardown) (`load/app-evidence.ts`): `pool_stats` max in use, min idle, max waiting, acquire outcome deltas (including `acquire_timeout`) and waits over 1 s; `database_failure` counts by kind; server-sent WebSocket close counts by code with first/last time and per-second counts; sockets opened, peak opened per second and peak concurrent; app HTTP 5xx count; panic count (the panic line has no timestamp, so it is counted over the whole app log); counts of other WARN/ERROR app events by event name. It also keeps the proxy's own log line counts by level in that window (nginx error log at warn and above, Caddy JSON logs; never the message). No raw app log, route, Account, credential or Message body is retained or uploaded. The evidence is incomplete, never inferred, when the log cannot be read, `pool_stats` does not start at sequence 1 or has a gap (rotation or restart), no sample lies within 2 s of each window edge, or an app event line, close code or failure kind cannot be read. (F) the failed step that ends a scenario 1 ladder is attributed: app when the app sent at least as many 1011 closes as the client saw (cause database when `database_failure` or a pool failure is present, otherwise not identified); proxy only when complete app evidence shows no app-side failure (no server-sent close including 1001, database or pool failure, HTTP 5xx, panic or other app warning) and the proxy logged at least one error-level line in the window (absent app events alone are not proxy evidence); otherwise unknown (missing or incomplete evidence, more client 1011 than app 1011, app failures no client 1011 ties to the failure, or no failure logged on either side). A connections comparison with any valid run whose limit is app or unknown is inconclusive, never pass or fail, and records each passed step as a lower bound for the proxy (`lowerBounds` in `summary.json`); per-step client close counts and app evidence are kept in `runs[].steps`. Scenario 2 steps keep the same app evidence for reference only; its judgment is unchanged, and long steps can exceed the app's 30 MB log rotation, which marks their evidence incomplete. Event times are the app container's clock against the host window: the same kernel clock on the Linux gate runner; a local Docker VM can drift.

Reproduce locally: `LOAD_APP_IMAGE=fukulow-469-app PROXY_PRESET=smoke PROXY_SCENARIOS=3,5 PROXY_RESULT_DIR=/private/tmp/fukulow-proxy-smoke node load/proxy-compare.ts`. Build that image from the checkout first, install the locked `load` and `web` packages and Playwright Chromium. `full` uses the fixed plan; `smoke` uses four sockets (two per Account), five sends/s for three seconds, two/four-connection steps, two/four sends/s delivered-send steps (two Channels × two subscribers) and one navigation per first-display cell. It retains the #345 dataset, viewport and throttle profile. Smoke defaults to one discarded warm-up and one measured run per proxy; `PROXY_RUNS` can increase smoke repetitions, `PROXY_CONNECTION_STEPS` can change smoke connection sizes. Smoke and non-Linux runs are validation only, never gate evidence. Select scenarios with `PROXY_SCENARIOS`; selecting 6 expands to 2–4.

The measurement override guards every textual replacement of `deploy/Caddyfile` and `deploy/nginx.conf`; drift fails closed. Only ACME issuance is replaced by one shared ECDSA P-256 leaf/key from a disposable CA generated with OpenSSL outside the checkout. nginx retains its production entrypoint, module/package checks and unprivileged master. Routing, Host/SNI checks, headers, compression and timeouts remain as shipped. Both apps receive the same measurement-only send burst/refill of 1,000,000 so the production per-Member 1 send/s limiter does not cap the fixed offered loads; values are recorded. The generator joins the disposable network and uses the proxy's `fukulow.test` alias over HTTPS/WSS, with `K6_INSECURE_SKIP_TLS_VERIFY=true` recorded. `GODEBUG=http2client=0` holds k6 REST to HTTP/1.1; actual k6 responses assert HTTP/1.1, TLS 1.3 and AES-128-GCM and record the negotiated tuple. Each run probes both HTTP/1.1-only and h2-offering TLS clients from that network and records protocol, cipher and ALPN; Probes offer only TLS 1.3 / TLS_AES_128_GCM_SHA256 to hold client TLS conditions fixed; TLS 1.3 and matching ciphers are required. Browser h2 on Caddy and HTTP/1.1 on nginx remain the shipped difference. Chromium trusts the leaf SPKI; untimed first-display provisioning uses the private app port, while every timed navigation and its API/WebSocket traffic uses the selected TLS proxy.

Scenarios: (1) highest fully subscribed connection step (1k, 2k, 4k, 6k, 8k, 10k), held 60 s without sends or unexpected closes; (2) highest passing delivered-send step at 50, 100, 200, 400, 800 offered sends/s (`load/scenario.ts`, interval 20 ms, 1/2/4/8/16 sends per batch), 30 s each, four Channels with 50 subscribed sockets each; a step passes only if every offered send is accepted and delivered to every subscriber of its Channel within a 15 s drain with no unexpected close, gap or HTTP failure, and the generator offered at least 95% of the step rate (below that, or without rate evidence, the run is invalid even when k6 exits 99); the first failing step ends the run, and per-step published/delivered/missing counts and delivery latency are retained (this replaces the #309 `many` HTTP-only throughput, which has no subscribers); (3) send-to-delivery and send HTTP p95/p99 at 1,000 sockets, 50 sends/s, 60 s; (4) #195 app restart and full-jitter recovery at 5,000 sockets, recording all-subscriptions-recovered ms; (5) #345 Timeline Visible p50/p95 for `/` and direct Channel URL, cold/warm cache, unthrottled/CDP-throttled, original dataset and 10 navigations per cell after 12 database-cache warm-ups; (6) sampled proxy CPU/memory mean/peak during 2–4. Resources span the generator lifetime including provisioning/drain/teardown; CPU is percent of one core and short peaks can be missed. k6 generator CPU is always recorded; peak at or above 90% invalidates scenarios 1–2. First-display generator CPU/RSS uses host `ps`, summing runner/browser descendants (lifetime-average CPU, recorded separately from Docker samples).

Raw structured artifacts and machine-readable `summary.json` stay outside Git; output directories must be new or empty to prevent stale evidence. Summary reports each proxy's `(max-min)/median` spread before judgment. Detection is descriptive: disjoint five-run ranges are a “difference”, touching/overlapping ranges “no difference detected”, and neither alone decides the gate. Non-inferiority is confirmed run-for-run (criteria revised before measuring, approved by the maintainer on #469 2026-11-16): latency/first display pass only when both spreads are at most 5% and every nginx run is at most 1.05 × every Caddy run (nginx max ≤ 1.05 × Caddy min); connections/throughput pass only when every nginx run reaches at least every Caddy run's step (nginx min ≥ Caddy max), with no spread limit because steps are discrete. Fail requires every nginx run beyond the margin (nginx min > 1.05 × Caddy max, or nginx max < Caddy min); everything between, including latency spread above 5%, missing metrics, fewer than five valid runs or invalid TLS/generator-bound runs, is inconclusive and never passes. Reconnect time and proxy CPU/memory are recorded for reference only and never decide pass or fail. Every scenario 2 step, including one where k6 exits 99, must show an offered rate of at least 95% of the step rate; a lower or missing offered rate makes the run inconclusive, never a proxy capacity limit. Shared-runner noise and the co-located generator limit inference; these are modest comparison gates, not capacity claims. Actions uploads only allowlisted JSON metrics with three-day retention, never keys or container logs; disposable TLS files and stacks are removed.

## Web Rust/wasm sync core evaluation (#466, 2026-11-16 JST)

- Decision (maintainer on #466, 2026-11-16): PR #484 merge approved after the first-display re-measurement at `d2fc5ea`. Accepted, not met: throttled cold Timeline +0.45 s (first visit on a slow link; the blank-screen regression is fixed), improved in #486 (not a merge condition); the four unthrottled cells stay INCONCLUSIVE after 9 rounds (at most +21 ms), not counted as met. `step()`, sustained 100 msg/s, bulk receipt and steady memory are minor misses (not met), tracked in #487 (typed deltas), #488 (JS merge) and #489 (memory); wasm-opt #490 (tool not approved). Rust/wasm is the default. `SYNC_CORE=ts` is retained for one sprint (#467).
- Compared builds: B = `main` (`4659869`, TS protocol), W = PR #484 (`117e75a`, `SYNC_CORE=wasm` default), R = PR #484 (`117e75a`, `SYNC_CORE=ts` rollback). Images `fukulow-466:{main,wasm,ts}` built once before timing. First display was re-measured with W and R at `d2fc5ea` (startup change only; the sync and memory rows below are `117e75a`, whose sync core code is unchanged).
- Conditions: Apple M5 (`Mac17,2`), 10 CPUs, 32 GiB, macOS 27.0.1 arm64; Docker Desktop 29.9.3 (10 CPUs / 7.748 GiB VM), PostgreSQL 18.6, Caddy 2.11.9, nginx 1.31.8 + acme 0.4.1; Rust 1.99.1, wasm-bindgen 0.2.130, Playwright 1.65.0 Chromium. Node 26.8.1 for every arm (the pinned 26.13.1 was not installed on this Mac; all arms share the runtime). Five interleaved rounds (B/W/R cyclic Latin square), first display then sync, no competing jobs, AC power (checked before and after every arm), no thermal limit recorded, load average 1.07–3.66. Output is **MAC-RELATIVE**.
- Reproduce:
  - Gates: `cargo test --locked && npm --prefix web run check && npm --prefix web test && SYNC_CORE=ts npm --prefix web test && CHECK_COMPOSE_ACCEPTANCE=1 node scripts/check-compose-security.ts`
  - First display: `FIRST_PAINT_IMAGE=fukulow-466:<arm> FIRST_PAINT_RUNS=5 node web/scripts/first-paint.ts` per arm and round (5 interleaved rounds)
  - Sync step, sustained, bulk receipt, memory: `node --expose-gc web/scripts/measure-wasm-core.ts --core wasm|ts|main-ts --out <dir> --round <n>`, then `--aggregate --out <dir>` (B runs the same script in a `main` worktree)

### Required gates

| Gate | Evidence | Status |
|---|---|---|
| Functional equivalence (#464, controller, E2E) | `117e75a` CI 16/16 (client-core wasm tests, web check/test incl. 4 seeded traces > 6,000 steps comparing wasm with `protocol.ts`), e2e workflow, Compose E2E workflow (Caddy and nginx acceptance) | PASS |
| Real-time contract C1–C10 | protocol, controller and E2E suites above on `SYNC_CORE=wasm` | PASS |
| Data integrity (no loss/dup/reorder, catch-up) | 212,902 per-step and 527 completion assertions per arm per round, all rounds | PASS |
| Security (CSP `wasm-unsafe-eval`, MIME, immutable cache) | local `CHECK_COMPOSE_ACCEPTANCE=1` on the W image, both proxies; headers below | PASS |
| Rollback (`SYNC_CORE=ts` build, tests, baseline parity) | CI `SYNC_CORE=ts` build/test, no wasm asset in R; R within every target vs B below | PASS |

### Bundle size and proxy transfer

| Asset | Build | Raw (B) | gzip -9 (B) | zstd -19 (B) | Brotli -11 (B) | Caddy encoding / transfer (B) | nginx encoding / transfer (B) | Target | Status |
|---|---|---:|---:|---:|---:|---|---|---|---|
| `fukulow_client_core_bg-*.wasm` | W | 424,938 | 123,217 | 102,735 | 95,913 | zstd / 121,552 | gzip / 146,531 | Brotli <= 102,400 B | MET |
| `sync-wasm-*.js` | W | 4,176 | 1,728 | 1,717 | 1,550 | zstd / 1,847 | gzip / 1,845 | recorded | — |
| `index-*.js` | B | 331,151 | 95,529 | 85,264 | 81,404 | — | — | recorded | — |
| `index-*.js` | W | 321,103 | 93,108 | 83,146 | 79,384 | zstd / 98,752 | gzip / 116,674 | recorded | — |
| `index-*.js` | R | 331,829 | 95,888 | 85,576 | 81,724 | — | — | recorded | — |

Raw/compressed sizes are the host build; transfers are the W image (its wasm is 424,339 B raw). Both proxies send `application/wasm` and `public, max-age=31536000, immutable`. Before the size tuning (12b8c9e) the wasm was 676,822 / 172,157 gzip / 132,701 Brotli.

### First display (#345 conditions, re-measured at `d2fc5ea`, 45 runs/cell across 9 interleaved rounds, median of round p50 / p95 ms)

Re-run 2026-11-16 21:35–23:00 JST after the startup fix (shell mounts while the core loads; sync starts after it). Same plan, conditions, runner and criteria; images `fukulow-466:{wasm,ts}` rebuilt at `d2fc5ea`, B unchanged. Five rounds left INCONCLUSIVE cells, so the pre-committed extension to 9 rounds ran. Load average 1.10–2.70, AC power on every arm. One R arm (round 6, first cell) hit the runner's 60 s Timeline timeout; its log is kept and the arm was rerun whole in the same order position. The 9-round table uses the aggregator's evaluation and seeds (its combined check needs as many sync rounds, which stay at 5).

| Cell | B (`main`) p50 / p95 | W (`wasm`) p50 / p95 (change vs B) | R (`ts`) p50 / p95 (change vs B) | Target | Status |
|---|---:|---:|---:|---|---|
| `/` unthrottled cold (FCP; Timeline) | FCP 52.0/52.0; TL 406.5/413.2 | FCP 52.0/52.0 (+0.0%); TL 427.3/432.6 (+5.2%) | FCP 52.0/52.0 (+0.0%); TL 405.0/413.1 (+0.5%) | <= +5.0% | INCONCLUSIVE |
| `/` unthrottled warm (FCP; Timeline) | FCP 48.0/48.0; TL 401.3/406.8 | FCP 48.0/48.0 (+0.0%); TL 406.2/426.0 (+1.4%) | FCP 48.0/52.0 (+0.0%); TL 399.6/406.5 (+1.0%) | <= +5.0% | INCONCLUSIVE |
| `/o/:org/c/:channel` unthrottled cold (FCP; Timeline) | FCP 52.0/52.0; TL 426.6/452.4 | FCP 52.0/52.0 (+0.0%); TL 429.8/433.9 (-3.0%) | FCP 52.0/52.0 (+0.0%); TL 426.4/470.3 (-0.4%) | <= +5.0% | INCONCLUSIVE |
| `/o/:org/c/:channel` unthrottled warm (FCP; Timeline) | FCP 48.0/48.0; TL 424.4/428.3 | FCP 48.0/48.0 (+0.0%); TL 426.2/429.5 (-0.1%) | FCP 48.0/48.0 (+0.0%); TL 422.9/427.5 (-0.3%) | <= +5.0% | INCONCLUSIVE |
| `/` throttled cold (FCP; Timeline) | FCP 952.0/960.0; TL 2792.7/2806.7 | FCP 944.0/960.0 (+0.0%); TL 3246.1/3260.3 (+16.4%) | FCP 952.0/964.0 (+0.4%); TL 2799.9/2808.2 (+0.1%) | <= +5.0% | MISSED |
| `/` throttled warm (FCP; Timeline) | FCP 232.0/244.0; TL 2082.7/2095.4 | FCP 236.0/244.0 (+0.0%); TL 2090.3/2102.2 (+0.3%) | FCP 236.0/244.0 (+0.0%); TL 2073.8/2089.9 (-0.2%) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled cold (FCP; Timeline) | FCP 952.0/964.0; TL 2787.6/2803.7 | FCP 952.0/964.0 (+0.0%); TL 3245.2/3261.8 (+16.2%) | FCP 956.0/968.0 (+0.4%); TL 2779.9/2801.9 (-0.1%) | <= +5.0% | MISSED |
| `/o/:org/c/:channel` throttled warm (FCP; Timeline) | FCP 236.0/244.0; TL 2080.6/2088.7 | FCP 236.0/244.0 (+0.0%); TL 2082.2/2094.1 (+0.1%) | FCP 236.0/236.0 (+0.0%); TL 2076.4/2082.4 (-0.3%) | <= +5.0% | MET |

INCONCLUSIVE causes (paired round deltas, 95% CI): `/` unthrottled cold Timeline p50 +5.1% [+3.6, +6.2] and p95 +5.2% [-2.9, +6.0] (+19–21 ms); the other three unthrottled cells have medians -0.1% to +1.4% but a CI straddling +5% or B spread above 10% (single slow rounds), FCP difference 0 ms.

Waterfall (round 1, `/` cold, p50 ms, B → W): throttled JS end 910.6 → 909.7, app mount 932.6 → 929.4, FCP 956 → 952, first API request 927 → 925, Organization check end 1,254 → 1,255, wasm end — → 1,698, Channel list request start 1,260 → 1,709, Timeline 2,793 → 3,246; unthrottled mount 39.4 → 39.3, wasm end — → 41.0, Timeline 406 → 430. The shell and the REST Organization check no longer wait; the session (Channel list, Members, socket) starts when the core is ready.

Earlier first display at `117e75a` (5 rounds, shell waited for the core; throttled cold FCP 952 → 1,728 ms): moved to #466 (https://github.com/tkakkie/fukulow/issues/466#issuecomment-6918560096), superseded by this re-measurement.

### Sync processing and memory (5 interleaved rounds, median of round percentiles [min–max])


| Metric | Workload | B (`main`) | W (`wasm`) (change vs B) | R (`ts`) (change vs B) | Target | Status |
|---|---|---:|---:|---:|---|---|
| `step()` (µs) | Grid + 6,000-step trace p50 / p95 / p99 | 4.83 [4.79–5.04] / 27.75 [27.04–28.04] / 34.63 [33.54–37.96] | 36.54 [36.13–37.17] (+656.1%) / 474.42 [472.04–476.75] (+1601.9%) / 1146.50 [1144.50–1148.63] (+3205.4%) | 4.92 [4.88–5.08] (+1.7%) / 24.50 [24.00–25.21] (-11.3%) / 35.04 [34.25–37.13] (+0.6%) | p50, p95 <= +10%; p99 investigated above +25% | MISSED; p99 INVESTIGATE |
| Sustained latency (ms) | 100 msg/s × 60 s across 8 Channels, p50 / p95 / p99 | 0.59 [0.59–0.61] / 1.39 [1.36–1.40] / 1.78 [1.73–1.87] | 0.78 [0.76–1.01] / 1.78 [1.73–2.09] (+27.6%, CI [+24.7%, +48.8%]) / 2.29 [2.25–2.69] (queue 0) | 0.61 [0.59–0.61] / 1.40 [1.37–1.41] (+0.6%, CI [-1.1%, +1.2%]) / 1.79 [1.71–1.86] | p95 <= +10%, queue 0 | MISSED |
| Max sustainable rate (msg/s) | 10 s stepped arrival windows | 8000 [8000–8000] | 8000 [8000–8000] | 8000 [8000–8000] | >= 500 msg/s | MET |
| Bulk receipt (ms) | 8×50, 2×200 history; 250, 1000 catch-up p50 / p95 | history_8x50: 0.25/0.27; history_2x200: 0.14/0.15; catchup_250: 0.17/0.19; catchup_1000: 1.09/1.23 | history_8x50: 3.74/3.78 (+1337.3%); history_2x200: 3.40/3.45 (+2271.7%); catchup_250: 2.36/2.39 (+1167.2%); catchup_1000: 9.69/9.85 (+703.7%) | history_8x50: 0.19/0.20 (-25.6%); history_2x200: 0.12/0.13 (-8.9%); catchup_250: 0.16/0.17 (-9.1%); catchup_1000: 1.02/1.07 (-12.3%) | <= +10% | MISSED |
| Steady memory (MiB) | Post-GC heap + wasm linear (2.5k–10k msg) | 11.34 [11.34–11.34] | 14.88 [14.88–14.88] (wasm: 1664 KiB) (+31.3%, CI [+31.2%, +31.3%]) | 11.37 [11.37–11.37] (+0.3%, CI [+0.3%, +0.3%]) | <= +10% | MISSED |
| Peak memory (MiB) | Pre-GC peak heap + wasm linear | 46.31 [46.26–46.36] | 39.26 [39.19–48.05] (wasm: 26 pages) (-15.2%, CI [-15.3%, +3.6%]) | 44.27 [44.25–44.31] (-4.3%, CI [-4.5%, -4.2%]) | <= +20% | MET |
| Memory growth slope | OLS slope over 2.5k–10k msg (B/msg); wasm pages added | -37.02 [-38.17–-37.01] B/msg; +0 pages | 3.04 [3.02–3.35] B/msg; +0 pages | 1.06 [1.02–2.22] B/msg; +0 pages | <= +64 B/msg; +0 pages | PASS |

Per class (round 3, µs, B → W): stream append p50 2.5–4.8 → 58–60; duplicate 2.4–6.2 → 10–12; send + ACK 3.0–7.0 → 26–55; history 50 p50 20–28 → 349–470; mixed trace p99 64 → 1,208.

- Missed targets, user impact, and improvement options (cause from exploratory profiling, not part of the formal run):
  - First display, throttled cold (after the fix, `d2fc5ea`): FCP equal to B (no blank-screen delay); Timeline +0.45 s (2,793 → 3,246 ms, +16%), MISSED. A first visit on a 1.6 Mbps link shows the shell at the same time as B, and the Messages about 0.45 s later; cached visits are within +0.3%. Cause: the 121,552 B wasm (Caddy zstd) needs ~0.61 s at 200 KB/s; ~0.15 s of it overlaps the Organization check, the rest delays the session. Starting the Channel list before the core is ready would only share the saturated link, so only fewer bytes help: Brotli precompression (#486, −25.6 KB ≈ −0.13 s, still above +5%) and wasm-opt (#490). A `<link rel=preload>` was tried and dropped: it competed with the entry JS (exploratory FCP ~1,456 ms).
  - First display, unthrottled (after the fix): FCP equal; `/` cold Timeline +19–21 ms (+5.1–5.2%, INCONCLUSIVE after 9 rounds), other cells −3.0% to +1.4%.
  - Minor misses accepted on #466 (not met), the four items below; follow-ups #487–#489.
  - `step()`: append ~59 µs vs 2.5–4.8 µs, p99 1.15 ms vs 35 µs. Natively `Core::step` takes 1.6–2.2 µs while the whole `WasmCore::step` takes 18–27 µs: about 90% is building the JSON delta (`serde_json::Value` trees, linear body interning, session on every step). In the browser the wasm call is ~37 µs of ~58 µs; `JSON.parse`, body expansion and the view merge add ~20 µs. Options: serialise typed deltas directly, op-based message deltas, Map lookups in the JS merge. A JS/wasm boundary keeps a fixed cost (the no-op duplicate path is 10–12 µs), so +10% of TS is unlikely to be reachable by optimisation alone.
  - Sustained 100 msg/s: p95 +0.39 ms (1.39 → 1.78 ms), queue 0, max rate 8,000 msg/s. Small; follows from `step()`.
  - Bulk receipt: 1,000-message catch-up 9.7 ms vs 1.1 ms; history pages 3.4–3.7 ms vs 0.14–0.25 ms. Under one frame; follows from `step()`.
  - Steady memory: +3.5 MiB (11.34 → 14.88 MiB): 1.6 MiB wasm linear memory (state held in Rust as well as the JS view) and ~1.9 MiB JS heap (cause not confirmed). No growth (slope 3 B/msg, 0 pages).
- Limits: single developer Mac (`MAC-RELATIVE`), loopback Docker network, synthetic deterministic message bodies, single browser/Node runtime, Node 26.8.1 instead of the pinned 26.13.1. Raw artifacts outside Git: `/private/tmp/fukulow-466-artifacts`.

## Precompressed web asset transfer (#486, 2026-11-17 JST)

Decision evidence: use build-time Brotli-11 sidecars and app negotiation; disable proxy compression so clients declining Brotli receive identity bytes. No dependency added: Node's built-in zlib generates sidecars in Vite's `writeBundle` hook, including public files and HTML but excluding private `.vite` metadata. The hook also runs in Docker's `npm run build --ignore-scripts` path.

Conditions: `41248ff1cb1b538010311b643031d8623f0ccbc1` plus the #486 patch, one `docker build -t fk486-app .` (image `sha256:a0ba689775b185c832558d915b9599b23adaf820c3bc2aeca9501e38dfda6f20`). Mac17,2 / 10 CPUs / 32 GiB, macOS 27.0.1; Docker 29.9.3 / 10 CPUs / 19.53 GiB VM. Pinned image toolchains: Rust 1.99.1, wasm-bindgen 0.2.130, Node 26.13.1; Caddy 2.11.9 and nginx 1.31.8 from `compose.yml`. Host orchestration used Node 26.8.1. These bytes describe this image, not the older #466 bundle or the slightly different host-generated wasm.

Method: `node /private/tmp/fk486-transfer.ts` used disposable `fk486-transfer` Compose stacks, the same image for both arms/proxies, private loopback HTTPS ports, no deployment `.env`, and a disposable static certificate (`curl -k`). Baseline proxy configs came from `git show 41248ff:deploy/Caddyfile` and `git show 41248ff:deploy/nginx.conf`; only ACME certificate issuance was replaced with static TLS. Baseline `Accept-Encoding: gzip, zstd` made the app send identity bytes and exercised the previous proxies' runtime compression (the previous app likewise had no Brotli negotiation). Candidate configs came from the working tree; requests offered `gzip, deflate, br, zstd`. Count raw response-body bytes with curl decompression disabled, excluding HTTP headers/TLS framing. The same candidate assets are used before/after to isolate compression, with no second image build. Raw results and the ad-hoc runner remain outside Git at `/private/tmp/fk486-transfer.jsonl` and `/private/tmp/fk486-transfer.ts`.

| Asset (image basename) | Raw / identity (B) | Brotli-11 (B) | Caddy before (zstd B) | Caddy after (br B) | nginx before (gzip B) | nginx after (br B) |
|---|---:|---:|---:|---:|---:|---:|
| `fukulow_client_core_bg-nm1B4dGL.wasm` | 463,332 | 103,813 | 131,573 | 103,813 | 159,174 | 103,813 |
| `index-BUWRK4KV.js` | 326,393 | 80,479 | 100,111 | 80,479 | 118,611 | 80,479 |
| `index-D-cae5yN.css` | 34,285 | 4,825 | 6,401 | 4,825 | 7,216 | 4,825 |

Wasm body bytes fall 21.1% against Caddy zstd and 34.8% against nginx gzip on these identical inputs. Both candidate proxies sent exactly the Brotli body, with `Content-Encoding: br`, `Vary: Accept-Encoding`, original MIME (`application/wasm` for wasm) and immutable caching. `scripts/asset-compression.ts` recursively discovers the emitted HTML/JS references, checks HTML, favicon, main JS/CSS, glue and wasm, and compares a single Brotli decode byte-for-byte against identity. Missing/empty headers, gzip/zstd-only, `br;q=0` and explicit refusal overriding a wildcard all return the full raw identity body; positive q-values and wildcard acceptance return Brotli. HTML remains `no-cache`.

Reproduce the candidate checks with `CHECK_COMPOSE_PROJECT=fukulow-security-486 CHECK_COMPOSE_IMAGE=fk486-app CHECK_COMPOSE_ACCEPTANCE=1 node scripts/check-compose-security.ts` after the single image build. This uses the unchanged Pebble ACME fixture and adds browser acceptance to both production proxy profiles. Limit: a deterministic body-size comparison on the developer Mac, with static TLS for the before/after measurement; it measures neither first-display latency nor production capacity. The existing #466 102,400 B host-build wasm target is not re-evaluated here; this newer image's Brotli wasm is 103,813 B.

## #196 B before/after: method

Run `PATH=/Users/tomoya/.local/share/mise/installs/node/26.13.1/bin:$PATH node load/pool-before-after.ts --out /private/tmp/fukulow-196b-overnight` from the repository root, alone on the same Mac. This evaluates **whole PR #388, not the acquire timeout alone**: B `956f91e`, A `7e3762a`, release images built once each, fresh database per run, three B/A, A/B, B/A pairs per scenario. Both scenarios use `THROUGHPUT_SCENARIO=many` equivalent (200 public Channels, no subscribers), 250/500/1,000/2,000 offered sends/s for 60 s each, 10 s request timeout, 11 s drains; 4,000 distinct Members round robin and Channels by iteration modulo 200. At the maximum, 2,000/4,000 = 0.5 sends/s per Member (one every 2 s), below unchanged burst 10/refill 1/s. Scenarios: sends only; sends plus 500 ordinary Channel-list reads/s and 20 correct sign-ins/s during each step. Both add a second-Organization reader at 2/s continuously, including drains. Authentication holds pool connections during password verification in these commits; the mixed scenario adds contention that short send transactions alone may not sustain. Disposable SQL fixtures copy one genuine password hash and seed distinct Members/sessions; the isolated app alone trusts rotating synthetic sign-in IPs. No server patch or limiter override is applied.

Artifacts record commits, immutable image IDs, machine/settings/harness hashes; per step and run, offers, attempts, accepted/success rate, successful-request p95/p99, separate 429/503/other HTTP errors/client timeouts/transport failures/drops, other-Organization attempts/successes/errors/p95, and 1 s app CPU/RSS plus app-role `pg_stat_activity` connections (including idle; active separately). Any drops, offers below the existing 95% delivery-harness tolerance, send 429s or incomplete evidence invalidate a step. Above B's saturation, report only. Where B succeeds ≥99%, A must also reach ≥99%, lose at most 1 percentage point per pair, and have success p95 and p99 ≤1.10× B; in the mixed scenario this applies to sends, Channel-list reads and sign-ins alike, and a step where B saturates any of them never passes; the other Organization must succeed 100% in both arms during that step (maintainer, 2026-11-17); its whole-run result including drains is recorded, not judged. Success latency is k6 `http_req_duration` (fractional ms, excluding connection setup). A failed resource sample invalidates only the step it falls in; a sample skipped while the previous one runs counts through the 2.5 s maximum sample gap. Fewer than three valid, applicable pairs or missing evidence is NOT EVALUATED; nothing invalid/unmeasured passes. `load/pool-before-after-report.ts <directory>` regenerates judgement. Neither arm has #426 pool instrumentation: both map SQLx pool errors to HTTP 500 / `ErrorBody.error="internal error"`, logging `database operation failed: pool timed out while waiting for an open connection` for `PoolTimedOut`. Exact observed log events are retained by emission step only; absent request attribution and late/background/cancelled work mean per-request pool timeout counts are **NOT EVALUATED**, never inferred from 503/500. The 10 s client timeout means B's 30 s acquire timeout itself cannot be observed directly. Mac-relative only; `--smoke` runs B alone at 50/s for 10 s and cannot enter comparison judgement.

## #196 B before/after: results (2026-11-17 JST, Mac)

**Whole PR #388, not the acquire timeout alone; Mac-relative only. Overall: not a pass.** Method as in the section above, harness at `ee36849` (PR #503), run 03:08–04:09 JST alone on the developer Mac (Apple M5, 10 CPUs, 32 GiB, Docker Desktop 29.9.3 VM 19.5 GiB), Node 26.13.1, k6 `grafana/k6:1.8.2`. B `956f91e` image `sha256:8f40122e…1d6c`, A `7e3762a` image `sha256:1cf73846…9acd`. Runner record complete (12 runs, no missing results, no cleanup errors); judgement regenerated with `load/pool-before-after-report.ts`. Raw artifacts outside Git.

| Scenario | Step (sends/s) | Pair 1 (B/A) | Pair 2 (A/B) | Pair 3 (B/A) | Step result |
|---|---:|---|---|---|---|
| send | 250 | FAIL (latency) | PASS | FAIL (latency) | **FAIL** |
| send | 500 | PASS | PASS | PASS | **PASS** |
| send | 1,000 | PASS | PASS | PASS | **PASS** |
| send | 2,000 | NOT EVALUATED (B 120,002 attempts > 120,001 bound) | PASS | PASS | **NOT EVALUATED** |
| mixed | 250 | PASS | PASS | PASS | **PASS** |
| mixed | 500, 1,000, 2,000 | NOT EVALUATED | NOT EVALUATED | NOT EVALUATED | **NOT EVALUATED** (target load not generated) |

- **send 250 FAIL.** Every arm 15,001/15,001 sends (100%), other Organization 120/120. Success p95 (ms) B/A: pair 1 1.66/1.93 (1.16×), pair 2 1.73/1.82, pair 3 1.92/1.94; p99 pair 3 3.16/4.05 (1.28×). B's own p95 spread across pairs is 1.66–1.92 ms (16%); the fixed criteria have no noise rule, so the FAIL stands.
- **send 500/1,000.** 100% in every arm; A p95/p99 within 1.10× of B in every pair (p95 1.25–1.64 ms). 2,000/s: 100% everywhere, pairs 2 and 3 pass; pair 1 is invalid by the fixed upper attempt bound (one extra arrival), so fewer than three valid pairs.
- **mixed 250 PASS.** Sends, Channel-list reads and sign-ins 100% in every arm (sign-in p95 13.9–14.8 ms); all within 1.10×.
- **mixed ≥500 not generated.** At 500/s app CPU averaged ~95% in both arms and k6 dropped 1,100–1,400 send arrivals (p95 ~1–1.5 s). At 1,000 and 2,000/s both arms collapsed (sends ~1,000–1,600 accepted of ~36,000–40,000, mostly 503 and client timeouts; sign-ins 36–54% accepted). Report-only observations there: B's other-Organization reader stayed 100% in every step, while A's had 120/121 in pair 1 at 1,000/s and 110/121, 114/120 and 113/120 at 2,000/s; A's Channel-list reads had 1,500–2,000 other HTTP errors at 2,000/s, B had none.
- **Pool acquire timeouts: NOT EVALUATED** (no request attribution). Observed `pool timed out` log events by emission step: A mixed 1,000/s 16 / 134 / 28 and 2,000/s 6,208 / 5,954 / 6,464 (pairs 1–3); B none in any run; none in the send scenario. The 10 s client timeout means B's 30 s acquire timeout itself cannot be observed directly.
- **Limits.** One Mac with all roles shared; sub-2 ms latencies at low steps; no production hardware. #196 stays open.

## #196 B before/after after PR #511: results (2026-11-17 JST, Mac)

**B `956f91e` (PR #388 base) vs A `fa1790b` (`main` after PR #511): the whole diff, not the #511 fix alone. Mac-relative only. Overall: not a pass (FAIL).**

**Method and conditions.**
- Method as in "#196 B before/after: method", criteria unchanged; arms approved by the maintainer on 2026-11-17.
- Run 10:18–11:19 JST, alone on the same developer Mac and setup as the previous run (Apple M5, 10 CPUs, 32 GiB, Docker Desktop 29.9.3), Node 26.13.1.
- Command: `node load/pool-before-after.ts --out <dir>` at harness `ee36849` (PR #503). Two local edits were applied (the A commit and the scope string), retained as `harness.patch` (sha256 `1ca41986…`).
- A includes the 65 commits after `7e3762a`, which was the previous run's A.
- The per-second latency and `pg_stat_statements` extras were not added.
- Images: B `sha256:9cc380ec…4092`, A `sha256:cdecab3e…d5a2`; k6 `grafana/k6:1.8.2`.
- Runner record complete: 12 runs, no cleanup errors. Raw artifacts are outside Git.

| Scenario | Step (sends/s) | Pair 1 (B/A) | Pair 2 (A/B) | Pair 3 (B/A) | Step result |
|---|---:|---|---|---|---|
| send | 250 | FAIL (latency) | FAIL (latency) | FAIL (latency) | **FAIL** |
| send | 500 | FAIL (latency) | FAIL (latency) | FAIL (latency) | **FAIL** |
| send | 1,000 | NOT EVALUATED (target load not generated) | FAIL (latency) | FAIL (latency) | **NOT EVALUATED** |
| send | 2,000 | NOT EVALUATED | NOT EVALUATED | FAIL (latency) | **NOT EVALUATED** |
| mixed | 250 | NOT EVALUATED (missing continuous other-Organization evidence) | same | same | **NOT EVALUATED** |
| mixed | 500, 1,000, 2,000 | NOT EVALUATED | NOT EVALUATED | NOT EVALUATED | **NOT EVALUATED** |

- **send 250/s.** Every arm accepted all 15,000–15,001 attempted sends (100%). The other Organization was 120/120 in every arm. Success p95/p99 (ms), B vs A:

  | Pair | B | A |
  |---|---|---|
  | 1 | 2.69/4.29 | 4.89/14.72 |
  | 2 | 2.11/3.70 | 12.13/18.71 |
  | 3 | 2.26/3.97 | 6.30/6.89 |

  At 500/s, every arm was 100%. A's p95 was 1.75–3.76 ms; B's was 1.32–1.69 ms.
- **mixed 250/s.** NOT EVALUATED never passes (method).
  - **B, every pair:**
    - sends, Channel-list reads and sign-ins: 100%;
    - p95: sends 5.3–13 ms, reads 11–20 ms, sign-ins 28–43 ms;
    - other Organization: 120/120, p95 2.6–8.2 ms;
    - mean active DB connections: 2.9–4.9.
  - **A, every pair** (report only):
    - sends: 19.3–20.6% (about 6,300 × 503 and 4,000 client timeouts per run);
    - sign-ins: 33.4–34.3% (about 780 × 503);
    - reads: all accepted, but p95 2.8–3.1 s;
    - other Organization: 120/120 within the step, but p95 2.7–3.1 s;
    - mean active DB connections: 13–14;
    - no other HTTP errors (statuses other than 2xx/429/503).

  A's success rates are far below the ≥99% that would apply. A's send and read lanes also dropped arrivals (sends about 2,000; reads 5,656–7,484 per run).
- **Other Organization, whole run including drains (recorded, not judged).**
  - mixed, A: 541/562, 556/562 and 535/563. A dropped 6–7 arrivals per run and had 6–28 other HTTP errors.
  - mixed, B: 569/569, 569/569 and 568/568.
  - A's step reader at mixed 1,000/s: 109/116, 112/115 and 107/116.
  - A's step reader at mixed 2,000/s: 106/120, 117/120 and 101/120.
  - B stayed 100% in every step. In the send scenario, both arms were 100%.
- **mixed at 500, 1,000 and 2,000/s.** Both arms saturate:
  - B's sends: 9.0–27.2%;
  - A's sends: 0.94–3.2%.

  A also had other HTTP errors (not 429/503; status not recorded), excluding the reader: 550–4,912 per run at 1,000/s and 1,392–6,662 at 2,000/s. B had none.
- **Pool acquire timeouts: NOT EVALUATED** (no request attribution). Observed `pool timed out` log events: 0 in every run and step. The 10 s client timeout means B's 30 s acquire timeout itself cannot be observed directly.
- **Comparison with the previous run (reference only, not an improvement rate).** In this run, A's mixed 250/s read p95 was about 160–240× B's in the same pair (2.8–3.1 s vs 11–20 ms). The previous run's A `7e3762a` passed mixed 250/s (100% everywhere). That points to the range `7e3762a..fa1790b`. This is not verified, and the mechanism is not identified (#519).
- **Limits.**
  - One Mac with all roles shared.
  - No production hardware.
  - A is the whole diff since PR #388's base.

  #196 stays open.

## Authoritative Reply count SQL plans (#409, 2026-11-17)

Reproduce with `DATABASE_URL` set to a throwaway PostgreSQL owner connection: `cargo test --locked -p fukulow-server --lib reply_count_query_plans -- --ignored --nocapture --test-threads=1`. The committed probe is `server/src/messages/tests/replies/counts/plans.rs`; it executes the production `COUNTS_SQL` in `server/src/messages/replies/counts.rs`. No new index or counter column. Fixture: 100,000 Messages, 2,000 Topics, one Channel; 100 distinct roots with 10 Replies each and one root with 10,000 Replies; W=100,000. Counts and returned anchor cardinalities are checked before each plan.

Conditions: arm64 Mac17,2, 10 CPUs/32 GiB, Docker 29.9.3, PostgreSQL 18.6, Rust 1.99.1, shared host. `fukulow_sqlx_test_app` is the restricted app test role with production grants/policies; NOSUPERUSER/NOBYPASSRLS and active Message RLS are asserted. Each mode uses an Organization-scoped REPEATABLE READ READ ONLY transaction, JIT off, and actual `PREPARE` / `EXPLAIN (ANALYZE, BUFFERS) EXECUTE` with forced custom/generic plans. `VACUUM (ANALYZE)` follows seeding; a correctness read warms each shape. One retained SQL plan per shape/mode; no other test or build from this worktree ran during the samples. Other sessions were not isolated.

| Shape | Plan mode | Planning / execution ms | Top-level shared buffer hits |
|---|---|---:|---:|
| 100 ids, 100 roots × 10 Replies | Custom | 0.825 / 4.387 | 627 |
| 100 ids, 100 roots × 10 Replies | Generic | 0.853 / 2.201 | 632 |
| One root, 10,000 Replies | Custom | 0.435 / 4.790 | 174 |
| One root, 10,000 Replies | Generic | 0.039 / 5.384 | 174 |

Plans materialize bounded anchors, deduplicate roots, aggregate once per root with an Index Only Scan on `messages_reply_chain_seq`, then join back to anchors and sort by requested id. Batch aggregates perform 100 index-only scans × 10 rows; the long chain performs one × 10,000. All Reply aggregate scans have Heap Fetches: 0 (301 shared hits for the batch, 170 for the long chain); no Seq Scan on `messages` or disk read appears. Anchors use `messages_pkey` (custom batch) or `messages_org_channel_id_key` (other cases), with heap access for root metadata. The generic plans retain `$1`–`$4` in their predicates.

These warm SQL-only samples exclude HTTP/authentication, watermark admission/barrier, pool acquisition and concurrent writes; they do not establish p95 or production capacity. Formal load verification of the provisional 100-id p95 <=50 ms and extreme-chain p95 <=200 ms targets remains open. No heavy load was run.

Later HTTP evidence: see "Reply count HTTP p95 verification" below (#409, 2026-11-17).

### Reply count HTTP p95 verification (#409, 2026-11-18 JST)

Formal run 4 at clean `d3a9b28`, 2026-11-18 01:05–01:16 JST, exited 0; elapsed 664.882 s (11 min 4.882 s), including setup/cleanup. Reproduce from the worktree root with pinned Node 26.13.1 and Docker: `mise exec node@26.13.1 -- node load/reply-counts-run.ts --formal --out /private/tmp/fk409p-formal4-409` (use a new external directory). The preceding pilot is `/private/tmp/fk409p-pilot7-409`; it is not acceptance evidence. Raw artifacts stay outside Git: results, metadata/source hashes, image IDs/build log, settings/migration checksums, samples, plans and resource/cleanup records.

Run 1 at `8b0b593` (`/private/tmp/fk409p-formal-409`) is voided: closed-loop, below the 152/s rate floor; NOT EVALUATED, with no accepted latency results.

Run 2 at `0847c59` (`/private/tmp/fk409p-formal2-409`) is superseded: closed-loop and noncompliant with #57; its historical values do not establish acceptance.

Initial open-loop stage at `9b15d21`: one request per 6.25 ms (160/s). Both pilots, `/private/tmp/fk409p-pilot3-409` and `/private/tmp/fk409p-pilot4-409`, were NOT EVALUATED after missed deadlines; their retained results record maximum start lags of 31.466 and 11.071 ms respectively.

Run 3 at `d52f00d` (`/private/tmp/fk409p-formal3-409`) used four requests per 25 ms (160/s) and is voided: normal-1 had a request start 27.618 ms late against a 25 ms tick, giving the whole formal run NOT EVALUATED. Recomputed from results.json, the other five repeats had per-repeat maximum start lags of 15.544, 20.386, 17.774, 23.452 and 24.339 ms (about 15–24 ms). An unretained bare-timer and GC diagnostic observed maximum timer lag of 2–5.5 ms and GC pauses under 5 ms; it has no retained artifact. Host scheduling stalls are an inference on this shared host, not an established cause.

After NOT EVALUATED results, the validity tolerance was widened twice: 6.25 → 25 → 100 ms ticks, ending at 16 requests per 100 ms, still 160/s, following the `load/scheduler.ts` tick model (250 ms default). Lag stays inside scheduled-start latency throughout; widening the tolerance does not subtract it.

Post-run code: commits after `d3a9b28` refactor the dispatch for testability without changing timing semantics. The retained measurement remains run 4 at `d3a9b28`; no measurement was re-run for this refactor.

Run 4 conditions: one developer Mac, Apple M5, 10 CPUs/32 GiB, Darwin 27.0.0 arm64; Node 26.13.1, Docker 29.9.3 (10 CPUs, 20,965,158,912 bytes allocated), no other containers running. Locked Dockerfile release build; app image `sha256:ad36d08f2ca681092b5809789bdf4e51e8043e70500305c9d34d4bd7370a5f89`, PostgreSQL 18.6 pinned to `sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42`; production role/pool/settings. Host process snapshots are retained; this is not a dedicated production host.

Fixture: seed 409, fresh database per shape/repeat, one Organization/public Channel and cookie-authenticated Account Session. Normal has 25,000 roots with 0–6 Replies each (74,997 Replies; 99,997 Messages); descendants reply to the preceding Reply. Each batch has 100 distinct ids resolving to 100 roots, 78.5708% roots/21.4292% descendants across the 10,000 modeled samples (214,292 descendant anchors out of 1,000,000). Extreme shapes add a 10,000- or 100,000-Reply chain (109,998 / 199,998 Messages); each 100-id batch includes its root, 49 descendants and 50 normal anchors; those normal anchors are 77.7136% roots/22.2864% descendants (111,432 descendants out of 500,000 across the 10,000 modeled samples, for either long shape). The 10,000 shape follows `web/src/replies-navigation.test.ts`; 100,000 is additional 10× stress, not a supported-size ceiling. Bodies are 120/132 bytes with fixed timestamps; no Topics, writes, subscribers, proxy or TLS.

Method: loopback HTTP POST through production authorization/watermark and restricted `fukulow_app` RLS. Open-loop fixed-rate arrivals: request k uses deterministic batch(scenario, k), dispatched 16 per 100 ms tick at start + floor(k/16) × 100 ms (nominal 160 batches/s; the load/scheduler.ts tick model from #57, whose default interval is 250 ms), without awaiting earlier responses. Deadlines never shift; a start 100 ms or more late records a missed deadline and stops dispatch, with no catch-up burst. Track start-lag p99/max and peak in-flight. Exceeding 256 in-flight aborts as FAIL: this allows 1.6 s of arrivals, well beyond either p95 target, while bounding overload resource use. Three fresh-database repeats per shape in rotated order. After VACUUM ANALYZE, restart database/app; observe one first request before warm-up or EXPLAIN. Shared buffers start empty but host/VM filesystem caches remain. Then 100 sequential warm-ups and 10,000 measured requests per repeat. Every response checks status, no-store, watermark, anchor/root identities and exact counts. Primary latency runs from scheduled start through full body consumption (including generator lag, HTTP/auth/pool/barrier/query/transfer and possible connection setup); send-to-full-body latency is a secondary diagnostic. Oracle validation is excluded. Nearest-rank percentiles are per repeat; ranges are min–max across repeats, never pooled. First requests are separate, outside warmed percentiles and p95 judgement. Cleanup removes and verifies the run's app image on success, failure and interrupt, alongside owned containers/network/volume.

Run 4 results: ranges across three repeats per shape; times are ms. Each repeat has 10,000 measured successes; errors include measured, first-request and warm-up request/validation errors. All nine repeats completed, with zero cleanup errors.

| Shape | Repeats / measured successes | Scheduled-start p50 / p95 / p99 / max | Send-based p95 (diagnostic) | First request | Start-lag p99 / max | Peak in-flight | Missed deadlines / errors | Fixed p95 target | Verdict; worst-repeat margin |
|---|---|---|---|---|---|---|---|---|---|
| Normal, 100 ids | 3 / 30,000 | 19.445–19.714 / 27.508–28.282 / 31.551–35.431 / 41.000–143.193 | 23.097–24.765 | 6.107–6.830 | 7.923–9.343 / 11.034–19.053 | 16–28 | 0 / 0 | <=50 ms | PASS; 21.718 ms |
| 10,000-Reply chain, 100 ids | 3 / 30,000 | 20.288–21.558 / 29.456–30.185 / 34.630–37.961 / 41.616–133.722 | 24.831–25.968 | 6.312–7.200 | 7.573–9.648 / 11.372–16.441 | 16–29 | 0 / 0 | <=200 ms | PASS; 169.815 ms |
| 100,000-Reply chain, 100 ids | 3 / 30,000 | 25.920–26.179 / 33.788–34.142 / 38.363–46.787 / 98.545–139.022 | 29.489–29.791 | 14.141–15.571 | 8.908–8.946 / 11.205–12.173 | 16–31 | 0 / 0 | <=200 ms | PASS; 165.858 ms |

Judgement: **PASS for all three shapes**. All three repeats must have 10,000 measured successes and scheduled-start p95 <=50 ms for normal or <=200 ms for either long shape. A missed deadline stops dispatch and the runner throws, making the whole formal run NOT EVALUATED, even with a low p95. Attribution to the generator is an inference on this shared host. Exceeding the in-flight cap is FAIL and takes precedence. In scenario judgement, missed deadlines are checked before errors: an error followed by a stall gives NOT EVALUATED, never PASS. Without a missed deadline, request/validation errors, including first-request/warm-up errors, give FAIL; scheduled-start p95 over target gives FAIL. Pilot, incomplete or missing evidence cannot PASS. Targets and exact API counts are unchanged. The reason scheduled-start p95 (about 28–34 ms) is higher than in closed-loop run 2 is not established: send-based p95 is also about 23–30 ms, and peak in-flight was 16 in five of nine repeats. No target was relaxed. Recomputed from run 4 results.json, maximum outliers of 98.508–143.193 ms occur in six of nine repeats; the other three peaked at 41.000, 41.616 and 42.334 ms. These are tail observations outside the p95 judgement.

Run 4 SQL evidence: all `*-plans.json` files capture representative plans for production `COUNTS_SQL`, using sample 0's batch in a separate psql session after HTTP sampling, via `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)`, Organization-scoped REPEATABLE READ READ ONLY, `SET LOCAL ROLE fukulow_app`; NOSUPERUSER/NOBYPASSRLS and active Message RLS are asserted. Forced custom/generic and auto plans retain bounded materialized anchors, deduplicated roots, one aggregate per root, a join back to anchors and a final sort. Anchor Index Scans use `messages_pkey` (custom) or `messages_org_channel_id_key` (generic/auto); every Reply aggregate uses `messages_reply_chain_seq` Index Only Scan. Normal executes 100 aggregate loops; either long shape executes 51, counting its long chain once. Auto records five custom/three generic executions in every repeat. These are not the plans executed by the HTTP connections; forced custom and generic modes bound that plan choice. This retains the SQL-only plan structure above with the new mixed-anchor fixture.

Across all three modes/repeats, top-level execution shared hits are normal 674–691, long10000 702–714 and long100000 2,208–2,219; Reply index-only shared hits are respectively 301, 320 and 1,820. All Reply scans have Heap Fetches: 0; all plans have zero shared reads and no Message Seq Scan. Zero heap fetches relies on VACUUM making every page all-visible and on this fixture fitting in shared_buffers. Under concurrent writes, index-only scans may fetch heap pages; that case is not measured. SQL execution time ranges are respectively 0.301–0.837, 1.205–2.259 and 10.067–13.268 ms; these are separate warm plan observations, not HTTP percentiles.

Limits: single developer Mac, loopback, synthetic static data and a warm cache; this is not production-host evidence or a production capacity/latency guarantee. First-request observations retain filesystem caches and do not represent cold disk. Concurrent writes, real-time fan-out, proxy/TLS and external network effects are outside this measurement. Representative plans use sample 0 in a separate psql session, not the HTTP connections' actual plans. Zero heap fetches depends on all-visible pages after VACUUM and the fixture fitting shared_buffers; concurrent writes may require heap fetches.

## Watermark subscription admission investigation (#478, 2026-11-17 JST)

Classification: every reproduced subscription 1011 was a one-second watermark admission rejection under load; no product race or non-admission 1011 was found. Historical CI failures lack attribution. The maintainer chose to separate deterministic delivery contracts from the 512-subscription wall-clock capacity check; production limits, deadlines, pool sizes and Close mapping remain unchanged.

Evidence: Rust 1.99.1 debug tests, PostgreSQL 18.6, disposable databases, 20 application connections, 32 Channels and at most 32 concurrent handshakes on the shared Mac during other workers' builds/tests. Half the sockets targeted 1, 4 or 32 popular Channels, half spread across all 32. Across 31 valid matrix runs (64/512 sockets, zero/40 ms extra watermark service), all 4,617 subscription closes matched admission rejections: 207 Channel, 4,410 global; 4,324 at the first watermark and 293 at confirmation. Five handshake setup timeouts were excluded. Separate 512-socket/four-popular-Channel baseline repetitions passed 1/20 without injected delay and 0/20 with 40 ms extra service; all 4,586 and 8,044 respective closes matched admission rejection. These are diagnostic baseline results, not a production-capacity comparison.

Mechanism: admission shares one absolute one-second deadline across four per-Channel slots and eight global slots. Expiry returns Io(WouldBlock) before SQL; both WebSocket watermark callers map it to 1011. Accepting 512 subscriptions requires 1,024 watermark transactions, each holding its permits through pool acquisition, BEGIN, barrier, sequence read and COMMIT. A loaded runner need not finish this burst within the admission budget; spreading Channels cannot remove the global bottleneck.

Contract split: 512 simultaneous authenticated sockets across 32 Channels (half concentrated on four) must all reach ready and receive canonical live Messages. The per-Delivery hook retains both FIFO limits while holding admission expiry. Holding only that expiry is insufficient: the 10 s watermark work deadline includes admission waiting, so a correct queue on a loaded runner can still 1011 (capacity, not contract). Fixed Tokio time freezes notification, helper read, work, pool/session/write and heartbeat timers. A blocking watchdog inhibits auto-advance while letting the runtime park; its five-minute wall-clock bound detects hangs only and its sender drops on success/panic. PostgreSQL safety timeouts and error assertions stay active. Handshakes queue behind 32 permits. A paused-time unit test checks caps/handoffs; the real-expiry integration test asserts exact initial/confirmation caller and Channel/global rejection sequences, no confirmation after initial rejection, and delivery after release. This proves delivery after admission, not wall-clock burst capacity.

Dedicated timer coverage (existing tests): notification deadline — `messages::delivery::tests::notification_timeout_signals_and_releases_capacity`; watermark work deadline — `realtime::tests::commit::unresolved_commit_subscription_timeout_closes_and_later_reconnect_recovers`; session expiry — `realtime::tests::session_expiry_closes_idle_and_replaying_sockets`; pool acquire — `database::pool::tests::configured_pool_bounds_acquisition_and_sets_every_new_connection`; heartbeat — `realtime::tests::lifecycle::missing_pong_disconnects_idle_websocket` and `answering_pings_keeps_websocket_and_live_delivery_healthy`. All five categories have dedicated tests.

Load harness outcome: proposal only, tracked in #530. The light CI scenario in load/scenario.ts assumes every socket subscribes before publishing. Public Close frames cannot distinguish admission from other 1011 paths; authoritative watermark_channel/watermark_global counts are cumulative server aggregates emitted every 60 seconds. A small client-only scenario would mislabel internal errors as admission rejections. Proposed follow-up: load/subscriptions.ts reuses seed.ts, opens all sockets before a subscription barrier and never retries; inputs are socket count (default 512), Channel count (32), popular Channels (4), concentrated share (50%), handshake concurrency and outcome timeout. Extend load/record.ts to capture aggregate deltas bracketing the burst on an isolated stack, waiting for a post-burst aggregate. Report accepted subscriptions, Channel/global admission rejections, other Close codes, unattributed 1011, upgrade failures, incomplete sockets and actual subscription launch span in JSON, with no capacity threshold or pass/fail claim; refuse attribution when telemetry coverage is incomplete. Provision enough Accounts for the production 32-socket Account cap. Keep this manual and outside CI; retain production limits and record host/server/database/generator resources and competing load.

## Unread Topic-count seq index bound under RLS (#356, 2026-11-17 JST)

Comparison: B is `LIST_COUNTS_SQL` at main `4fa2ba0` (includes #355/PR #448); A adds the persisted/fallback lower bound to #355's existing materialized `unread_topics` CTE and consumes it as `t.read_seq`, removing the second Topic-position join. No policies, authorization conditions, migrations, function attributes or indexes change. The scoped position joins, snapshot upper bound and own-Message exclusion are retained.

Cause: the higher-security user qual `m.seq > COALESCE(tr.read_seq,p.initial_seq)` cannot cross the lower-security RLS quals. PostgreSQL 18.6's [`contain_leaked_vars_walker`](https://github.com/postgres/postgres/blob/REL_18_6/src/backend/optimizer/util/clauses.c#L1191-L1355) does not recognize `CoalesceExpr`, so conservatively reports it as potentially leaky. This is not a non-leakproof bigint comparison: the catalog reports `int8gt` and `int8le` as leakproof. [`restriction_is_securely_promotable`](https://github.com/postgres/postgres/blob/REL_18_6/src/backend/optimizer/util/restrictinfo.c#L392-L410) therefore rejects promotion, and [`match_clause_to_index`](https://github.com/postgres/postgres/blob/REL_18_6/src/backend/optimizer/path/indxpath.c#L2448-L2453) excludes the qual. Computing COALESCE in the materialized row leaves a plain Var/Var comparison eligible for the index. Existing RLS evaluation remains in place.

Causal controls on the same 25-unread fixture, in all three cache modes: B as owner (RLS bypass) has both seq bounds in Index Cond and reads 500 Messages; B as the restricted role reads 50,500. A plain `CROSS JOIN LATERAL (SELECT COALESCE(...) AS read_seq)` is flattened back into the expression and still reads 50,500. Replacing only the lower COALESCE with `CASE WHEN tr.read_seq IS NULL THEN p.initial_seq ELSE tr.read_seq END` also restores the lower Index Cond (500 Messages, 329 root hits). A uses the already materialized row instead (500 Messages, 328 root hits), avoiding both expression dependence at the scan and the duplicate position lookup. These controls establish plan/scan behavior; their separate timings are not pooled with the comparison below.

Method and environment: an ad-hoc dependency-free Node/psql harness ran the comparison and causal controls on a fresh `fk356-pg` container. It applied the sorted `server/migrations/*.sql` in individual transactions and production `deploy/db-grants.sql` with only the test role identifier substituted. The harness, SQL, raw JSON plans and summaries under `/private/tmp/fk356/` were not retained. The measured role `fk356_app` is non-owner/NOSUPERUSER/NOBYPASSRLS; each session asserts restricted status and `row_security_active('messages')`. Owner access is used only for fixture setup and the explicitly separate bypass control.

Fixture reproduction: one Organization, two Members, one public Channel, 20 interleaved Topics; Topic k has seq `k+20*n`, n from 0 through `2499+U`, U = 25/250/2500. Every Message is from the other Member; no Mentions or main-timeline Messages. Each viewer Topic position is `k+20*2499`; Channel initial/read positions remain 0; the committed Channel counter is `20*(2500+U)`. VACUUM(ANALYZE) Messages and ANALYZE Topics, both position tables, the counter and Mentions after each seed. B is extracted from the Rust constant at `4fa2ba0`, A from the working-tree constant; the harness verifies A equals the proposed rewrite. Every warm-up checks the identical result tuple: `(as_of_seq,read_seq,missing_position,main_unread_count,unread_count,main_mention_unread_count,mention_unread_count) = (20*(2500+U),0,false,0,20*U,0,0)`.

Each backlog/mode uses a fresh psql session, restricted-role Organization-local REPEATABLE READ READ ONLY transaction, JIT off (production setting), actual `PREPARE name(uuid,uuid,bigint,uuid[]) AS ...`, then `EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) EXECUTE name(...)`. Five warm-ups per arm precede 15 retained executions per arm, alternating B/A and A/B order. Report medians of all 15 retained Execution Times; buffers/scan work were identical across retained samples. `pg_prepared_statements` confirms forced Custom = 20 Custom/0 Generic and forced Generic = 0 Custom/20 Generic per arm. Auto chose 20 Custom/0 Generic for both arms at every backlog; it was allowed to choose after the first five executions. Raw sample times are not application round-trip latency.

Host: Mac17,2, macOS 27.0.1 arm64, 10 CPUs/32 GiB; Docker 29.9.3, VM 10 CPUs/20,965,158,912 bytes; PostgreSQL 18.6 Debian arm64 image `sha256:5a5a84b19854a9ffaa54082c166ff4ec27473a361e496e5ea167f298f2da9722`, tmpfs database, max_connections=300, shared_buffers=128MB, work_mem=4MB. Node 26.8.1 orchestrates psql through docker exec (no client transport included in Execution Time); Rust 1.99.1 for verification. No build/test from this worktree overlapped the retained timing samples. Shared host/other worktrees and desktop activity were not isolated.

All Custom/Generic/Auto B plans use `messages_topic_seq` through Bitmap Index Scan + exact Bitmap Heap Scan; only Organization, Channel and Topic are Index Conds. Filter includes `seq > COALESCE(tr.read_seq,p.initial_seq)`, `seq <= COALESCE(s.seq,0)` and sender exclusion. The inlined policy appears in Result gates as `One-Time Filter: NULLIF(current_setting('fukulow.organization_id',true),'')::uuid = $1` in Generic (literal Organization in Custom/Auto). A retains those gates and uses Index Scan on that same index with `organization_id=$1 AND channel_id=c.channel_id AND topic_id=t.id AND seq > t.read_seq`; Custom/Auto substitute the Organization literal for `$1`. Upper-bound COALESCE and sender exclusion remain Filters in A; no semantic bound is removed. Every Topic scan loops 20 times, returns U rows/loop and removes 2,500 rows/loop before versus 0 after; no lossy rechecks or shared reads occur.

| Unread/Topic | Message rows examined B → A (all modes) | Root shared hits B → A (all modes) | Topic subscan shared hits B → A |
|---:|---:|---:|---:|
| 25 | 50,500 → 500 | 26,142 → 328 | 26,134 → 321 |
| 250 | 55,000 → 5,000 | 28,452 → 2,630 | 28,444 → 2,623 |
| 2,500 | 100,000 → 50,000 | 51,695 → 25,873 | 51,687 → 25,866 |

| Unread/Topic | Custom median ms B → A | Generic median ms B → A | Auto median ms B → A |
|---:|---:|---:|---:|
| 25 | 32.154 → 0.788 | 32.470 → 1.419 | 30.004 → 0.793 |
| 250 | 36.059 → 5.079 | 40.238 → 8.814 | 36.159 → 5.285 |
| 2,500 | 184.954 → 84.267 | 228.084 → 151.211 | 167.185 → 82.238 |

Limits: warm-cache focused SQL probe, one Channel and fixed Topic count, no concurrent writer, own Messages or Mentions in the timing fixture. At U=2,500 retained min–max ms were Custom B/A 111.070–210.330 / 63.415–108.338, Generic 167.418–285.885 / 117.301–184.807, Auto 105.967–207.109 / 56.368–158.937. Shared-host variance prevents a production latency/capacity claim. The optimization removes read-prefix work; exact counts still grow with unread backlog. The upper-bound Filter remains a separate limitation, harmless to this fixture's scan bound because there are no Messages beyond the committed counter.

Verification coverage: `unread_main_timeline_and_topics_are_independent_monotonic_and_exclude_own_sends` covers independent positions, monotonic/clamped marks and own sends; `mention_counts_dedup_own_independent_positions_marks_and_no_backfill` covers Mention counts and own-Message exclusion in both scopes; `unread_list_baseline_and_counts_share_snapshot_across_message_commit` checks Unread/Mention counts, counter and positions across concurrent later commits. `unread_new_member_and_regrant_start_at_new_grants_committed_seq` covers fallback initial positions for new Topics. Their assertions are unchanged. The always-on `unread_topic_counts_read_only_unread_topic_ranges` now bounds Message work to 25 (not the full 50-Message Topic), uses actual PREPARE/EXECUTE in Custom/Generic/Auto, and checks that main `4fa2ba0`'s query reads the full 50-Message Topic and fails that bound in all three modes. It also retains the `BEFORE` full-history negative control against the same 25 bound. Conclusion: restore the lower Index Cond by carrying the bound in the existing materialized candidate row; retain all policies and count semantics.

## Light k6 reproduction (#351)

The recorded 11.39 s run was on macOS; CI runs the same step on Linux with a prebuilt image (`--no-build`). At `b156fba`, start the Caddy Compose profile with a fresh database and the default send limiter (burst 10, refill 1/s). Use the `docker` job's public test fixtures and the exact command and environment from its “Light k6 run (10 seconds; hard limit 55 seconds)” step. [CI workflow at b156fba](https://github.com/tkakkie/fukulow/blob/b156fba/.github/workflows/ci.yml#L237)

```sh
export POSTGRES_PASSWORD=ci-compose-only POSTGRES_APP_PASSWORD=ci-compose-app-only
export FUKULOW_SETUP_TOKEN=ci-setup-test-only
docker compose --profile caddy up -d --build --wait
test "$(curl --insecure --retry 10 --retry-connrefused --retry-delay 1 -fsS https://localhost/api/v1/health)" = ok
LOAD_BOOTSTRAP=1 LOAD_EMAIL=load@example.test LOAD_PASSWORD=ci-load-test-only-password \
  LOAD_SETUP_TOKEN=ci-setup-test-only K6_INSECURE_SKIP_TLS_VERIFY=true PUBLISH_MEMBERS=8 \
  timeout 55s make load LOAD_CONTAINER_NAME=fukulow-ci-load BASE_URL=https://localhost
```

Use a fresh Organization for each multi-Member run. Reusing a persistent `LOAD_ORGANIZATION_ID` adds Members on every run, even though teardown revokes their Account Sessions.

In new `LOAD_SETUP_COMPLETE` and `LOAD_RATE` records, `sessions` counts all provisioned Account Sessions, including publisher-only sessions. `socketSessions` counts the sessions assigned to sockets.

## Light k6 run, k6 1.8.2 vs 2.4.0 (#597, 2026-11-19 JST, Mac)

Compatibility check for the k6 2.x bump, not a performance comparison. Harness `223a948` (PR #613), Caddy Compose on macOS, the exact [light reproduction](#light-k6-reproduction-351) command and environment (eight publishing Members, default send limiter, 55 s cap, unchanged thresholds), with `LOAD_DOCKER_NETWORK=container:<caddy container>` so `BASE_URL` stays `https://localhost`. Six runs interleaved A B A B A B, each with a fresh Compose stack and database (`down -v` between runs). Run alone as one step of the overnight measurement chain; nothing else ran on the host.

- A = `grafana/k6:1.8.2@sha256:00fdcebafbc86cb0137d429529b1caa401a02e09025f02fc74866fa6e2b004d8`
- B = `grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276`

A one-request probe (`GET /api/v1/health`) from the same network mode reported HTTP/2.0 with status 200 for both versions. All values come from the `LOAD_SUMMARY` line; latencies are p95 in ms. Wall time covers the whole per-run cycle: Compose up (cached build), health check, probe, version check, load run and `down -v`.

| Run | k6 | Exit | delivery_latency | publish_http_response_time | http_req_duration | k6 run | Wall |
|---|---|---|---|---|---|---|---|
| 1 | 1.8.2 | 0 | 16.00 | 15.00 | 14.43 | 10.4 s | 21 s |
| 2 | 2.4.0 | 0 | 16.00 | 15.00 | 14.41 | 10.4 s | 21 s |
| 3 | 1.8.2 | 0 | 16.00 | 15.05 | 14.66 | 10.4 s | 22 s |
| 4 | 2.4.0 | 0 | 17.05 | 17.05 | 15.53 | 10.4 s | 21 s |
| 5 | 1.8.2 | 0 | 16.05 | 16.00 | 14.88 | 10.4 s | 21 s |
| 6 | 2.4.0 | 0 | 16.00 | 16.00 | 15.25 | 10.4 s | 21 s |

Every run: 80 attempted and published sends, 400 deliveries, `load_errors` 0, `missing_deliveries` 0, `rejected_sends` 0, `rate_limited_sends` 0, `http_req_failed` rate 0, checks 202 passed / 0 failed, `socket_reconnects` 0, five `socket_closes{code:1000}` and no other close codes, no failed thresholds, and no watchdog cap reached. The two versions produced the same counts and the same outcome. Three runs per arm on a shared Mac cannot separate the latency differences from noise; no performance conclusion is drawn. The 2.4.0 runs start a separate 2.x baseline; do not compare them with 1.x latency records.

## Superseded light k6 summary (#351, moved 2026-11-19)

Moved verbatim from `docs/measurements.md` when the 2.x baseline replaced it (only the link target is adjusted for this file):

2026-11-18 JST, `b156fba`, Caddy Compose on macOS. Eight publishing Members, 11.39 s (55 s cap), 80 sends, 400 deliveries, zero 429s at burst 10 and refill 1/s. From `5fa245f` until `b156fba`, light CI used one publishing Member, burst 10,000 and refill 1,000/s. [CI reproduction](#light-k6-reproduction-351)

## Revocation hold retry bursts (#592, 2026-11-19 JST, Mac)

Harness `6a9bfa9` (`load/revocation-burst.ts`, judgment in `load/revocation-burst-judgment.ts`). Server: unmodified release build of the PR #588 implementation; backoff 250 ms, 500 ms, 1 s, 2 s, 4 s per registration, no jitter. Fresh disposable PostgreSQL 18.6 per run, reached through a test relay. Host: Apple Silicon, 10 CPUs, 32 GiB; load average 7.8 just before the run, mostly the Docker VM. Mac-relative evidence only.

Scenario and criteria were pre-registered on #592 before the formal runs. Sizes 256, 1,024 and 4,096 connections (one WebSocket per Member). 128 Members each lose access to one private Channel, 64 concurrent removals, and the 64 at even indexes get it back right after. The fault starts 0.3 s before an expected 30 s fallback recheck pass and recovers 3.5 s after it, so it lasts about 3.8 s. Kinds: `recheck` (only the revocation recheck statement fails, gated at the relay) and `outage` (the relay drops every database connection and refuses new ones). 3 repeats per size and kind, interleaved: 18 runs. One `control` run per size with no fault checks the harness only and is not part of the verdict.

Holds start only when a handoff recheck or the fallback pass fails for a revocation in flight or queued. The 40 global activity permits bound in-flight publications, not holds: one publication captures every registration of the target Member and can hold one notice per registration. With one WebSocket per Member, as in this fixture, concurrent holds stay within 40; a Member with many registrations can exceed that. The 4,096-hold worst case was not measured, and this record does not show it is unreachable.

Results, verbatim from the formal results comment on #592. Corrections from the raw `summary.json` (the quoted text is left as posted): notices lost without a revocation at 4096 were 47–54, not 47–51; RSS at 256 changed by -2 to +18 MiB, not 0–18 MiB. "Bounded by in-flight publications (at most 40)" holds only for one registration per Member; see the paragraph above.

**Pre-registered verdict: 256 PASS, 1024 FAIL, 4096 FAIL.** Each failing size has a single failing run, both of kind `outage`, both with the same one reason: "a revocation was delivered while the failure was active". Every other criterion passed in all 18 runs. There were no failed database probes, no pool acquire timeouts, and no wrong, early, repeated or post-restore notices. Every HTTP probe in the recovery window succeeded within its bound.

### The two failures are boundary arrivals
| Run | Removal committed | Notice arrived at the client | 
|---|---|---|
| outage 1024 r3 | 250 ms before the fault started | 0.0 ms after the fault started |
| outage 4096 r2 | 153 ms before the fault started | 2.0 ms after the fault started |

Both Members' removals committed well before the relay cut the database connections. The server had already authorized and sent the notice. It arrived 0–2 ms after the harness stamped the fault start. No notice arrived later inside any fault window. The criterion uses client arrival time with no allowance for messages already in flight, so it counts these. My reading is that this is a harness boundary artifact, not a server defect. The pre-registered rule still says FAIL, and I am not changing it.

### What the backoff did
- **Holds were rare and all fenced.** There were 0 holds at 256 and in every `outage` run, 1–4 per `recheck` run at 1024, and 0 at 4096. Every hold ended as `fenced`: no delivered-after-hold, timeout or retries retirements, and no hold refusals. The synchronized retry burst the Issue worried about never formed. This matches the pre-registered finding that holds are bounded by in-flight publications (at most 40), not by connection count.
- **Recheck query rate.** The peak sliding 1 s rate during the fault was about 290/s at 256, about 1,000/s at 1024, and about 1,600–1,700/s at 4096. In the recovery window it was 0 except in the 4096 `recheck` runs (497, 453 and 40/s). There the 128 removals took 3.2–3.9 s to finish, longer than the 3.8 s fault window, so late removals ran their first recheck after recovery. These are first rechecks, not hold retries (holds = 0).
- **Database during and after.** Direct `SELECT 1` probe p99 was at most 14.4 ms during the fault and at most 25.7 ms in recovery (4096 `recheck` r2). Pool acquire timeouts were 0. The most waiters at once was 46–58, and only during `recheck` faults.
- **Memory.** RSS grew by 0–18 MiB at 256, 44–53 MiB at 1024 and 102–236 MiB at 4096. Most of that is the connections and the removal burst. The holds were at most 4, so this run says nothing new about the documented 8 MiB per 4,096 holds bound.
- **Lost notices.** Notices dropped without a revocation (allowed by O5) were 23–51 at 256, 52–83 at 1024 and 47–51 at 4096. The losses come from the 40-permit activity capacity, as in the smoke runs.

Controls (harness check only, no fault): all three are flagged by the same arrival rule, because the nominal window is checked with no fault applied. The 4096 control also had HTTP p99 172 ms in the nominal window, while the removal burst was still running (19 notices after nominal recovery). The controls are not part of the verdict.

<details><summary>All 18 runs</summary>

| Kind | Size | Run | Pass | Holds (fenced) | Recheck QPS peak, fault | Recheck QPS peak, recovery | DB probe p99 fault / recovery (ms) | HTTP p99 recovery (ms) | Pool timeouts | Max pool waiting | Removal spread (ms) | RSS delta (MiB) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| recheck | 256 | 1 | yes | 0 (0) | 293 | 0 | 2.3 / 3.4 | 7.6 | 0 | 46 | 659 | 18 |
| outage | 256 | 1 | yes | 0 (0) | 0 | 0 | 2.4 / 2.6 | 14.9 | 0 | 0 | 655 | 17 |
| outage | 256 | 2 | yes | 0 (0) | 0 | 0 | 3.9 / 2.7 | 7.9 | 0 | 1 | 654 | 0 |
| recheck | 256 | 2 | yes | 0 (0) | 279 | 0 | 2.3 / 2.7 | 7.0 | 0 | 46 | 667 | 17 |
| recheck | 256 | 3 | yes | 0 (0) | 314 | 0 | 2.5 / 5.2 | 7.2 | 0 | 46 | 667 | -2 |
| outage | 256 | 3 | yes | 0 (0) | 0 | 0 | 2.5 / 3.8 | 6.8 | 0 | 0 | 653 | -1 |
| recheck | 1024 | 1 | yes | 3 (3) | 1038 | 0 | 2.5 / 2.4 | 6.5 | 0 | 47 | 1256 | 52 |
| outage | 1024 | 1 | yes | 0 (0) | 0 | 0 | 8.4 / 3.2 | 9.1 | 0 | 1 | 695 | 46 |
| outage | 1024 | 2 | yes | 0 (0) | 0 | 0 | 2.6 / 2.4 | 6.8 | 0 | 0 | 692 | 44 |
| recheck | 1024 | 2 | yes | 4 (4) | 985 | 0 | 2.7 / 4.2 | 7.2 | 0 | 47 | 1205 | 48 |
| recheck | 1024 | 3 | yes | 1 (1) | 1006 | 0 | 4.4 / 3.8 | 8.3 | 0 | 46 | 1257 | 53 |
| outage | 1024 | 3 | **no** | 0 (0) | 0 | 0 | 8.3 / 2.6 | 7.1 | 0 | 0 | 673 | 45 |
| recheck | 4096 | 1 | yes | 0 (0) | 1710 | 497 | 7.4 / 14.1 | 53.7 | 0 | 57 | 3735 | 234 |
| outage | 4096 | 1 | yes | 0 (0) | 0 | 0 | 5.5 / 2.4 | 10.0 | 0 | 1 | 680 | 102 |
| outage | 4096 | 2 | **no** | 0 (0) | 0 | 0 | 3.5 / 5.3 | 9.1 | 0 | 0 | 692 | 104 |
| recheck | 4096 | 2 | yes | 0 (0) | 1711 | 453 | 11.4 / 25.7 | 82.6 | 0 | 56 | 3923 | 236 |
| recheck | 4096 | 3 | yes | 0 (0) | 1577 | 40 | 14.4 / 2.8 | 9.7 | 0 | 58 | 3223 | 181 |
| outage | 4096 | 3 | yes | 0 (0) | 0 | 0 | 9.9 / 2.6 | 11.0 | 0 | 0 | 731 | 119 |

</details>

### Verdict (maintainer decision, 2026-11-19)

- **Pre-registered result, unchanged:** 256 PASS, 1024 FAIL, 4096 FAIL. The only failures are `outage` 1024 r3 and `outage` 4096 r2, both for "a revocation was delivered while the failure was active".
- **Maintainer decision:** both failures count as PASS. They are boundary arrivals: the notices were authorized before the fault began (the last recheck statements completed about 1–3 ms before it), and they arrived 0.0 ms and 2.0 ms after the harness stamped the fault start. The criterion used client arrival time and allowed nothing for notices already in flight.
- **Backoff:** acceptable within the paths and load observed here. At most 4 holds existed at once and no synchronized retry burst formed, so this record does not show that the backoff is safe under high hold counts.
- **Jitter:** not needed now. No hold retries occurred, so no load came from the backoff.
- **Follow-up:** #622 changes the arrival criterion to the server send time for future runs. This record and its thresholds stay unchanged.

Harness fixes after the record (Copilot review of PR #623). The 18 runs above used harness `6a9bfa9`; later fixes do not change their numbers, but limit them:
- Revocations reaching untracked sockets, or a tracked socket for the wrong Channel, were dropped before `run.json` was written. "No wrong notices" therefore covers only tracked sockets and the removed Channels; unauthorized deliveries elsewhere were not observable. The harness now records and fails on them.
- A prepare-only (Parse/Describe/Sync) cycle counted as a recheck or fallback pass. About 41 of 146 fallback records are estimated prepare-only; the recheck count and the recheck QPS figures may be overstated by an amount the raw data cannot determine.
- Every run had 121 pool samples bracketing the recovery window, so the missing-sample check (now explicit) could not have passed a run wrongly. `psql` ran without `ON_ERROR_STOP` and its stderr was discarded; all 39,440 direct probes recorded success, so no masked error is evident, but none can be ruled out.

Limits: one Mac, client arrival timestamps, fault windows of about 3.8 s, at most 4 concurrent holds, and no measurement of the 8 MiB / 4,096-hold memory bound. Reproduce with `ulimit -n 65536; node load/revocation-burst.ts --out /absolute/new/dir` (add `--sizes`, `--kinds` or `--repeats` for a subset) from a release build. Raw run directories are outside Git.

## Revocation hold retry bursts rerun (#592, 2026-11-20 JST, Mac)

Verbatim from [the #592 results comment](https://github.com/tkakkie/fukulow/issues/592#issuecomment-7027823122), without its decision options. The maintainer chose option 2 (measure the server send time first) on 2026-11-20; that decision is below the 2026-11-21 record.

Ran 2026-11-20 10:09–10:47 JST in the overnight chain, on harness commit `ee06465` (PR #623: the five review fixes plus the #622 boundary rule). The pre-registered matrix: 256, 1,024 and 4,096 connections × `recheck`, `outage` × 3 repeats = 18 runs, an unmodified release server and fresh PostgreSQL each time. Host: Apple Silicon, 10 CPUs, 32 GiB, with no other runs on the host. No control runs this time; controls were never part of the verdict. The script exited 0 and left no containers.

**Pre-registered verdict: 256 PASS, 1024 PASS, 4096 FAIL.** 17 runs are clean PASS. No run is `PASS_WITH_BOUNDARY_EXCEPTION`. The single failure is `recheck` 4096 r2, with one reason: "a revocation was delivered while the failure was active". Every other criterion passed in all 18 runs.

### The one failure
In `recheck` 4096 r2, three notices arrived inside the fault window:

| Socket | Removal returned 204 | Notice arrived at the client | Judged |
|---|---|---|---|
| 0 | 190 ms before the fault | 0.7 ms after the fault start | boundary exception (≤ 2 ms) |
| 2 | 187 ms before the fault | 1.3 ms after | boundary exception (≤ 2 ms) |
| 26 | 189 ms before the fault | **3.8 ms after** | **fail** (> 2 ms) |

Context from the same run:
- Two rechecks that started before the fault completed **successfully after** the fault start, at +1.3 ms and +4.7 ms. Statements already in flight when the relay starts the fault can still finish. The first recheck error completed at +0.8 ms.
- Socket 26's notice arrived after the +1.3 ms success and before the next error-free completion. That fits a notice authorized by a recheck that was already running when the fault began, then delivered under 4,096-connection load.
- The relay timings carry no Member or Channel identity, so the harness cannot prove which recheck authorized socket 26. This is consistent with the boundary class #622 describes, but it is not proven. The server send time is still not observable without a server change, which is why #622 used the 2 ms arrival allowance.

The pre-registered rule says FAIL, and I am not changing it.

### Everything else
- **Holds:** 0–4 per run, every one ended `fenced`. There were no delivered-after-hold, timeout or retries retirements, and no hold refusals. Again no synchronized retry burst formed.
- **Recheck QPS (executed only), peak sliding 1 s during the fault:** about 165–180/s at 256, 440–500/s at 1024, and 660–820/s at 4096 (`recheck` kind). In recovery it was 0, except in `recheck` 4096 r1 (45/s) and r3 (220/s), where the removal burst outlasted the fault window.
- **Database:** no failed direct probes. Probe p99 was at most 12.8 ms during the fault and 6.2 ms in recovery. Pool acquire timeouts were 0. The most waiters at once was 61.
- **HTTP in recovery:** no failures and no 5xx. p99 was at most 24.6 ms.
- **Memory:** RSS grew by 17–18 MiB at 256, 26–32 MiB at 1024 and 89–188 MiB at 4096.
- **Lost notices** without a revocation (allowed by O5): 26–52 at 256, 50–83 at 1024, 47–59 at 4096.

<details><summary>All 18 runs</summary>

| Kind | Size | Run | Verdict | Holds (fenced) | Recheck QPS peak, fault / recovery | DB probe p99 fault / recovery (ms) | HTTP p99 recovery (ms) | Pool timeouts | Max pool waiting | RSS delta (MiB) | Lost without notice |
|---|---|---|---|---|---|---|---|---|---|---|---|
| recheck | 256 | 1 | PASS | 2 (2) | 168 / 0 | 3.2 / 3.0 | 9.0 | 0 | 1 | 17 | 29 |
| outage | 256 | 1 | PASS | 0 (0) | 0 / 0 | 2.8 / 2.9 | 9.4 | 0 | 0 | 17 | 51 |
| outage | 256 | 2 | PASS | 0 (0) | 0 / 0 | 2.9 / 2.8 | 10.2 | 0 | 0 | 17 | 52 |
| recheck | 256 | 2 | PASS | 4 (4) | 179 / 0 | 3.4 / 3.0 | 7.4 | 0 | 46 | 18 | 31 |
| recheck | 256 | 3 | PASS | 0 (0) | 165 / 0 | 3.8 / 4.7 | 7.4 | 0 | 46 | 18 | 26 |
| outage | 256 | 3 | PASS | 0 (0) | 0 / 0 | 2.8 / 2.8 | 9.6 | 0 | 1 | 17 | 45 |
| recheck | 1024 | 1 | PASS | 3 (3) | 503 / 0 | 6.1 / 2.9 | 9.0 | 0 | 55 | 29 | 52 |
| outage | 1024 | 1 | PASS | 0 (0) | 0 / 0 | 4.0 / 2.9 | 9.9 | 0 | 0 | 29 | 82 |
| outage | 1024 | 2 | PASS | 1 (1) | 0 / 0 | 5.8 / 3.4 | 10.0 | 0 | 1 | 26 | 83 |
| recheck | 1024 | 2 | PASS | 0 (0) | 439 / 0 | 3.1 / 2.7 | 9.4 | 0 | 46 | 32 | 53 |
| recheck | 1024 | 3 | PASS | 0 (0) | 498 / 0 | 4.1 / 3.3 | 8.3 | 0 | 46 | 32 | 50 |
| outage | 1024 | 3 | PASS | 2 (2) | 0 / 0 | 2.8 / 2.8 | 9.4 | 0 | 0 | 30 | 83 |
| recheck | 4096 | 1 | PASS | 0 (0) | 730 / 45 | 12.8 / 2.8 | 15.2 | 0 | 61 | 159 | 50 |
| outage | 4096 | 1 | PASS | 0 (0) | 0 / 0 | 4.2 / 3.0 | 9.9 | 0 | 0 | 89 | 48 |
| outage | 4096 | 2 | PASS | 0 (0) | 0 / 0 | 5.2 / 3.8 | 9.4 | 0 | 0 | 89 | 47 |
| recheck | 4096 | 2 | **FAIL** | 0 (0) | 657 / 0 | 9.3 / 2.9 | 10.4 | 0 | 55 | 148 | 59 |
| recheck | 4096 | 3 | PASS | 1 (1) | 823 / 220 | 11.8 / 6.2 | 24.6 | 0 | 58 | 188 | 52 |
| outage | 4096 | 3 | PASS | 0 (0) | 0 / 0 | 5.1 / 5.7 | 8.1 | 0 | 0 | 124 | 53 |

</details>

The few holds again say nothing about safety at high hold counts (one WebSocket per Member in this fixture), as stated in the maintainer's 2026-11-19 decision above.

## Revocation hold send-time rerun (#592, 2026-11-21 JST, Mac)

Verbatim from [the #592 results comment](https://github.com/tkakkie/fukulow/issues/592#issuecomment-7053649060), without its decision options. Run with `ulimit -n 65536; node load/revocation-burst.ts --out /absolute/new/dir --kinds recheck --sizes 4096 --repeats 3` from a release build of `2bad2c7d`. Raw run directories are outside Git.

This is step 3 of the maintainer's 2026-11-20 decision (option 2). It ran in the overnight chain with harness commit `2bad2c7d` (the #622 change on PR #623's head). The server change is measurement-only: it records each notice's server send time on the same clock as the fault start, with no change to notice behaviour or authorization. The settings are unchanged from the 2026-11-20 rerun:
- 128 removals at concurrency 64, fault lead 300 ms, recovery 3.5 s after the pass;
- the same thresholds, 3 repeats, Node 26.13.1, the same host;
- no other runs on the host.

The script exited 0 and left no containers.

**The pre-registered 2026-11-20 FAIL is unchanged.** These results are recorded separately, as the decision asked, and the verdict on them is the maintainer's.

### Result
| Repeat | Per-run verdict | Server send records matched | Indeterminate | Clock uncertainty | Boundary exceptions | Lost with / without notice | Holds (fenced) | Recheck errors (client) |
|---|---|---|---|---|---|---|---|---|
| 1 | PASS | 24/24 | 0 | 0.22 ms | 0 | 11 / 53 | 2 (2) | 2,408 |
| 2 | PASS | 24/24 | 0 | 0.09 ms | 0 | 10 / 54 | 0 (0) | 1,674 |
| 3 | PASS | 24/24 | 0 | 0.17 ms | 0 | 13 / 51 | 0 (0) | 1,746 |

- **No notice was sent while the failure was active, in any repeat.** Every server send record was matched to a client notice, and none was indeterminate. Because the send time is now measured directly, no run needed the 2 ms arrival allowance.
- **Other criteria:**
  - no notices after recovery, no resets and no server closes;
  - DB probes had 0 failures; recovery p99 was at most 12.8 ms;
  - HTTP recovery had no failures and no 5xx; p99 was at most 23.1 ms;
  - 0 pool timeouts; at most 53 waiting during the fault;
  - RSS delta 151–199 MiB.
- **Holds:** at most 2, all fenced, with no delivered-after-hold, timeout, retries or cap retirements. Backoff safety at high hold counts is still unverified, as before; that is #668.
- The summary's `bySize` reads `NOT EVALUATED` for all sizes. That is expected: this run covered only `recheck` at 4096. The script judges each run, not a size. **No size-level verdict is claimed here.**

### What this suggests (not a verdict)
The earlier socket 26 arrival at +3.8 ms is consistent with a notice sent before the fault and delivered late under load. That was the boundary class #622 described. These three repeats show no send inside the fault window when the send time is measured directly. They cannot retroactively prove what happened in the 2026-11-20 r2 run.

### Verdict (maintainer decisions, 2026-11-20 and 2026-11-21)

- **2026-11-20, option 2:** the 2026-11-20 4096 FAIL stands. Make the server send time measurable (measurement-only, #622), put it on the fault clock, rerun `recheck` at 4,096 ×3, and record the results separately.
- **2026-11-21, accepted:** the 2026-11-20 pre-registered FAIL is kept unchanged as a record. The 2026-11-21 send-time rerun is a separate result: all 3 repeats PASS, every server send record matched, 0 indeterminate, 0 server sends inside the fault window.
- **Backoff:** acceptable at the low hold counts covered here (256, 1,024 and 4,096 connections, at most 4 concurrent holds). Safety at high hold counts is still unverified and stays open in #668; this verdict does not extend to it.
- **The earlier +3.8 ms arrival** (2026-11-20 `recheck` 4096 r2, socket 26) is consistent with a notice sent before the fault and delivered late under load. No earlier individual FAIL is rewritten as PASS.
- **Jitter:** not needed now.

## Invite cleanup (#223, 2026-11-20 JST)

`INVITE_SAMPLES=20 INVITE_COUNTS=10000,100000 node load/invite-scan.ts` on PostgreSQL 18.6, warm shared Mac, short runs. "Before" runs the same cleanup statement with the three retention indexes removed. With the indexes, both plan modes switch from three sequential scans to three index-only retention cutoff scans; the existing-tombstone lookup uses the tombstone primary key.

| Expired Invites | Plan | Execution before → after | Shared blocks before → after |
|---:|---|---:|---:|
| 10,000 | Custom | 7.259 → 1.245 ms | 3,783 → 1,710 |
| 10,000 | Generic | 4.201 → 1.432 ms | 3,941 → 1,708 |
| 100,000 | Custom | 22.968 → 3.251 ms | 18,511 → 2,987 |
| 100,000 | Generic | 26.759 → 3.610 ms | 18,703 → 2,981 |

Indexed 100-row batch p50 / p95 / p99: 6.272 / 9.217 / 21.256 ms at 10k and 6.671 / 11.134 / 13.784 ms at 100k. Owner HTTP list p95 under four concurrent lists, before → after the list-index change: 15.947 → 13.256 ms at 10k and 72.970 → 15.000 ms at 100k (260-live fixture kept for list and list-contention samples).

Request p95 idle → during a four-batch cleanup burst (first PR B run, same command): 10k create 6.30 → 5.39, accept 8.90 → 7.93, revoke 4.21 → 4.95, Role change 7.74 → 8.24 ms; 100k create 11.35 → 8.53, accept 12.33 → 8.79, revoke 7.25 → 5.72, Role change 21.91 → 17.26 ms. Idle quota refusal at exactly 100: 3.75 / 4.68 ms (10k / 100k).

## PGroonga Message-send write cost (#153 M1, 2026-11-20 JST, Mac)

Method (moved verbatim from `docs/measurements.md`): Method only; no formal result yet. A adds the PGroonga index to B (same app image from `main`, manifest v2 PostgreSQL recipe, stored `normalized_body`, WAL resource manager and crash-safe settings, 50,000-body prefix from seed 153202611). The #309 `many` and `hot` workloads run three pairs each (B/A, A/B, B/A) at seven 60 s rates from 50 to 4000/s, straight to the app, with four publishing Members and the send limiter raised to 1000000 burst and refill. Fixed #153 criteria apply to the rates B sustains in all pairs, invalid evidence first; the p95 test uses the median paired ratio A / B and the median paired signed difference A − B (signed since the maintainer decision of 2026-11-18, before any formal run) through 1000/s. Outside the #431 budget.

### M1 Judgement (fixed criteria, issuecomment-6965889576, unchanged)

| | `many` | `hot` |
|---|---|---|
| Comparison steps (B sustained in all 3 pairs) | 50, 100, 250/s | 50, 100, 250/s |
| B's highest sustained rate | 250/s | 250/s |
| B INVALID at or below 250/s | none | none |
| A app-side shortfall at comparison steps | none | none |
| A's highest rate sustained in all 3 pairs | 500/s | 250/s |
| Median A/B p95 ratio at 50 / 100 / 250 | 1.04 / 1.09 / 1.13 | 0.99 / 1.08 / 1.13 |
| Median signed difference A − B at 50 / 100 / 250 | +0.22 / +0.24 / +0.25 ms | −0.06 / +0.21 / +0.26 ms |
| **Judgement** | **No material impact** | **No material impact** |

Order of evaluation as registered: no NOT EVALUATED condition holds; none of the three Material impact conditions holds (ratio ≤ 1.25 and difference ≤ 5 ms at every comparison step); A sustains every comparison step in all pairs.

**Above B's highest sustained rate (recorded, not judged):** 500/s is INVALID by a generator-side shortfall in B `many` pair 2, B `hot` pairs 1–2 and A `hot` pair 2. At 1000/s and above almost every run is a generator-side shortfall (for example, `many` B pair 1 offered about 2,600/s at the 4000/s step). No 429, 503, other HTTP error, client timeout or transport error occurred in any step of any run.

### M1 Recorded-only metrics (not part of the judgement)

| Per run, median of 3 pairs | `many` B → A | `hot` B → A |
|---|---|---|
| WAL bytes per send at 250/s | 2,690 → 3,391 (+26 %) | 2,506 → 3,222 (+29 %) |
| DB size growth in the 60 s 250/s step | 26 → 65 MiB | 25 → 64 MiB |
| DB CPU peak at 250/s | 22 → 41 % | 23 → 41 % |
| App CPU peak at 250/s | 14 → 14 % | 14 → 14 % |

The PGroonga index adds about 0.2–0.3 ms to send p95 at 100–250/s, about 700 bytes of WAL per send, roughly 2.5× the DB size growth, and about 1.8× the DB CPU peak at these rates. App CPU is unchanged.


## Channel log send and replay (#515 slice 5, 2026-11-19 to 2026-11-20 JST, Mac)

Night 1 (Part A) is recorded in #515 (issuecomment-6994314857). Night 2:

### Part B: maximum sustained accepted/s (threshold A/B ≥ 0.90, spread ≤ 10 %)
| Cell | Median B | Median A | A/B | Pair ratios | Spread B / A | Status |
|---|---|---|---|---|---|---|
| hot-17 | 1055.1 | 926.1 | 0.878 | 0.868, 0.880, 0.877 | 1.2 % / 0.2 % | **FAIL** |
| many-17 | 3395.0 | 3005.7 | 0.885 | 0.885, 0.892, 0.898 | 2.6 % / 1.9 % | **FAIL** |
| hot-16000 | 898.6 | 777.5 | 0.865 | 0.859, 0.870, 0.822 | 2.6 % / 7.3 % | **FAIL** |
| many-16000 | 2565.2 | 2367.4 | 0.923 | 0.915, 0.931, 0.890 | 1.2 % / 4.8 % | PASS |

Every pair ratio in the three FAIL cells is below 0.90, so the result does not hinge on one round. The drop is 11–13 %, consistent with night 1's Part A FAILs on send cost.

### Part C: REST replay pages (threshold p95 ≤ 110 % of B and ≤ 100 ms at 4 readers): all 4 cells INVALID
The judge marks every cell INVALID because candidate runs did not complete the registered request count. Reasons per cell: request count, reader outside the sender window (4 per affected run), and in `1M-recent` reader errors. Baseline runs were all complete.

| Cell | B p95 (3 rounds) | A p95 (3 rounds) | A requests completed (of 1000) |
|---|---|---|---|
| 1M-recent | 1.6, 1.6, 1.5 ms | 2,875, 3,037, 3,286 ms | 16, 17, 16 |
| 1M-deep | 1.7, 2.0, 1.6 ms | 3,437, 3,368, 3,276 ms | 25, 26, 28 |
| 100k-recent | 1.7, 1.5, 1.7 ms | 4,872, 4,814, 4,331 ms | 8, 8, 9 |
| 100k-deep | 1.7, 1.6, 1.7 ms | 215, 4,213, 217 ms | 1000, 8, 1000 |

- In the A runs, k6 logs request timeouts on `GET /channels/{id}/events?after_seq=…&history_generation=…`, and the 1M A app logs show 48–55 `database_failure` warnings per run on the events route and on `websocket_replay`. The 100k A runs log none and are simply slow.
- R2 (WebSocket replay, report-only): B p95 47–49 ms in every run; A 48 of 100 replays failed in every 1M run, and p95 4.5–4.7 s in the slow 100k runs.
- Even the two complete A runs in `100k-deep` (p95 215 and 217 ms) would miss both the 110 % ratio and the 100 ms limit.
- The fixture ends with `VACUUM (FREEZE, ANALYZE)` in both arms, so stale statistics after loading are not an obvious explanation. That is not yet verified at the plan level.

**Assessment under Q8.** Only the candidate fails to complete, and the baseline is about 1,000× faster on the same host and fixture. Under the approved Q8 condition this is investigated as a candidate-specific regression on the REST gap-fill and WebSocket replay path, not dismissed as an environment effect. The verdict stays INVALID; it is not a PASS and not a FAIL by the registered rules.

**Impact.** The candidate (`f7fe08a`, slice 4 merge) is already on `main`. Unless a later commit changed it, reconnect gap fill on long Channels may be seconds slow or fail in production code. This has not yet been checked on current `main`.

### Part D: #137 timeline (existing target p95 ≤ 100 ms, spread ≤ 10 %)
| Cell | Median B | Median A | A/B | Spread B / A | Status |
|---|---|---|---|---|---|
| PAGE boundary=None | 48.8 ms | 50.1 ms | 1.03 | **10.8 %** / 1.7 % | **INVALID** (B spread above 10 %) |
| PAGE boundary=Some(190000) | 47.7 ms | 49.0 ms | 1.03 | 7.5 % / 2.0 % | PASS |
| SEND boundary=None | 17.5 ms | 19.1 ms | 1.09 | 8.0 % / 11.3 % | report only |
| SEND boundary=Some(190000) | 13.4 ms | 15.7 ms | 1.17 | 18.0 % / 1.6 % | report only |


## Rust/wasm sync core typed deltas (#487, 2026-11-21 JST, Mac)

Formal re-measurement for maintainer condition 6 on #487 (PR #709). The first display and earlier core results are in the [#466 record](#web-rustwasm-sync-core-evaluation-466-2026-11-16-jst). Run 2026-11-21 08:16–08:53 JST in the overnight chain, behind an idle gate (no builds, tests, workers or containers; 5-minute load below 2), with no retries. Apple Silicon Mac, 10 CPUs, 32 GiB, AC power, Node 26.13.1 for every arm.

| Arm | Label | Commit | Command |
|---|---|---|---|
| base | B | `06264eab` (main) | `node --expose-gc web/scripts/measure-wasm-core.ts --core wasm --out <dir>/base --round <n>` |
| PR | W | `c02e1a78` | same; the script is byte-identical to base |
| old TS core | R | `117e75a1` (#466 arm R) | that checkout's #466 script with `--core ts` |

Five rounds of a cyclic Latin square (round 1: base, PR, TS; each later round rotated by one). Each arm's wasm was built before timing and passed `--smoke`. The TS arm ran in the same session by maintainer decision. The protocol inputs changed shape in #547 and #595, so **the TS ratio is cross-harness**.

The chain did not pass `--arm`, so base rounds were written with label W, the same as PR, and the per-arm aggregation failed. With the maintainer's approval, base's label was changed from W to B in a copy, with the originals and their SHA-256 left untouched. Then `node web/scripts/measure-wasm-core.ts --aggregate --out <copy>` ran once over all arms with PR's aggregator, which is byte-identical to base's. All 5 rounds are included, and the targets are unchanged.

Results are medians of rounds with [min–max]. Each change is against B; W and R are compared with B the same way.

| Metric | B (base) | W (PR) | R (old TS, cross-harness) | Target | Status |
|---|---|---|---|---|---|
| `step()` p50 / p95 / p99 (µs), grid + 6,000-step trace | 42.46 / 426.42 / 2150.38 | 25.13 (−40.8%) / 346.25 [345.33–351.92] (−18.8%) / 1493.63 (−30.5%) | 4.79 / 24.08 / 33.38 | p50, p95 ≤ +10% | MET |
| 100 msg/s × 60 s, 8 Channels, p50 / p95 / p99 (ms) | 0.89 / 1.94 [1.90–2.18] / 2.44 | 0.84 / 1.70 [1.67–2.04] (−12.2%, CI −13.1%..+4.4%) / 2.09, queue 0 | 0.62 / 1.39 [1.37–1.61] / 1.77 | p95 ≤ +10%, queue 0 | MET |
| Max sustainable rate (msg/s) | 8000 | 8000 | 8000 | ≥ 500 | MET |
| Bulk p50 / p95 (ms): history 8×50, history 2×200, catch-up 250, catch-up 1000 | 6.82/7.41, 6.85/6.96, 5.10/5.18, 17.70/17.85 | 5.20/5.72, 5.13/5.42, 3.93/4.00, 14.12/14.26 (−19.7% to −24.6%) | 0.19/0.20, 0.12/0.13, 0.16/0.17, 1.01/1.06 | ≤ +10% | INCONCLUSIVE |
| Steady memory, post-GC heap + wasm linear (MiB) | 18.19 | 18.35 (+0.9%; wasm 1728 KiB) | 11.47 | ≤ +10% | MET |
| Peak memory, pre-GC (MiB) | 46.30 | 52.19 (+12.8%; 27 pages) | 44.37 | ≤ +20% | MET |
| Memory growth slope, 2.5k–10k msg | 269.09 B/msg, +0 pages | 255.87 B/msg, +0 pages | 2.39 B/msg, +0 pages | ≤ +64 B/msg, +0 pages | HOLD |

- **Bulk INCONCLUSIVE, not a pass.** Seven of the eight bulk sub-metrics are MET. The eighth, catch-up 250 p95, is INCONCLUSIVE because base's 5-round spread is 19.9%, which is over the 10% noise rule. The cause is base round 4 at 6.17 ms, against 5.14–5.21 ms in the other rounds. That slot ran at 08:38–08:41 with a 5-minute load of 1.57–1.66, before the load rise, so the cause is not determined. PR's five rounds were 3.93–4.21 ms, and every paired delta was between −18.0% and −36.3%.
- **Growth slope HOLD, not a pass.** The target is absolute: at most 64 B/msg and no added wasm pages. W's median is 255.87 B/msg, so it is held. Base is 269.09 B/msg, so the slope predates this PR, which does not make it worse. The old TS core grows 2.39 B/msg. Tracked in #489.
- **Open items.** Both stay open after the merge. The next run of this harness (the #489 re-measurement) re-checks them.
- **Host load.** From 08:43 the 5-minute load rose to 3.5–4.7 because of macOS `mediaanalysisd`; no workers were running. That covers TS round 4 and all of round 5. The rounds 4–5 vs 1–3 comparison below was not pre-registered, so it is report-only, and no round was excluded:
  - `step()` and catch-up 1000 are within about 1–2% in all arms, except base round 4 catch-up at 18.43 ms against about 17.8 ms.
  - 100 msg/s p95 is higher in rounds 4–5 in every arm.
- **Development numbers from phase 1** (not formal; ranges overlapped for 100 msg/s): append p95 86.04 → 39.00 µs, send_ack 82.50 → 34.58 µs, and a Brotli wasm asset of 125,751 → 122,780 bytes. serde-wasm-bindgen was measured and not adopted.

Raw round files, logs and the relabelled copy are in the maintainer's local run directory and are not in Git.

## Summaries moved from docs/measurements.md (2026-11-22, budget for #359)

Verbatim (links rebased to this file), as they stood in `docs/measurements.md` before the move.

### Precompressed web assets (#486)

2026-11-17 JST, `41248ff` plus patch. Same release image’s wasm 131,573 → 103,813 bytes via Caddy and 159,174 → 103,813 via nginx. Evidence for [Brotli sidecars](../docs/decisions/auth.md#auth-accounts-and-tenancy).

Byte comparison used external `node /private/tmp/fk486-transfer.ts`. For candidate checks, `docker build -t fk486-app .`, then `CHECK_COMPOSE_PROJECT=fukulow-security-486 CHECK_COMPOSE_IMAGE=fk486-app CHECK_COMPOSE_ACCEPTANCE=1 node scripts/check-compose-security.ts`. Static TLS, transfer only. [Full record](#precompressed-web-asset-transfer-486-2026-11-17-jst)

### Watermark subscription admission (#478)

2026-11-17 JST (PR #531). All 4,617 reproduced closes in 31 valid matrix runs matched watermark admission rejection. Evidence for splitting delivery tests from capacity under the [admission policy](../docs/decisions/realtime.md#admission-and-timeouts).

At `4fa2ba0^`, run `cargo test --locked -p fukulow-server --lib simultaneous_normal_subscriptions_have_no_internal_error_closes`. Matrix used extra hooks on a shared Mac. Five excluded handshake timeouts. Manual harness in #530. [Full record](#watermark-subscription-admission-investigation-478-2026-11-17-jst)

## Sign-in flood owner impact, Part B alternative method (#359, 2026-11-22 JST, Mac)

These are the 3 runs pre-registered in [comment 7061468527](https://github.com/tkakkie/fukulow/issues/359#issuecomment-7061468527). The B1–B5 criteria are the ones pre-registered in [comment 6979633120](https://github.com/tkakkie/fukulow/issues/359#issuecomment-6979633120) and were not changed.

- **Code:** server `c1456d91` (main at run time, clean tree). The harness is `load/signin-owner.ts` and `load/signin-owner-judgment.ts`, from #722 and #724. Both merged before the runs, and all 3 runs used the same harness hashes.
- **Stack:** a fresh disposable stack per run, pool max 20. The app image was rebuilt from the same commit each run, so the digests differ (`bb6991…`, `836434…`, `d4b7a8…`).
- **Timing:** the runs went one at a time, 02:35–02:44 JST, after the host-idle gate. Each ended with exit 0 and `complete: true`, with no skipped operations.

**Verdict: all of B1–B5 hold in all 3 runs. This is not a formal Part B PASS:** the judgment reports `formal: false` by design, because the original 50/s multi-IP attack was not run. One more qualification on B2 follows below.

### What the owner saw (identical shape in all 3 runs)
- **Attacker:** native sign-in, 10/s from one IP. Only the first 5 wrong passwords reached verification (401, 14–35 ms each, at 30.04–30.42 s). The other 595 got 429 in about 2 ms (max 7.5 ms), without verification.
- **Owner:**
  - B1 started with one correct web sign-in that succeeded at 30.06 s (53.9–54.3 ms).
  - Every owner operation after that got 429 "too many sign-in attempts" until 90.0 s. That is 29 sign-ins and **all 6 password changes made with a valid Session**.
  - The first B2 operation (90.0 s, still inside the 60 s window that ends at about 90.42 s) also got 429.
  - From 92.0 s on, every owner operation succeeded.
- **Lockout:** the owner was locked out for about 58 s, one email-budget window. That is the targeted lockout the throttle already allows (#196). It is not additional Account-row-lock interference.

### Per-run results

| | Run 1 | Run 2 | Run 3 | Criterion |
|---|---|---|---|---|
| B0 owner p50 / p95 (sign-in p50 = V) | 30.2 / 58.5 ms (V 29.7) | 30.5 / 53.4 ms (V 30.2) | 31.0 / 45.0 ms (V 31.0) | |
| **B1** owner statuses | 1×200, 35×429 | 1×200, 35×429 | 1×200, 35×429 | only 200/204/429/503 |
| B1 owner success latency / bound (B0 p95 + 5V) | 53.9 / 206.8 ms | 54.3 / 204.2 ms | 54.3 / 200.0 ms | 0 interfered: **pass ×3** |
| B1 attacker statuses | 5×401, 595×429 | 5×401, 595×429 | 5×401, 595×429 | |
| **B2** owner statuses | 34×200, 7×204, 1×429 | 34×200, 7×204, 1×429 | 34×200, 7×204, 1×429 | no 429 > 60 s after last counted failure |
| B2 owner p95 vs 2× B0 p95 | 50.7 vs 116.9 ms | 52.7 vs 106.7 ms | 51.0 vs 90.0 ms | **pass ×3** (strict reading: see below) |
| B2 sign-in p95 / password change p95 | 34.7 / 52.4 ms | 34.8 / 52.8 ms | 34.8 / 52.3 ms | |
| **B3** peak waiters on X's row B0/B1/B2 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | ≤ 7 |
| B3 peak app-role DB connections B0/B1/B2 | 4 / 4 / 4 | 3 / 4 / 4 | 3 / 4 / 4 | ≤ B0 + 7 and < 20: **pass ×3** |
| Pool (app counters): max in use, acquires, acquire timeouts, waits > 1 s | 1, 1,138, 0, 0 | 1, 1,138, 0, 0 | 1, 1,138, 0, 0 | |
| **B4** Organization B reads | 320/320 | 320/320 | 320/320 | 100% |
| B4 reads p95 B0 / B1 / B2 vs bound | 8.9 / 7.0 / 7.2 vs 17.8 ms | 8.3 / 6.7 / 7.3 vs 16.7 ms | 9.1 / 7.0 / 7.4 vs 18.3 ms | **pass ×3** |
| **B5** client timeouts, 5xx, pool timeouts, panics, DB failures | 0, 0, 0, 0, 0 | 0, 0, 0, 0, 0 | 0, 0, 0, 0, 0 | **pass ×3** |

### B2 qualification (reported, not re-judged)
The pre-registered B2 wording admits two readings: "all succeed" and "no 429 more than 60 s after the last counted failure". The judgment code was fixed before the runs. It applies the second reading in the B2 check and reports the first as `b2Strict`.
- **Window reading (the B2 check):** pass in all 3 runs. The single B2 429 ended at 90.0 s, while the window ran until about 90.42 s.
- **Strict reading (`b2Strict`):** false in all 3 runs, because of that same 429.

The cause is the phase timing, not the lock. B2 starts 60 s after B1 starts, but the last counted failure came 0.42 s into B1.

### Not tested by this method, and limits
- **The 50/s multi-IP attack**, where the per-IP budget never binds, was not run (maintainer decision: no IP-evading tool). The per-IP budget did not bind here either: the email budget (5) stopped the attacker first.
- **The Account row lock was barely exercised.**
  - The 5 counted attempts arrived about 100 ms apart and each took 14–35 ms, so they did not overlap one another.
  - In-flight concurrency at the lock was about 1, not the 5 that the email reservation allows, nor 16.
  - Peak waiters = 0 therefore does not test the B3 waiter bound of ≤ 7.
- **Lock waits can be missed between samples.** The lock/connection sampler ran every 233 ms (median; max 243 ms; target 200 ms), so a wait shorter than that can fall between samples. The one owner sign-in that overlapped the first attacker verification took about 54 ms vs a B0 sign-in p50 of about 30 ms. That is consistent with one queued verification, but no waiter was observed (inference, not verified).
- **Not exercised:**
  - password admission 503 (none occurred);
  - revoke-others;
  - native sign-in by the owner (the owner used web sign-in; the attacker used native, so cross-route sharing of the email budget was exercised).
- **Mac-relative:** the stack trusts a client-IP header that only the test stack trusts. These are not production results.
- **Supporting evidence:** the PR #624 deterministic race tests cover the concurrent interleavings this load does not reach. Their DB connection peak is polled, so it is a lower bound.

### Remaining risks
1. **A cheap, sustained owner lockout.** Five wrong passwords per 60 s from a single IP lock the owner out of web sign-in and out of password change, even from an existing Session. The attacker can renew this indefinitely. #196 accepts a one-window lockout, but these runs show it costs the attacker almost nothing to repeat, and it also blocks the owner's own recovery action.
2. **Concurrent verification on one Account is unmeasured under load.** This method does not show how long the owner waits and how many connections are held when up to 5 reserved attempts verify concurrently behind the row lock. Only PR #624's tests cover it.
3. **Pool use under concentrated attack.** Part A (spread over 1,000 Accounts) peaked at 8–9 of 20 connections. Many Accounts each under concurrent attempts, which is the multi-IP case, is untested.

### Proposed further checks (no server change in this Issue)
- **A. Single-IP burst at window open.** Send 16 concurrent wrong passwords for X from one IP at the moment the email window reopens, while the owner signs in. This needs no IP evasion and puts up to 5 reserved attempts on the row lock at once. That tests the B3 waiter bound and the B1 latency bound.
- **B. Exact lock-wait measurement.** For A, record lock waits server-side, for example Postgres `log_lock_waits = on` with a low `deadlock_timeout` in the disposable stack only, or sample at ≤ 20 ms. Use this instead of the 233 ms poll.
- **C. Owner mix.** Add native sign-in and revoke-others for the owner, so that every operation sharing the budget is covered.
- **D. Decision review.** Decide whether password change from a valid Session should keep sharing the email failure budget (risk 1). If not, that is a spec/decision change in its own Issue.

### Verdict (maintainer decision, 2026-11-22)
Recorded as non-formal Part B alternative evidence, not a formal Part B PASS. Both B2 readings stand: the window reading passes in all 3 runs and `b2Strict` is false in all 3. Further checks A–C: #756. Decision D (password change sharing the email budget): #757. #359 stays open until #756 is reviewed.


## Replay page generic plan (#515 F1, 2026-11-23 JST, Mac, diagnostic)

Diagnostic only, never evidence, no PASS/FAIL. Night 3 stays 3 FAIL and 1 INVALID. The fixture and settle steps are the [515-replay](../load/sql-probes/515-replay/README.md) recorded fixture (checksum `051bebdad7a83e4bd3abec00c2e05cb2`), with A `4542f54`, PostgreSQL 18.6, `fukulow_app` with RLS active, `statement_timeout=10s` and `jit=off`. The ad hoc psql and HTTP drivers were local, and their raw data is not stored.

**Cause.** In the 2026-11-23 app-path diagnostic, the A page statement was 0.39 ms slower than B at p50, the largest A − B component. PostgreSQL re-plans it on every execution: `pg_prepared_statements` showed generic 0 / custom 510 per block. Its generic cost estimate is about 2,896, against 485–572 for the custom plan. Warm EXPLAIN ANALYZE medians (n = 40, two repeats):

| Statement | Planning (ms) | Execution (ms) |
|---|---:|---:|
| A page | 0.37 | 0.19 |
| B page | 0.12 | 0.06 |
| A log page only | 0.04–0.05 | 0.04–0.05 |
| A log + hydration | 0.08 | 0.13–0.14 |
| + Mentions | 0.26–0.27 | 0.18 |
| + visibility | 0.19–0.21 | 0.16 |

Not identified: why Mentions and visibility plan this slowly inside A's nesting, when B's page with Mentions plans in 0.12 ms.

**Change.** `authorized_page` (REST events and WebSocket authorized replay) runs its unchanged statement in a read-only transaction with `SET LOCAL plan_cache_mode = force_generic_plan`. BEGIN and SET share one round trip, and ROLLBACK ends the setting. Every timing below used REPEATABLE READ. After review, the maintainer moved it to READ COMMITTED so the snapshot is taken at execution, not at Parse. That variant was not timed. With a forced generic plan, the shape matches the custom plan:
- channel_log uses a primary-key range;
- each Message is looked up per row through `messages_org_channel_id_key`, with no Organization-wide scan;
- Mentions use an index per page row.

The gap-fill `replay_page` is not on the measured path and is unchanged.

**SQL timing.** Prepared EXECUTE round trips in the DB container, 4 alternating blocks of n = 500. p50 / p95 ms:

| Variant | 1M-recent | 1M-deep | 100k-recent |
|---|---|---|---|
| Autocommit | 0.56–0.59 / 0.59–0.69 | 0.65–0.69 / 0.71–0.78 | 0.57–0.58 / 0.61–0.63 |
| Transaction (sum of 3) | 0.30–0.33 / 0.35–0.40 | 0.38–0.40 / 0.46–0.51 | 0.30–0.31 / 0.35–0.37 |

Dropped: a range read in place of the 51 Message probes. It went generic only on a cost margin (5,503 vs 8,783 estimated) and stayed custom on 100k-recent (0.59–0.61 ms).

**HTTP.** A control vs A + F1, both unpatched images built from `4542f54`, with the 515-app fixture and client checks and the app over the Compose bridge. Two cells, 4 alternating blocks of 50 after 10 warmups. p50 / p95 ms, with block p50 ranges:

| Cell | Control | F1 |
|---|---|---|
| 1M-recent | 1.676 / 2.733 (1.573–2.001) | 1.329 / 1.724 (1.276–1.400) |
| 1M-deep | 2.052 / 2.694 (1.972–2.295) | 1.451 / 1.762 (1.407–1.517) |

The deep saving beyond the measured planning difference is not identified.

**Reproduction (functional verification only).** The SQL and HTTP timings above cannot be reproduced: the drivers and raw data were not kept. The tests below check function, not performance: plan shape and bounds, generic planning, snapshot timing, and connection state after errors and cancellation.
- `server/src/messages/tests/replay_plans.rs`: `replay_hydration_work_is_bounded_by_page_positions` (now with Mentions), `authorized_page_plans_generically_without_leaking_the_setting` and `authorized_page_denies_a_removal_committed_between_parse_and_execution`.
- `server/src/messages/tests/page_mentions.rs`: Mention index keys under a skewed multi-Organization fixture, and the REST 201-row lookahead.
- `server/src/database/tests/generic_plan.rs`: helper errors, failed SET LOCAL or ROLLBACK, and cancellation.

- Results (moved from `docs/measurements.md`): [SQL result](https://github.com/tkakkie/fukulow/issues/515#issuecomment-7071300064) · [App result](https://github.com/tkakkie/fukulow/issues/515#issuecomment-7089274168)

## Sign-in burst owner impact (#756, #359, 2026-11-23 JST, Mac)

The 3 formal runs of the #756 burst method, pre-registered in [comment 7075307714](https://github.com/tkakkie/fukulow/issues/756#issuecomment-7075307714) and approved by the maintainer on 2026-11-22 ([comment 7079651809](https://github.com/tkakkie/fukulow/issues/756#issuecomment-7079651809)). B1–B5 are the #359 criteria ([comment 6979633120](https://github.com/tkakkie/fukulow/issues/359#issuecomment-6979633120)); A0, C1 and C2 are new in #756. The four #785 evidence tolerances (owner late 5 ms, clock 1,000 ms, sampler gap 100 ms, log stamp 1 ms) were approved before the runs ([comment 7080161589](https://github.com/tkakkie/fukulow/issues/756#issuecomment-7080161589)). No criterion, threshold, tolerance or load condition changed after any run. Result comment: [7089274460](https://github.com/tkakkie/fukulow/issues/756#issuecomment-7089274460). It follows the [2026-11-22 Part B alternative runs](#sign-in-flood-owner-impact-part-b-alternative-method-359-2026-11-22-jst-mac), whose limits (lock barely exercised, 233 ms poll) #756 followed up.

- **Code:** harness checkout `4e4b4b8b` (main after #785 merged, clean tree), `--recorded --harness-commit 4e4b4b8b4d6c65446231c9e439950d2dde7d604e`. Server `b4796346` (`origin/main` at run time, built from `git archive`), the same in all 3 runs; a merge freeze on `main` held from the rehearsal to the end of run 3. App image digests differ per build (`feb8bb…`, `c9524d…`, `00d682…`).
- **Stack:** a fresh disposable stack per run, pool max 20, PostgreSQL 18.6 with `log_lock_waits=on`, `deadlock_timeout=10ms`, `log_line_prefix=%m [%p] ` (disposable stack only, maintainer-approved). Node v26.13.1.
- **Load:** B0 60 s; 3 bursts of 16 native sign-ins with wrong passwords from 10.0.0.1 at 60.0 s, then 60.2 s after each previous admitted send; owner (10.0.0.2) sign-ins at odd seconds, password change / revoke-others every 5 s from Session S0, plus one authenticated operation 10 ms after each admitted burst send; Organization B reads 2/s; B2 70 s.
- **Timing (JST, 2026-11-23):** rehearsal 02:20:48–02:22:44; run 1 02:23:03–02:28:33; run 2 02:28:34–02:34:05; run 3 02:34:08–02:40:38. Each formal run exited 0 with `evidence: true`.
- **Host:** the single Mac, one run at a time under `runs/HOST-BUSY`. Preflight P passed before the rehearsal and each run (pinned Node, clean pinned harness, `origin/main` unchanged, no containers, port free, no workers, AC power, low power mode off). Host-vs-container clock skew 90 / 95 / 97 / 104 ms (< 500 ms); 1-minute load average at preflight 3.53 / 3.12 / 2.07 / 0.91.

**Verdict: aggregate PASS.** `signin-owner-burst-aggregate.ts` over the three runs: `outcome: PASS`, `valid: 3`, verdicts `holds` ×3, no failures, matching harness and server commits.

### Rehearsal (setup check, not evidence)
1 burst, B0 40 s, `SERVER_REF` = `b4796346`. Verdict `inconclusive` with reasons exactly `A0 failed`, as expected (A0 needs 3 bursts). Gate R passed: `peakPids` 3, clock bound ±1.266 ms over 3 brackets, minimum wait start margin 4.28 ms, lock log complete, sampler median 19.93 ms and max gap 28.7 ms. B4 did not pass in the rehearsal (read p95 B1 18.56 ms vs bound 16.94 ms over 101 reads); this is a criterion result of the 1-burst rehearsal, not a setup failure, and is not evidence either way. The formal runs were judged on their own data.

### Per-run results

| | Run 1 | Run 2 | Run 3 | Criterion |
|---|---|---|---|---|
| **A0** counted (401) per burst; re-sends | 5, 5, 5; 0 | 5, 5, 5; 0 | 5, 5, 5; 0 | exactly 5 |
| A0 burst-time owner operation sent (offset after admitted send) | 3/3 (13.3, 13.1, 13.7 ms) | 3/3 (13.7, 13.9, 13.0 ms) | 3/3 (13.1, 13.1, 13.9 ms) | all sent |
| A0 peak attributed pids per burst | 3, 3, 3 | 3, 4, 3 | 3, 3, 3 | ≥ 2 in ≥ 2 of 3 |
| Clock bound per burst (ms) | ±1.032, ±0.868, ±0.922 | ±1.517, ±0.863, ±0.860 | ±1.404, ±0.836, ±0.882 | |
| B0 owner p95; V (sign-in p50) | 52.23; 35.11 ms | 52.70; 33.79 ms | 52.72; 34.38 ms | |
| **B1** owner operations interfered (bound B0 p95 + 5V) | 0 of 130 (227.8 ms) | 0 of 130 (221.6 ms) | 0 of 130 (224.6 ms) | 0 |
| B1 owner statuses | 20 password 204, 19 revoke 204, 1 web sign-in 200, 90 sign-ins 429 | same | same | only 200/204/429/503 |
| B1 attacker statuses | 15×401, 33×429 | 15×401, 33×429 | 15×401, 33×429 | |
| **B2** owner success; in-window / late 429; p95 vs B0 p95 (bound 2×) | 49/49; 0 / 0; 52.48 vs 52.23 ms | 49/49; 0 / 0; 52.34 vs 52.70 ms | 49/49; 0 / 0; 51.45 vs 52.72 ms | `b2Strict` true ×3 |
| **B3** waiters (log, sampler); connections B0/B1/B2 | 3 (3, 3); 4/6/6 | 4 (4, 3); 4/6/6 | 3 (3, 3); 4/6/6 | ≤ 7; ≤ B0 + 7 and < 20 |
| **B4** reads; p95 B1 / B2 vs bound | 623/623; 7.07 / 6.80 vs 17.90 ms | 623/623; 7.25 / 7.17 vs 17.50 ms | 623/623; 7.44 / 7.14 vs 16.56 ms | 100 %, ≤ bound |
| **B5** client timeouts, 5xx, pool timeouts, panics | 0, 0, 0, 0 | 0, 0, 0, 0 | 0, 0, 0, 0 | 0 |
| **C1** B1 password change / revoke-others 204 | 39/39 | 39/39 | 39/39 | all 204 |
| **C2** over bound (password, revoke bound) | 0 of 39 (230.3, 212.3 ms) | 0 of 39 (223.6, 205.9 ms) | 0 of 39 (225.2, 206.6 ms) | 0 |
| C2 B0 samples password / revoke; B0 p95 | 6 / 6; 54.74 / 36.76 ms | 6 / 6; 54.67 / 36.96 ms | 6 / 6; 53.34 / 34.74 ms | ≥ 4 each |
| B1 owner authenticated max latency; burst-time ops | 101.8 ms; 101.8, 66.1, 99.3 ms | 98.6 ms; 98.6, 76.6, 98.5 ms | 105.3 ms; 105.3, 72.5, 99.1 ms | |
| Burst-time ops total queuing delay (latency − B0 p50 of kind) | 49.6, 31.9, 47.1 ms | 46.1, 43.5, 46.1 ms | 53.1, 39.1, 46.9 ms | reported |
| Pool (app counters): max in use, acquires, timeouts, waits > 1 s | 1, 2,191, 0, 0 | 2, 2,191, 0, 0 | 2, 2,191, 0, 0 | |

Burst-time operations alternated password change, revoke-others, password change (bursts 1–3).

### Lock waits on X's row (PostgreSQL log, `deadlock_timeout=10ms`)
Each run logged 15 waits during the workload, 5 per burst (plus 1 setup-probe wait before the workload, excluded). In every burst, 4 waits were attacker sign-ins and 1 was the burst-time owner operation; all were attributed through the sampler's query text (`whoSource: sampler`), with no unknown, unparsed or unmatched lines.

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Waits (all acquired) | 15 | 15 | 15 |
| Wait ms, min / p50 / max (nearest rank) | 12.6 / 36.7 / 59.1 | 18.5 / 37.9 / 60.2 | 18.5 / 37.7 / 60.8 |
| Max wait per burst (ms) | 53.56, 51.16, 59.06 | 53.11, 51.55, 60.19 | 56.15, 45.09, 60.80 |
| Owner wait per burst (ms) | 36.51, 22.50, 36.73 | 36.31, 35.85, 36.72 | 39.65, 33.92, 37.06 |
| Wait start after the burst's first counted send (ms, minimum) | 4.35 | 3.01 | 3.77 |
| Sampler: rows, median / max interval (ms) | 15,575, 19.95 / 29.33 | 15,575, 19.85 / 35.54 | 15,575, 19.83 / 30.84 |
| Logging: lines, bytes, deadlock checks, acquired messages | 198, 20,315, 24, 24 | 205, 21,027, 25, 25 | 205, 21,022, 25, 25 |

Waits took the tuple form, the transaction form or both (merged per pid), so both parser forms were exercised. The per-wait arrays are in each run's `results.json` (`waits`, `judgment.a0.locks`).

### Limits
- **Mac-relative, single host, 3 runs:** one Mac, fresh disposable stack, a client-IP header trusted only on the test stack; no confidence interval. Not production evidence.
- **Clock:** waits are placed on the request timeline through PostgreSQL clock brackets (bound ±0.84–1.52 ms per burst) and 1 ms log stamps (`%m` truncates). The delay between PostgreSQL computing a wait and stamping its line, and a monotonic offset between brackets, are accepted risks (#785). The minimum start margin (3.01 ms) exceeded the widest bound.
- **Peak 4 in run 2 burst 2:** the code path admits at most 3 waiters (`PASSWORD_CONCURRENCY = 4`). The 4-pid instant is where one sign-in's wait ended (log stamp …551) and another's reconstructed start was …550.72, an overlap inside the 1 ms stamp resolution; it may not be a real 4-way wait. B3 (≤ 7) and A0 (≥ 2) hold either way.
- **Logging effect:** `deadlock_timeout=10ms` runs a deadlock check on each wait over 10 ms (24–25 per run), which may lengthen those waits slightly; no run without the logging was made. Waits under 10 ms are not logged.
- **C2 baseline:** B0 p95 of 6 samples per kind is close to the max.
- **Owner sign-in during B1:** 90 of 91 owner sign-ins got 429 in every run. This is the throttle-allowed shared email budget (B1 counts it as not interfered); it is the lockout tracked in #757, not row-lock interference.
- **Not covered:** the 50/s multi-IP attack (declined), password admission saturation (no 503), production network or proxy, a stolen-Session attacker (#760 deterministic tests).
- **Raw data:** run directories (`status.json`, `results.json`, `metadata.json`, `server-evidence.json`), the aggregate and the chain log are kept outside Git on the maintainer's Mac and may be removed later.

Reproduce with `node load/signin-owner-burst.ts --recorded --harness-commit <SHA> --out <new absolute dir>` ×3 under the #769 pre-run gates (plan review [comment 7081883602](https://github.com/tkakkie/fukulow/issues/756#issuecomment-7081883602)), then `node load/signin-owner-burst-aggregate.ts <run1> <run2> <run3>`.

## wasm preload (#954, 2026-11-25)

PR #962 adds a wasm preload. It ran on 2026-11-25 09:26–09:57 JST on the Mac (M5) with Docker Desktop, the Caddy profile and Node 26.13.1, under the PR's pre-registration (#466 first-display conditions, the same 8 cells, 5 runs per cell).
- **Arms:**
  - B is `main` at `bef3963d`.
  - A is the PR head `2f587237`, which is that `main` merged in.
- **Images:** `fukulow-954:{before,after}` were built once before timing.
- **Rounds:** 5 interleaved rounds, B/A in round 1 with the order swapped each round. No cell was INCONCLUSIVE, so the extension to 9 rounds did not run.
- **Host:** AC power on before and after every arm. Load average 1.02–3.09; Spotlight indexing raised it before timing, and timing started at 2.66.

**Statistics:**
- Per cell: the median of the round p50 and p95 values, and the paired round-delta p50 with a bootstrap 95% CI (median of deltas, 10,000 resamples, fixed seed).
- Target 1 (MET): the CI is entirely below 0.
- Target 2, at most +5.0%:
  - MET when the CI upper bound is at most +5.0% of B's p50;
  - MISSED when the CI lower bound is above +5.0%;
  - INCONCLUSIVE otherwise.

Result: **Target 1 MISSED on both routes. Target 2 MISSED for throttled cold FCP on both routes.** MAC-RELATIVE.

| Cell | Metric | B p50 / p95 | A p50 / p95 | Change | Paired Δ p50 (95% CI), ms | Target | Status |
|---|---|---:|---:|---:|---|---|---|
| `/` unthrottled cold | FCP | 56.0 / 60.0 | 56.0 / 56.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/` unthrottled cold | Timeline | 443.2 / 449.0 | 104.3 / 106.1 | -76.5% | -335.8 (-358.2 to -318.2) | <= +5.0% | MET |
| `/` unthrottled warm | FCP | 52.0 / 56.0 | 52.0 / 52.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/` unthrottled warm | Timeline | 435.5 / 454.0 | 99.0 / 104.3 | -77.3% | -335.5 (-369.5 to -330.7) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled cold | FCP | 56.0 / 60.0 | 56.0 / 56.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled cold | Timeline | 442.6 / 444.9 | 104.4 / 106.1 | -76.4% | -338.3 (-350.9 to -325.1) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled warm | FCP | 52.0 / 56.0 | 52.0 / 52.0 | +0.0% | 0.0 (0.0 to 0.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled warm | Timeline | 432.6 / 440.6 | 100.8 / 422.7 | -76.7% | -331.4 (-341.9 to -326.0) | <= +5.0% | MET |
| `/` throttled cold | FCP | 1028.0 / 1036.0 | 1584.0 / 1596.0 | +54.1% | 564.0 (548.0 to 580.0) | <= +5.0% | MISSED |
| `/` throttled cold | Timeline | 3635.0 / 3652.0 | 3724.4 / 3732.6 | +2.5% | 85.8 (80.0 to 101.1) | improves, CI < 0 | MISSED |
| `/` throttled warm | FCP | 240.0 / 244.0 | 244.0 / 244.0 | +1.7% | 4.0 (0.0 to 8.0) | <= +5.0% | MET |
| `/` throttled warm | Timeline | 2388.8 / 2398.3 | 2373.8 / 2398.0 | -0.6% | -15.0 (-23.4 to 0.7) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled cold | FCP | 1024.0 / 1032.0 | 1588.0 / 1596.0 | +55.1% | 564.0 (556.0 to 572.0) | <= +5.0% | MISSED |
| `/o/:org/c/:channel` throttled cold | Timeline | 3635.3 / 3644.0 | 3719.1 / 3727.1 | +2.3% | 81.9 (72.4 to 112.8) | improves, CI < 0 | MISSED |
| `/o/:org/c/:channel` throttled warm | FCP | 240.0 / 244.0 | 240.0 / 248.0 | +0.0% | 4.0 (-4.0 to 8.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled warm | Timeline | 2377.9 / 2399.9 | 2368.2 / 2386.3 | -0.4% | -10.2 (-23.2 to -6.5) | <= +5.0% | MET |

**Reading:**
- **Throttled cold:** the wasm fetch ends about 200 ms earlier (`wasmEndMs` p50 about 1,795 → 1,595 ms). But on the 1.6 Mbps profile the preload competes with the critical CSS and JS, so FCP moves out to about the wasm end (+564 ms), and Timeline is 82–86 ms later. That is the opposite of the expected 0.4–0.8 s improvement.
- **Unthrottled:** Timeline improves by about 335 ms (−77%) on every unthrottled cell, and warm throttled cells are unchanged.
- **Outlier:** one unthrottled warm `/o/:org/c/:channel` round had a Timeline p95 of 422.7 ms in A; the median p50 is unaffected.

**Raw data:** per-arm `results.json` and `run.log`, the chain log and `fp-evaluation.json` are kept outside Git on the maintainer's Mac. sha256 values:
- `chain.ts` `2be6a769…`
- `chain.log` `78aa63eb…`
- `fp-evaluation.json` `18e2ecba…`

Reproduce each arm with `FIRST_PAINT_IMAGE=fukulow-954:<arm> FIRST_PAINT_RUNS=5 node web/scripts/first-paint.ts`, interleaved as above.

## Early Channel list (#954 PR-1, 2026-11-25)

PR #978 starts the Channel list read at startup. It ran on 2026-11-25 11:00–11:31 JST on the Mac (M5) with Docker Desktop, the Caddy profile and Node 26.13.1. It followed the plan fixed on the PR before any run: PR #962's conditions, the same 8 cells, 5 runs per cell and the same statistics.
- **Arms:** B is `main` at `8a460b99`. A is the PR head `b9b801ed`, which is that `main` merged in.
- **Images:** `fukulow-978:{before,after}` were built once before timing.
- **Rounds:** 5 interleaved rounds, B/A in round 1 with the order swapped each round. No cell was INCONCLUSIVE, so the extension to 9 rounds did not run.
- **Host:** AC power on before and after all 10 arms. Load average 1.56–3.35; timing started at 2.93.

Result: **Target 1 MET on both routes. Target 2 MET in every other cell.** MAC-RELATIVE.

| Cell | Metric | B p50 / p95 | A p50 / p95 | Change | Paired Δ p50 (95% CI), ms | Target | Status |
|---|---|---:|---:|---:|---|---|---|
| `/` unthrottled cold | FCP | 60.0 / 60.0 | 56.0 / 56.0 | -6.7% | -4.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/` unthrottled cold | Timeline | 441.4 / 446.3 | 105.0 / 106.6 | -76.2% | -336.7 (-347.6 to -331.7) | improves, CI < 0 | MET |
| `/` unthrottled warm | FCP | 52.0 / 56.0 | 52.0 / 52.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/` unthrottled warm | Timeline | 438.4 / 440.9 | 100.0 / 101.6 | -77.2% | -339.0 (-341.1 to -330.5) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled cold | FCP | 56.0 / 60.0 | 56.0 / 56.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled cold | Timeline | 442.3 / 445.4 | 105.7 / 422.7 | -76.1% | -336.4 (-337.7 to -329.1) | improves, CI < 0 | MET |
| `/o/:org/c/:channel` unthrottled warm | FCP | 52.0 / 52.0 | 52.0 / 52.0 | +0.0% | 0.0 (-4.0 to 0.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` unthrottled warm | Timeline | 434.9 / 439.1 | 101.8 / 104.7 | -76.6% | -333.2 (-336.2 to -326.6) | <= +5.0% | MET |
| `/` throttled cold | FCP | 1032.0 / 1044.0 | 1032.0 / 1040.0 | +0.0% | 0.0 (-8.0 to 4.0) | <= +5.0% | MET |
| `/` throttled cold | Timeline | 3649.5 / 3657.0 | 2644.2 / 2654.0 | -27.5% | -1001.7 (-1011.5 to -997.4) | <= +5.0% | MET |
| `/` throttled warm | FCP | 240.0 / 244.0 | 240.0 / 248.0 | +0.0% | 0.0 (-4.0 to 8.0) | <= +5.0% | MET |
| `/` throttled warm | Timeline | 2390.1 / 2405.3 | 2376.4 / 2397.6 | -0.6% | -16.5 (-30.5 to 1.6) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled cold | FCP | 1040.0 / 1044.0 | 1040.0 / 1048.0 | +0.0% | 0.0 (-8.0 to 8.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled cold | Timeline | 3640.8 / 3652.0 | 2652.2 / 2661.6 | -27.2% | -990.7 (-998.6 to -983.1) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled warm | FCP | 240.0 / 248.0 | 240.0 / 244.0 | +0.0% | -4.0 (-8.0 to 0.0) | <= +5.0% | MET |
| `/o/:org/c/:channel` throttled warm | Timeline | 2389.6 / 2393.7 | 2377.4 / 2389.7 | -0.5% | -7.5 (-26.2 to 1.6) | <= +5.0% | MET |

**Reported, not gated (fixed before the run):**
- **Throttled cold Timeline against the Issue's expected 0.4–0.8 s:** about -1.0 s on both routes (`/` -1,001.7 ms, `/o/:org/c/:channel` -990.7 ms). That is more than expected; the plan had expected no throttled gain, because three Channel list reads gate it.
- **Startup Channel list reads** (per round, B → A):

| Cell | B | A |
|---|---|---|
| `/` unthrottled cold / warm | 3,3,3,3,3 / 3,3,3,3,3 | 2,2,2,2,3 / 2,2,3,2,3 |
| `/o/:org/c/:channel` unthrottled cold / warm | 3,3,3,3,3 / 3,3,3,3,3 | 3,3,2,3,2 / 2,3,2,3,2 |
| `/` throttled cold / warm | 3,4,4,3,3 / 3,3,3,3,3 | 2,2,2,2,2 / 3,4,4,3,3 |
| `/o/:org/c/:channel` throttled cold / warm | 3,4,3,3,3 / 3,3,3,3,3 | 2,2,2,2,2 / 3,4,3,3,3 |

**Reading:**
- Throttled cold cells drop to 2 reads in every round, which matches the -1.0 s. Warm throttled cells keep 3–4 reads and do not change.
- **Residual tail:** on `/o/:org/c/:channel` unthrottled cold, rounds 1, 2 and 4 each had one run with the B-like Timeline (round p95 422.7, 443.3, 438.7 ms against p50 about 105 ms). Each of those rounds shows a third read in A, but other cells with 3 reads in A show no tail, so a third read is necessary but not sufficient for it. The review traced the third read to a coalescing race between the connect-edge refresh and `activity_ready`. The p50 gate is unaffected.

**Raw data:** per-arm `results.json` and `run.log`, the chain log and `fp-evaluation.json` are kept outside Git on the maintainer's Mac. sha256 values:
- `chain.ts` `b3e6314f…`
- `chain.log` `60dc95dc…`
- `fp-evaluation.json` `84136e83…`

Reproduce each arm with `FIRST_PAINT_IMAGE=fukulow-978:<arm> FIRST_PAINT_RUNS=5 node web/scripts/first-paint.ts`, interleaved as above.

## Ubuntu host qualification (#796, 2026-11-25)

Superseded summary from `docs/measurements.md`, kept verbatim:

> **#796:** first FAIL stands. Control INVALID (F1 CPU 0). Option A `e54d8d0a` STOPped at idle reference 1 (CPU 6 755 ms, CPU 0 586 ms per 120 s). Each stage needs a go. Go B needs reviewed floors.

Formal qualification: three runs, each once with no rerun, at harness `2b441bd9`. Each run had its own go (Go B). `stability.ts --stage formal` against the frozen floors gave PASS, with no reasons. The limits are pre-registered in `load/sql-probes/519-unread-counts/stability-chain.ts` and were unchanged.

| Run | current TPS | current WAL B/send | final TPS | final WAL B/send | max Tctl |
|---|---|---|---|---|---|
| formal-1 | 7,420.4 | 1,787.2 | 6,209.9 | 2,025.8 | 52.3 °C |
| formal-2 | 7,369.8 | 1,787.5 | 6,194.9 | 2,021.9 | 53.6 °C |
| formal-3 | 7,413.1 | 1,787.2 | 6,200.1 | 2,027.8 | 53.6 °C |

- **Spread.** TPS spread was 0.68 % for current and 0.24 % for final, against a 5 % limit. WAL/send spread was 0.017 % for current and 0.29 % for final, against a 2 % limit.
- **Starting temperatures.** formal-1 started from a cold idle host: the cool-down gate read 18.4 °C and the host record read 18.8 °C. formal-2 and formal-3 started at 45–46 °C.
- **Clean-up.** Every run left 0 containers.
- **Evidence.** Result: [comment 7164817955](https://github.com/tkakkie/fukulow/issues/796#issuecomment-7164817955). Report SHA-256 `cb639ff1…`, kept on the host.

## d3r Message search rehearsal (#689, 2026-11-23 JST, Mac)

Superseded summary from `docs/measurements.md` (the formal PASS stays there), kept verbatim:

> The 2026-11-23 JST **rehearsal** recorded 299,830,174 term rows, 28.5 GB `message_search_terms` table, 34.8 GB lookup index, 2.3 GB maintenance index, 1.69 TB backfill WAL and 67.5 GB `pg_basebackup` archive. [Rehearsal record](https://github.com/tkakkie/fukulow/issues/689#issuecomment-7089274722)

## Raw-data notes (#515 slice 5, #519 A3)

Removed from both sections of `docs/measurements.md` (covered by its header's raw-data line), kept verbatim:

> Raw data not stored (R2 not set up). SHA-256 and retention end n/a.

## Readiness connection setup (#1066, 2026-11-26, Ubuntu)

Maintainer go 2026-11-26 (#1066). Decision rule fixed before any results: p99.9 under 50 ms both idle and under load -> option 3 (document the constraint); otherwise the maintainer chooses option 1 (`min_connections(1)`) or option 2.

- **Harness.** PR #1079 at `b730f181`, detached worktree on the Ubuntu host in the #796 boot state (boost 0, performance profile, `fukulow796.slice`). Full-size rehearsal first (launcher exit 0, verdict option 3), then one recorded run (launcher exit 0).
- **Path.** `measure_conn_setup` runs in the app container against `db:5432` on the Compose backend network with SCRAM-SHA-256 and the app startup parameters. It times `pool.acquire()` from a lazy pool verified empty before each sample, the path `database::ready` takes with no idle connection.
- **Load.** The #351 light profile; 960/960 sends offered and accepted, every loaded sample inside the offered window.

| State | Samples | p50 ms | p99 ms | p99.9 ms | Max ms | >= 200 ms |
|---|---:|---:|---:|---:|---:|---:|
| idle | 1000 | 3.04 | 4.00 | 4.69 | 5.34 | 0 |
| loaded | 1000 | 3.16 | 4.12 | 4.75 | 4.82 | 0 |

- **Verdict.** Option 3: p99.9 about 4.7 ms in both states, about 40x under the 200 ms readiness bound.
- **Limits.** One host, one recorded run, local Compose network; no production database exists yet. The VPS idle repeat waits for #431.
- **Evidence.** [Result comment](https://github.com/tkakkie/fukulow/issues/1066#issuecomment-7203718181). Raw samples on the host: `idle.jsonl` SHA-256 `7a53dc641fa7c46d…`, `loaded.jsonl` `0005f8e0dbb4b52c…`.

## wasm merge Map (#488, 2026-11-27, Mac)

[Pre-registration](https://github.com/tkakkie/fukulow/issues/488#issuecomment-7196115679) · [Result](https://github.com/tkakkie/fukulow/issues/488#issuecomment-7198767241) · [Cause](https://github.com/tkakkie/fukulow/issues/488#issuecomment-7205140175). Harness `web/scripts/measure-wasm-core.ts` (#466/#487), Node 26.13.1. Arms: B = main `aca632bc`, W = PR #1073 `ff681721` (lazy per-Channel Map of prior Messages on every splice), R = #466 TS `117e75a1`. INCONCLUSIVE after 5 rounds, so the pre-committed extension to 9 rounds ran. 27 runs exited 0, G3 passed.

| Metric | W vs B (median paired delta, 9 rounds) | Status |
|---|---|---|
| `step()` p50 / p95 / p99 | +20.7% (CI +18.6% to +25.9%) / -0.1% / +0.5% | MISSED (p50) |
| Sustained 100 msg/s p95 | -3.5%, queue 0 | MET |
| Max sustainable rate | 8000 msg/s (B and W) | MET |
| Bulk receipt | -9% to -20% on every sub-metric | INCONCLUSIVE (`baselineNoisy` on 4) |
| Steady / peak memory | -0.2% / -24.9% | MET |
| Growth slope | 252.7 B/msg, +0 pages (B 257.2) | HOLD |

- W was slower than B in `step()` p50 in every round (+17.5% to +26.2%, about +5.2 µs on 25.2 µs).
- Deviation: rounds 4–6 ran on battery power. AC-only rounds alone are all above +10%, so the verdict does not depend on them.
- Likely cause: the Map was built even for single-Message splices. The fix keeps `find` below 8 inserted Messages per Channel (`3482ee02`).

**Re-measurement of the fix** ([updated pre-registration](https://github.com/tkakkie/fukulow/issues/488#issuecomment-7205700871) · [Result](https://github.com/tkakkie/fukulow/issues/488#issuecomment-7207832835)). Same harness, B, R and rules; only W changed, to `3482ee02`. No W metric was INCONCLUSIVE after 5 rounds, so there was no extension. 15 runs exited 0, G3 passed, and every run was on AC power.

| Metric | W vs B (median paired delta, 5 rounds) | Status |
|---|---|---|
| `step()` p50 / p95 / p99 | +1.0% / +0.9% / +0.5% | MET |
| Sustained 100 msg/s p95 | -1.0%, queue 0 | MET |
| Max sustainable rate | 8000 msg/s (B and W) | MET |
| Bulk receipt | -5.6% to -17.2% (p50) | MET |
| Steady / peak memory | +0.0% / +0.3% | MET |
| Growth slope | 257.1 B/msg, +0 pages (B 256.9) | HOLD |

- The slope HOLD is the absolute rule, which B does not meet either. W equals B within 0.3 B/msg. The `ff681721` MISSED above stands.

## Startup Channel list reads (#983, 2026-11-26 to 2026-11-27, Mac)

Closed on the maintainer's decision (chat, 2026-11-27) after plan v4. **Not an overall PASS.** Harness `web/scripts/first-paint.ts` at `7696be3c` with the per-plan evaluator `ab983v<N>.ts`, Mac M5, MAC-RELATIVE, `FIRST_PAINT_RUNS=5`, 5 → 9 rounds rule. Target 1: at most 2 counted startup Channel list reads in every valid arm-A run. Target 2: unthrottled and throttled `fcpMs` / `timelineVisibleMs` p50 within +5.0 %, by paired round-delta bootstrap 95 % CI.

| Plan | Verdict | Record |
|---|---|---|
| v2 | **FAIL** (Target 1 MISSED) | [Result](https://github.com/tkakkie/fukulow/issues/983#issuecomment-7201134857) |
| v3 | **INCONCLUSIVE** (Target 1 MET; 3 unthrottled Timeline cells INCONCLUSIVE after 9 rounds) | [Result](https://github.com/tkakkie/fukulow/issues/983#issuecomment-7209263866) |
| v4 (rev 4.1) | **INCONCLUSIVE** (Target 1 MET; 5 Target 2 cells INCONCLUSIVE, 0 MISSED) | [Plan](https://github.com/tkakkie/fukulow/issues/983#issuecomment-7209528574) · [Result](https://github.com/tkakkie/fukulow/issues/983#issuecomment-7216088299) |

**v4 scored run.** Arms are measurement-only commits, never merged: B′ `fe626ee6`, A′ `75652db1`, which remove the #1033 ~250 ms step from both arms. One attempt, 9 rounds, 0 void, 360 valid arm-A runs, 0 invalid, no rerun.

- **Step check HOLDS.** The highest unthrottled round p95 was 146.0 ms (A′) and 143.3 ms (B′), within the 200 ms HOLDS bound (above 300 ms would be FAILS). The ~250 ms step is gone in both arms.
- **Target 1 MET.** At most 2 counted reads per valid run.
- **Target 2: 11 MET, 5 INCONCLUSIVE, 0 MISSED.** All 8 throttled cells MET. INCONCLUSIVE: unthrottled cold `fcpMs` (`/` and Channel) and unthrottled `timelineVisibleMs` (`/` cold, Channel cold, Channel warm). CI upper ends were 4 ms (FCP, bound 2.8 ms) and 7.2–9.9 ms (Timeline, bounds 6.3–6.6 ms).

**Limits.** These runs do not show that #983 has no first-display cost. Target 2 stays uncertain in the 5 cells above. `fcpMs` is reported in 4 ms steps, below which the unthrottled bounds (2.6–2.8 ms) sit. One non-zero round delta therefore leaves those cells INCONCLUSIVE, even with equal medians (56 ms in both cold cells). No v5 plan or further #983 measurement is planned.

**Raw data:** the v4 bundle (`fp983v4/` with per-round results and `attempt-1/`, chain log, host records, queue, plan and the `ab983v4.ts` evaluator with its tests) is kept outside Git on the maintainer's Mac, retained at least until 2027-11-27. sha256 values:

- Bundle `chain-983v4r3-mac-fp983v4.tar.gz`: `7d971d11cca7e95b684e251277271fdfdc9b7f21f80c20690250791c02d32da5`
- `fp-evaluation.json`: `fb5ab69bba97e464b0619211811717f892b81892058d7522aa229ed96919012a`
- `ab.log`: `9668d388432684f7d6b9f2618669c9ebca4e68b3e21c28dff3b7b094c306f433`
- `chain.log`: `3b3bdec96ef20bc1d6137a3baf81b6177d5fbf1fade43a75026a958a01a90b3b`
- `ab983v4.ts`: `fb7e7571bc839fa3ca56b9e8d837399076541023ddb4dfe929e75435dc515d13`

## Release Wasm size (#1128)

#1128 release Wasm (`a878e090`): 558,619 B raw, 161,082 B gzip (level 6). macOS 27.0.1 arm64 (M5), Rust 1.100.0, wasm-bindgen 0.2.130, Node 26.13.1. From root run `(cd web && node ../scripts/build-wasm.ts)` then `node scripts/check-wasm-budget.ts web/wasm`. CI reuses `npm --prefix web run build` on `ubuntu-latest` and skips the PR delta to avoid a second build.

## Startup REST reads (#980, 2026-11-26, Mac)

Closed on the maintainer's decision (chat, 2026-11-29) with no further measurement. **INCONCLUSIVE, and the improvement target is NOT MET.** The #1006 implementation (`cb8bb08a`, no repeated DM discovery or member list read on a cold startup) stays on `main`. [Pre-registration](https://github.com/tkakkie/fukulow/issues/980#issuecomment-7163748477) · [Decisions before the run](https://github.com/tkakkie/fukulow/issues/980#issuecomment-7164174515) · [Result](https://github.com/tkakkie/fukulow/issues/980#issuecomment-7181305508)

**Conditions.** Harness `web/scripts/first-paint.ts` at `201ab427` with the `ab980.ts` evaluator (exact BigInt LCG bootstrap, seed 954, 10,000 resamples). Arms B `ddd6255d`, A `cb8bb08a`. 8 cells: `/` and `/o/:org/c/:channel` × unthrottled and throttled (1.6 Mbps, 150 ms RTT) × cold and warm. Mac M5, MAC-RELATIVE. `FIRST_PAINT_RUNS=5`, interleaved rounds, 5 extended to 9 under the pre-registered rule, 0 void rounds, one attempt, no rerun. Target 1: throttled cold Timeline p50 paired-delta CI upper < 0 on both routes. Target 2: Timeline and FCP p50 within +5.0 % in all 8 cells. Target 3: Timeline p95 within +10.0 % in all 8 cells. Target 4 (startup read counts) was dropped before the run, because the harness records calls only up to the first-display milestones.

**Verdict.** 20 of 26 gated cells MET.

- Target 1 NOT MET in both cells: `/` throttled cold Δ −2.8 ms (CI −13.8 … 6.0), Channel throttled cold Δ −1.5 ms (CI −8.5 … 21.8). No measurable improvement.
- Target 2: 4 cells INCONCLUSIVE after 9 rounds, 0 MISSED (B median round p50, +5.0 % bound in brackets): `/` unthrottled warm Timeline Δ +14.3 ms (CI 4.5 … 248.4; B 123.9, bound 6.2), Channel unthrottled cold Timeline Δ +3.4 ms (CI −5.4 … 9.0; B 125.0, bound 6.25), Channel unthrottled warm Timeline Δ +2.2 ms (CI −6.7 … 240.6; B 366.8, bound 18.3), `/` throttled warm FCP Δ +4.0 ms (CI −4.0 … 12.0; B 232, bound 11.6).
- Target 3 MET in all 8 cells.

**Limits.**

- **A regression is not ruled out.** The 4 INCONCLUSIVE Target 2 cells mean these runs cannot show that #1006 has no first-display cost within the +5.0 % bound. They do not show a regression either: no cell is MISSED.
- **#1033 step.** Both arms predate the #1033 fix (`7696be3c`, Ready replacement of a fenced pre-connect read without the A10 debounce). Unthrottled Timeline rounds sit at about 123 ms or about 360–370 ms in both arms, the ~250 ms step that #1033 diagnosed, which widens the unthrottled CIs (upper ends near 240–250 ms). #983 v4 removed the step from both arms and still left unthrottled cells INCONCLUSIVE, so the step is not the only source of width. A possible few-ms cost after the fix is tracked in #1043.
- **FCP resolution.** `fcpMs` is reported in 4 ms steps, so FCP round deltas and CI ends are multiples of 4 ms. In `/` throttled warm the CI upper end can only be 8.0 or 12.0 ms, either side of the 11.6 ms bound, so the cell is INCONCLUSIVE at 12.0 ms.
- **Read counts (reported only).** Largest count per read in arm A within the harness window: `channels` 3, `me` 3, `me/sections` 3, `dms/changes` 4, `members` 1; typically 2. The 3s come from single runs. The count proof stays with the merged startup-read test and the E2E bound.

**Raw data:** the bundle (`fp980/` with `fp-evaluation.json`, `arms.json`, per-round directories and build logs; `fp980.log`, host records, queues, chain log and `ab980.ts`) is kept outside Git on the maintainer's Mac, retained at least until 2027-11-29. sha256 values:

- Bundle `chain-1126-mac-fp980.tar.gz`: `a29336667d6e96fd1b1e1f49bb7a585f5709201fd59c7e05f0623d3e58b20b06`
- `fp-evaluation.json`: `c53cab868cf85bec84b94285c611aa5e110386b0de70502c8eb2e8aae2ce4b29`
- `fp980.log`: `366fe889914fc2b7be6156db8b47d3bcb29d7e15b283c6b1981c7b8f3e82a8c6`
- `chain.log`: `f1d47a7da21c67698b10af6aa5bacf3244f5c454c16c640115e1253d16617494`
- `ab980.ts`: `1c583f7720f3eca0e02a59a6ff1bdd4a201daa99466e11b97ac308f4a36da3bf`

## JS ↔ wasm receive path (#727, 2026-11-28, Mac)

Formal run on the maintainer's go (chat, 2026-11-28) under the criteria approved on 2026-11-22 ([#727](https://github.com/tkakkie/fukulow/issues/727)), unchanged after the run started. `node --expose-gc web/scripts/measure-wasm-core.ts --core wasm --out <dir> --round N` for N = 1..5, then `node web/scripts/aggregate-receive-path.ts <dir>`; launcher queue `1128-formal`, commit `3938ebd5` (clean worktree), Node v26.13.1, #487 idle gate. 30 warm-up and 100 measured trials per round, nearest-rank p95 per round, median of 5 rounds [min–max]. Every scenario also ran uninstrumented; overhead stayed within the 10% rule and no metric exceeded the 10% spread rule.

Split per step: I = input conversion (`JSON.stringify(coreInput)`, plus the frame `JSON.parse` in A2), V = `isServerEvent`, W = wasm `core.step`, O = output parse and reconstruction, C = controller work. Only I counts. S1 (A1): I share ≥ 30% and per-trial I p95 ≥ 3 ms in one scenario. S2 (A2, 1,000 frames): total p95 ≥ 100 ms and I share ≥ 30%.

| Scenario | Uninstrumented p95 ms | Instrumented p95 ms (overhead) | Boundary p95 ms | Boundary share % | Status |
|---|---:|---:|---:|---:|---|
| A1 history_8x50 | 2.62 [2.56–2.63] | 2.58 (1.3%) | 0.31 | 11.5 | S1 NOT MET |
| A1 history_2x200 | 2.45 [2.42–2.46] | 2.46 (0.3%) | 0.30 | 11.8 | S1 NOT MET |
| A1 catchup_250 | 1.94 [1.92–1.95] | 1.93 (0.5%) | 0.22 | 11.0 | S1 NOT MET |
| A1 catchup_1000 | 8.82 [8.75–8.88] | 8.82 (0.1%) | 0.83 | 9.4 | S1 NOT MET |
| A2 250 frames | 4.67 [4.64–4.72] | 4.78 (2.3%) | 0.40 | 8.3 | report-only |
| A2 1,000 frames | 21.16 [21.08–21.40] | 21.83 (3.1%) | 1.66 | 7.4 | S2 NOT MET |

In A1 the boundary is 9–12% of `step()` time; in A2 it is 7–8% of end-to-end replay time. Most time is inside wasm `core.step` (6.06 of 8.82 ms in catchup_1000); in A2 it is wasm step plus output. A1 feeds already-parsed objects, so the API-layer HTTP parse is outside A1; S1 can only understate step 1's saving.

Maintainer decision (chat, 2026-11-29): S1 and S2 are final NOT MET. Steps 1–3 are not implemented and WebSocket stays JSON. The improvement order stays as recorded by PR #728. The per-milestone re-check ends; the path is revisited only when a new performance problem is observed.

## Revocation hold backoff at high hold counts (#668, 2026-11-29, Ubuntu)

Closed as not planned on the maintainer's decision (chat, 2026-11-29; [comment](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7255605162)). **This is NOT a confirmation of safety.** Investigation ended with unmet items; re-investigation is a separate decision.

**Question and setup.** Do hold retry and backoff (PR #588) stay safe with hundreds to thousands of concurrent holds, and does the 8 MiB per 4,096 holds bound hold? Matrix H512, H2048, H4096, Hcap, Hfence, short and long faults, 3 repeats; inducement: stall proxy plus Role-change revoke (`recheck` kind; `outage` out of scope). Pre-registration [v3](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7064905997), approved 2026-11-22, with the v4 evidence design (S1-S4, E1-E8) approved later ([option A](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7152859798)). Criteria: validity floors 1-5, fault-window gates, notice correctness, holds-end, RSS differential, E6 (all 120 stall Messages reach every target). Ubuntu host, formal-1 commit `76585168`, 9 notice permits.

**Formal runs** ([session 1](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7197728947), `668-u-formal-1`, 70 runs, no rerun):
- H512 short and long: PASS (3 of 3 each). Memory: upper bound only, never PASS.
- H2048, H4096, Hcap, Hfence, short and long: NOT EVALUATED. 46 runs INVALID on floors 4/5 only. Floor 4 (retry attempts in the fault, required 4,096 for H2048 or 8,192 for H4096, Hcap, Hfence): short faults 1,211-1,262 per run; long faults 5,815-5,856 as D1 cell means (the session 1 comment gave 1,211-1,262 for all runs; D1 separates the two). Floor 5 (retired by retries, required 1,536 or 3,072): 681-828. Hfence-long's floor 5 is 1,536 (0.75 × (4,096 − 2,048), D1); the session 1 comment grouped it with 3,072, but the archived results already used 1,536 (wording only, no outcome change). Also 6 PASS, 15 control, 3 server-start failures.
- E6 evidence in all 18 long runs of H4096, Hcap, Hfence; not judged (INVALID).
- Diagnosis D1-D5 ([result](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7217971338)): fault-load ceiling **INCONCLUSIVE**; E6 **INCONCLUSIVE** in all 42 long runs (shortfall equals send `admission_rejected`, no per-ID reconciliation). Accepted by the maintainer ([comment](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7218926592)). No verdict or criterion changed.
- Rehearsals and preflights (not evidence): [rehearsal 2](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7192028946) E6 received 93-97 of 120 (short 23-27) in 12 long cells.

**Diagnostic results (never evidence).**
- [diag-1](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7235121635) (H4096 long, `c18dd32d`): E6 per ID classified, 119 of 120 delivered, 1 send never persisted. Permits: 58 of 62 samples saturated at 9, no pre-attempt deadlines.
- M1 (permit override, unmerged `e9440ca0`, PR #1180): Go 2 preflight PASSED. Go 3 rehearsal STOPPED by S2 ([comment](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7254221558)); Go 4 never ran.
- [Log investigation](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7254301193): Hcap-long at 12 permits had 12 `send_channel` admission rejections against 2-3 at 9 (formal-1, 6 runs); pool in_use max 19 against 12-14; 14 client send failures. H2048-short: +5.9% notice attempts, pool in_use max 11 to 14. Reading (an estimate; causation not established): more permits slowed per-Channel send service by roughly 8% or more. The p9 service time is inferred from the rejection count, not measured, and there was no same-block control.
- **Limits:** one p12 run, baseline from another day and commit, no same-block p9 control, host variance not separable; p9 service time inferred, not measured.

**Not verified at high load.**
- Backoff and retry safety in H2048, H4096, Hcap, Hfence (all NOT EVALUATED).
- The 8 MiB per 4,096 holds bound (H512 gave an upper bound only).
- E6: whether any persisted Message is lost under long faults at high hold counts.
- Whether 9 permits cap the fault load (ceiling INCONCLUSIVE).
- Effect of more permits on sends and the pool without same-block controls; no per-send server timing.
- Behaviour at 12 or 15 permits beyond the one stopped rehearsal.

**Decision** (translated from Japanese, [comment](https://github.com/tkakkie/fukulow/issues/668#issuecomment-7255605162)): "The permit count stays at 9; M1 is not pursued. No Go 4, no extra measurement, no rerun, no implementation fix. The formal-run verdicts, E6 INCONCLUSIVE and the existing criteria do not change. Diagnostic PR #1180 is closed without merging." Not a confirmation of safety. Reopening M1 needs per-send server timing and a same-block Hcap p9 control, as a new decision.

## #955 first-display A/B (2026-11-30, Mac)

Mac-relative. The scored run was started once on the maintainer's go ("開始して", chat, 2026-11-30). It ran on 2026-11-30 from 02:58 to 03:55 JST. The criteria are the ones registered in [7243430200](https://github.com/tkakkie/fukulow/issues/955#issuecomment-7243430200), clarified in [7243501150](https://github.com/tkakkie/fukulow/issues/955#issuecomment-7243501150) and [7243557954](https://github.com/tkakkie/fukulow/issues/955#issuecomment-7243557954). The T2/T3 MET, MISSED and INCONCLUSIVE rules come from the #980 registration ([7163748477](https://github.com/tkakkie/fukulow/issues/980#issuecomment-7163748477)), which the plan says it follows. No criterion was changed after the results.

**Result: one T2 cell is still INCONCLUSIVE after 9 rounds, so the overall verdict is INCONCLUSIVE. T1 is MET in both cells. Nothing is MISSED.**

### Run validity
| Check | Result |
|---|---|
| Arms | B `6b425ae9`, A `4031f5c1`, images built once, revisions match |
| Harness | `110a5242` (pinned); runner v2, same hashes as the v2b rehearsal |
| Default Channel (rehearsal) | `rehearsalMatch: MATCH` |
| Rounds | 9 of 9 valid, 0 void; registered extension from 5 to 9 taken after round 5 |
| Scored runs | 5 per cell, 8 cells, 2 arms, 9 rounds (720 navigations) |
| Host guard | 18 of 18 slot starts: AC on, no foreign processes or containers, load1 0.99 to 2.26 (limit 3); start idle check load1 1.72 |
| HOST-BUSY | held from start to end, one job, exit 0, containers left 0 |
| Treatment-active check | PASSED on 720 of 720 scored navigations, 0 failures |

### Results (median of round values, 9 rounds; delta = median of paired A - B)
Timeline visible, ms.

| Route | Profile | p50 B | p50 A | Delta [95% CI] | p95 B | p95 A | p95 delta [95% CI] |
|---|---|---|---|---|---|---|---|
| `/` | unthrottled cold | 125.1 | 100.5 | -24.7 [-28.2, -18.8] | 132.9 | 102.2 | -29.1 [-34.9, -20.4] |
| `/` | unthrottled warm | 118.6 | 99.5 | -18.7 [-25.3, -16.4] | 129.5 | 101.2 | -28.9 [-35.7, -26.4] |
| `/` | throttled cold | 2476.4 | 2337.2 | -142.2 [-153.3, -130.6] | 2486.0 | 2344.8 | -145.4 [-152.9, -137.1] |
| `/` | throttled warm | 1670.1 | 1094.1 | -577.4 [-588.2, -563.0] | 1678.7 | 1105.4 | -582.9 [-601.4, -562.1] |
| `/o/:org/c/:channel` | unthrottled cold | 129.4 | 100.4 | -28.9 [-36.3, -20.8] | 136.7 | 107.8 | -27.0 [-36.1, -21.9] |
| `/o/:org/c/:channel` | unthrottled warm | 127.0 | 99.2 | -27.6 [-32.4, -26.5] | 133.4 | 100.7 | -32.8 [-37.5, -29.0] |
| `/o/:org/c/:channel` | throttled cold | 2517.6 | 2339.2 | -181.7 [-183.1, -172.1] | 2530.1 | 2352.0 | -178.4 [-186.4, -170.1] |
| `/o/:org/c/:channel` | throttled warm | 1640.1 | 1093.0 | -547.3 [-552.6, -541.3] | 1663.3 | 1107.0 | -555.0 [-705.1, -548.1] |

FCP p50, ms. Only the cells that matter for T2 are listed; all other FCP cells are MET with an upper CI bound at or below the bound (FCP delta 0 to +12 ms).

| Route | Profile | B | A | Delta [95% CI] | Bound (+5%) | T2 |
|---|---|---|---|---|---|---|
| `/` | throttled warm | 236 | 248 | +8 [4, 12] | 11.8 | **INCONCLUSIVE** |
| `/o/:org/c/:channel` | throttled warm | 240 | 240 | +8 [0, 12] | 12.0 | MET (upper equals bound) |
| `/` | throttled cold | 1084 | 1096 | +12 [4, 16] | 54.2 | MET |
| `/o/:org/c/:channel` | throttled cold | 1084 | 1100 | +12 [12, 20] | 54.2 | MET |

### Criteria, one by one
- **Treatment-active check (validity): PASSED.** 720 of 720 scored navigations. A had a 200 `/startup` and no `/timeline` or `/message-authors` before the Timeline. B had no `/startup` and a `/timeline` before the Timeline. Warm-ups are not checked (known limit, "unavailable"). B's "no `/startup`" is checked up to the harness snapshot before its settle wait (registered in 7243557954).
- **Void rounds: 0.** The run is valid (limit is 2).
- **Target 1 (throttled cold Timeline p50, both routes): MET in both.** `/`: CI [-153.3, -130.6], upper < 0. `/o/:org/c/:channel`: CI [-183.1, -172.1], upper < 0. No cell is MISSED, so T1 does not cause a FAIL.
- **Target 2 (p50 of Timeline and FCP, 16 pairs, bound +5.0% of B's median round p50): 15 MET, 1 INCONCLUSIVE.**
  - All 8 Timeline p50 pairs are MET with large margins (A is faster everywhere).
  - 7 of 8 FCP p50 pairs are MET.
  - **INCONCLUSIVE:** `/` throttled warm FCP p50. Delta +8 ms, CI [4, 12] ms, bound 11.8 ms. The CI upper (12) is 0.2 ms above the bound, and the CI lower (4) is below it, so it is neither MET nor MISSED. It was already INCONCLUSIVE after 5 rounds, and still is after 9. No further extension is registered.
  - Edge case: `/o/:org/c/:channel` throttled warm FCP p50 has CI upper 12.0 and bound 12.0. The rule is "CI upper <= bound", so it is MET. The runner computes this exactly (12 <= 12). It is a tie, and it is reported as registered.
- **Target 3 (Timeline p95, 8 cells, bound +10.0%): 8 of 8 MET.** All deltas are strongly negative.
- **Extension:** taken once after round 5, as registered (no MISSED, some cell INCONCLUSIVE). No second extension exists.

### Verdict
**INCONCLUSIVE.** The registered rule is "a T2 or T3 cell is still INCONCLUSIVE after 9 rounds". The PASS and "PASS (no measurable improvement)" outcomes need T2 and T3 MET in all cells, so neither applies. FAIL needs a MISSED target, and there is none.

### Notes
- The one INCONCLUSIVE cell is an FCP regression check, not the improvement target. FCP is quantised in 4 ms steps in this harness. Across the 9 rounds the paired FCP deltas in that cell were between +4 and +16 ms (A later in every round). The CI is that of 9 paired deltas, so a 0.2 ms miss of the bound is within one quantisation step. This is context only. It does not change the verdict, and the criteria are not changed after the results.
- Throttled FCP is about 12 ms later in A in the throttled cold cells too (+12 ms on 1084 ms, about 1%), well inside the bound.
- The Timeline gains are large: about 19 to 29 ms unthrottled, 142 to 182 ms throttled cold, and 547 to 577 ms throttled warm.
- The timing-chain diagnostics anchored on `/timeline` and the warm-up `/timeline` durations are unavailable in A (registered known limit).
- Pre-Timeline read counts per run are in the full record. B showed 1 `/me`, 1 Organization `/me`, 1 `/timeline`, 1 `/message-authors` and 1 to 2 `/channels` per navigation, and no `/startup`.
- Mac-relative only. No Ubuntu number is put next to these results. The slow or failing `/startup` case is tracked in #1173 and was not part of this run.
- #955 stays OPEN until the maintainer reviews this result. Direction B is not started.

### Maintainer decision (chat, 2026-11-30), added after the verbatim record above
Quoted from [#955 comment 7264659608](https://github.com/tkakkie/fukulow/issues/955#issuecomment-7264659608): "正式計測結果を承認します。正式判定は INCONCLUSIVE のまま記録し、判定基準は変更しないでください。FCP の残存リスクは、タイムラインの大幅な高速化を踏まえ、メンテナー判断として受容します。追加計測およびロールバックは不要です。現行の `/startup` 実装を維持してください。計測結果と例外受容の理由を所定のドキュメントに記録してください。遅延・失敗時の検証は #1173 で継続してください。Option B には着手しないでください。以上を記録したうえで #955 をクローズしてください。" This supersedes the "#955 stays OPEN" note in the record above, which is kept verbatim.

## Lazy Topic read positions (#403, 2026-11-28, Mac)

Report-only: #403 set no threshold. The formal run was started once on the maintainer's go ("go", chat, 2026-11-28), after a clean full-size rehearsal at the same commit. Harness: #445, with #723 and #1108 (lazy reads inherit grant-time Topic ordinals at read time, maintainer option a).

**Run.** `node load/unread-init/run.ts --full` at `0d6ce046` (`main` with #1108, clean worktree), Node v26.13.1, exit 0. All 24 matrix points ran: 144 runs, eager and lazy, 3 repeats each. One throwaway PostgreSQL container per run, with a fresh database for each repeat and variant. Run under the idle-host rule.

**Correctness.** All equality checks passed: Channel baselines, Unread/Mention counts and Topic projections, before and after sparse Topic marks. The lock-file check covered 288 files (144 oracle, 144 locks) with no problems.

**Write side, median ms (lazy vs eager):**

| Operation | Topics × Members | Eager | Lazy | Position writes E/L |
|---|---|---:|---:|---:|
| private-grant | 10 × 1 | 3.5 | 2.3 | 11 / 1 |
| public | 10 × 1,000 | 226.1 | 23.1 | 11,000 / 1,000 |
| public | 1,000 × 100 | 2,176 | 4.8 | 100,100 / 100 |
| public | 10,000 × 1,000 | 248,664 | 22.9 | 10,001,000 / 1,000 |
| reactivate / join | 10,000 × 1 | 2,225 / 2,170 | 3.9 / 4.0 | 100,010 / 10 |
| regrant | 10,000 × 1 | 229.9 | 5.3 | 20,002 / 10,002 |

**Read side.** Unread/Mention counts got much slower with lazy rows. At 10,000 Topics after reactivate, sparse counts took 534 → 12,085 ms with custom plans and 494 → 1,754 ms with generic plans. Projection reads grew from 0.7–0.9 ms to 1.4–5.3 ms. One eager outlier: join/10,000/baseline/counts/custom had a median of 505 ms but a p95 of 33,367 ms. With 3 repeats, p95 is the maximum, so this is one slow repeat.

**Conditions and limits.**
- DB only: no HTTP, auth or fan-out cost, and no production capacity claim. Mac results are not production evidence (#431).
- Warm caches. The p95 from 3 repeats is coarse.
- The lazy overlay is measurement-only.
- Revoke → regrant was measured inside one transaction. A concurrent revoke and regrant committed separately is not covered.
- Full tables were in the run's `summary.md` and `results.json`, outside Git. R2 is not set up.

**Decision (maintainer, chat, 2026-12-02).** Eager stays, and lazy is not adopted. The write savings are real, but a regression in everyday Unread/Mention counts is not acceptable. The grant-time Channel `initial_seq` rule stays, and the production persistence method does not change. Reducing eager write amplification without slowing reads is #1330.

## Channel log full run reference (#160, moved 2026-12-02)

Moved verbatim from `docs/measurements.md` (#403 record PR, doc budget).

From the INVALID full run for the [Channel log decision](../docs/spec/realtime.md#measurement-status). A cold recent 50-entry deleted-range page at 1M positions used 235/34,126/209 shared buffers across baseline/events-ids/log-ids. At 1M Messages, log-ids cutover blocked for about 3.7 s (455 MiB WAL, +153 MiB storage). Run `load/log-compare/run.ts --full` at `1662d5d`. Timing spread exceeded the rule. [Full command](#160-log-comparison-smoke-validation-2026-11-15) · [Settled WAL](#160-log-comparison-wal-variance-diagnose-2026-11-17-jst) · [Replay and migration](#160-log-comparison-replay-and-migration-reference-2026-11-17)

## Receipt reclaim (#883, 2026-12-03 Mac)

**Result: PASS** (PREREG-883; maintainer approved the result, chat, 2026-12-03). R1 PASS, R2 PASS, and the N0 negative control FAIL, as required.

| Cell | N / active k | Rate | Result |
|---|---|---|---|
| R1 few busy | 2,000 / 4, 20,000-row initial backlog in one | 500/s | PASS: 8 complete sweeps, 0 late; R1-D reach 7.007 s, completion 8.006 s (threshold 272 s) |
| R2 many active | 2,000 / 200 | 500/s | PASS: 8 complete sweeps, 0 late |
| N0 negative control | 50 / 1 | 15,000/s | FAIL as required: 114 complete sweeps, 0 late; total and tagged-Organization backlog grew from sweep 6 |

**Criteria (fixed before the run).**
- The D6 rule from #629 applies to the phase-aligned sample, with margin M = 2 s.
- Sweep 1 is the baseline. Every later complete sweep must have backlog rows and oldest expired age no higher than the sweep before, per Organization and in total.
- PASS needs at least 3 complete sweeps.
- R1 also needs R1-D: the initial 20,000 rows deleted within 272 s.
- Overall PASS needs R1 PASS, R2 PASS and N0 FAIL. If N0 passes, or any cell is INVALID, the whole run is INVALID.

**Environment.**
- Run `883-mac-20261203T014952`, commit `bdf77824`, image `sha256:280299a6…`.
- Harness `load/receipt-reclaim` at that commit; file hashes are in the run's `provenance.json`.
- Mac with Docker Desktop VM and no CPU pinning, Node 26.13.1, AC power.
- Three idle checks; HOST-BUSY held.
- Recorded once and never rerun. The rehearsal PASS of 2026-12-01 had validated the same commit and image.

**Command.** `node load/receipt-reclaim/run.ts --recorded --host mac --image <image> --out <dir>`

**Limits.**
- 272 s is this measurement's threshold, derived from the purge schedule (⌈N/32⌉ + ⌈N/10⌉ ticks plus margin). It is **not a product guarantee** and not a `docs/spec.md` bound.
- Existing receipt and send budgets are unchanged.
- The live writes are direct inserts, not API writes, because there is no Reaction API on `main` (#629).
- A single shared Mac host, not production evidence (#431).
- The R2 live log has one Docker client line (`use of closed network connection`). R2's sweeps are complete.
- Raw output stayed outside Git.

[Issue result](https://github.com/tkakkie/fukulow/issues/883#issuecomment-7361911554)

## Wasm size line (#491, moved 2026-12-03)

Moved verbatim from `docs/measurements.md` (#883/#489 record PR, doc budget).

#491 Wasm vs. `55cba1a8` measured 573,681 → 573,507 B raw, 165,034 → 164,717 B gzip-6 (cap 196,608 B), and 125,194 → 124,788 B Brotli-11. Clean `--release` build median (3 each) 50.71 → 46.11 s on a shared M5 Mac. [#1128 commands](../load/measurements-archive.md#release-wasm-size-1128)

## Wasm memory re-measurement (#489, 2026-12-03 Mac)

**Result** (plan rev 2; maintainer approved the record, chat, 2026-12-03):
- Steady memory **MISSED**.
- Peak memory, `step()`, sustained latency, max sustainable rate and bulk receipt **MET**.
- Growth slope **PASS**.

The current Rust/Wasm design stays. No extra memory optimisation Issue is opened now.

| Metric | B (`main` `873dd438`) | W (`wasm` `5e039503`) | R (TS core `117e75a1`) | Target (baseline) | Verdict |
|---|---|---|---|---|---|
| `step()` p50 / p95 / p99 (µs) | 16.67 / 229.25 / 797.21 | 15.96 / 197.58 / 808.21 | 4.79 / 23.88 / 33.83 | p50, p95 ≤ +10% (B) | MET |
| Sustained 100 msg/s p95 (ms) | 1.58 | 1.55, queue 0 | 1.38 | ≤ +10%, queue 0 (B) | MET |
| Max sustainable rate (msg/s) | 8000 | 8000 | 8000 | ≥ 500 | MET |
| Bulk receipt p50 (ms): 8×50, 2×200, catch-up 250, 1000 | 2.51, 2.35, 1.88, 8.53 | 2.16, 1.97, 1.67, 7.73 | 0.19, 0.12, 0.16, 1.02 | ≤ +10% (B) | MET |
| Steady memory (MiB) | 16.05 | 15.74 (Wasm linear 1408 KiB) | 11.47 | ≤ +10% (R) | **MISSED +37.2%** (CI +37.2 to +37.3%) |
| Peak memory (MiB) | 48.13 | 47.48 (22 pages) | 44.38 | ≤ +20% (R) | MET +7.0% |
| Growth slope (B/msg; pages added) | −40.10; 0 | −39.02; 0 every round | 2.41; 0 | ≤ 64 and 0 pages (W) | PASS |

**PR 1273 effect** (W − B, production values; reported without a verdict):
- Steady −0.30 MiB (−1.9%); peak −0.65 MiB (−1.3%).
- The Issue's estimate of up to −3.5 MiB was not a target, and it was not reached.

**Diagnostic heap snapshots (PR 1273, before this run; DIAGNOSTIC / NOT EVIDENCE).** These come from heap snapshots taken while writing PR 1273, not from this run, and no verdict above uses them:
- The historical 1.92 MiB JS heap gap came from Node's Undici, not from Message state. The wasm loader's `Request`/`Response` checks initialised it; its source alone was 831,345 B. Bypassing those checks for in-memory wasm bytes removed 1.88 MiB from a 10,000-Message sample. This is a test-environment effect, so the loader was not changed.
- Message bodies were held twice: at 250 retained Messages, 104,850 B of UTF-8 body text sat in both the Wasm state and the JS view cache. PR 1273 passes body references across the bridge; in the same sample Wasm linear memory fell from 27 to 22 pages.
- The recorded run's PR 1273 effect is the W − B line above (−0.30 MiB steady), not these snapshot numbers.

**Cross-harness limit.**
- R is the TS core at `117e75a1`, measured with its own script. Steady and peak count the whole JS heap.
- W against R therefore includes JS-side controller drift since `117e75a1` (about +1,700/−1,200 lines in `sync`, `topics`, `replies`, `unread` and `topic-sync`), not only the core.
- Of W's 4.27 MiB excess over R, 1.38 MiB is Wasm linear memory. The run does not separate the rest between core and drift.
- The steady verdict is labelled cross-harness for this reason.

**Rule.**
- `evaluateMetric()`: the median of paired per-round deltas against the threshold.
- INCONCLUSIVE if the baseline is noisy (spread over 10% and over 0.5 MiB) or if the 95% bias-corrected bootstrap CI straddles the threshold. Neither happened.
- Baseline choice (Option A, R) and thresholds were fixed before the run.

**Environment.**
- Harness `6dc6330b`. Four files were copied byte-identical into B and W; their SHA-256 values are in the run log.
- Mac, Node 26.13.1, AC power, three idle checks (load5 below 2), HOST-BUSY held.
- The rehearsal PASS of 2026-12-01 preceded the run.
- 5 rounds in a cyclic Latin square, all 15 arm-rounds exit 0, no retries.

**Command** (plan rev 2; `--arm` is always passed, each arm writes to its own directory):
1. B and W, per round, each from its own checkout: `node --expose-gc web/scripts/measure-wasm-core.ts --core wasm --values prod --arm <B|W> --round <n> --out <run>/<arm>`.
2. R, per round, from the `117e75a1` checkout with its own script: `node --expose-gc web/scripts/measure-wasm-core.ts --core ts --arm R --round <n> --out <run>/R`.
3. Once after all rounds, from W's checkout: `node web/scripts/measure-wasm-core.ts --aggregate --memory-baseline R --out <run>`.

Raw output stayed outside Git. [Issue result](https://github.com/tkakkie/fukulow/issues/489#issuecomment-7361923522)

## Slow or failing `/startup` (#1173, 2026-12-04, Mac)

Mac-relative. Formal attempt 3, started once on the maintainer's go. Criteria: [plan rev 3](https://github.com/tkakkie/fukulow/issues/1173#issuecomment-7282804278) ([approved](https://github.com/tkakkie/fukulow/issues/1173#issuecomment-7318636016) 2026-12-02), run with the [rev 4 harness](https://github.com/tkakkie/fukulow/issues/1173#issuecomment-7367793301) ([approved](https://github.com/tkakkie/fukulow/issues/1173#issuecomment-7367987030) 2026-12-03; settle before each cell, no scoring change). Attempts 1 and 2 (2026-12-03) were INVALID on the host guard and are not evidence. No criterion was changed after the results. The text below is copied verbatim from the [Issue result](https://github.com/tkakkie/fukulow/issues/1173#issuecomment-7396000163), from its heading to the end of "Load stabilisation", with heading levels adjusted.

**#1173 formal attempt 3 (Mac, 2026-12-04 02:00–05:33 JST): COMPLETE; C1, C2, C4, C5 MET in every cell; C3 NOT MET in 16 of 20 cells**

**Go (chat, 2026-12-04):** 「mac での計測始めて」, after the rev 4 rehearsal passed its gate.

**Setup:** plan rev 3 criteria with the rev 4 harness (`startupFaultRevision` 4, harness `9d05cbbe`). Arm A `d1b834cf` (image `sha256:0441d9a6…`), arm B `6b425ae9` (image `sha256:d489a254…`), seed `2327957313`, 44 cells, 3 formal rounds, 5 scored navigations and 12 warm-ups per cell per round. One attempt under `load/launch.ts` with HOST-BUSY held, no rerun.

### Validity
- **Launcher:** exit 0 (job started 02:00:55, ended 05:32:47; HOST-BUSY released 05:33:18). Containers left: 0.
- **`matrix.json`:** mode `--formal`, outcome `COMPLETE`, no failure.
- **Rounds:** 3 of 3 ran. Void rounds: 0. Host failures: 0. Void cells: 0. Make-up cell rounds: 0 (limit 4).
- **Navigations:** every cell has 15 of 15 valid navigations (660 in total). Void navigations and replacements: 0.
- **Gate:**
  - Before the run, the matrix checked the rev 4 rehearsal with `first-paint-startup-gate.sh --reh <rehearsal> --expect 44`; a standalone rerun now exits 0.
  - The same command on the formal output exits **1** with `Expected a rev 4 rehearsal matrix`. The gate accepts only `mode: --rehearsal`, so it does not apply to a formal directory. Each formal cell report passed the harness's own report check (`checkStartupFaultReport`) during the run.
- **Censoring:** no navigation reached the 20 s cap, in A or in B. No percentile is a lower bound. B reached the Timeline in 15/15 navigations in all four B cells.
- **Independent check:** p50/p95 (nearest rank over 15) and C1–C5 were recomputed from the raw navigations. They match `summary.json` in every cell.

### Verdict per criterion (plan rev 3 rules, unchanged)
| Criterion | Cells | MET | NOT MET |
|---|---|---:|---:|
| C1 reach (15/15) | all 40 A cells | 40 | 0 |
| C2 fast failures (p50 and p95 ≤ B × 1.10) | E1–E4, 16 cells | 16 | 0 |
| C3 slow `/startup` (p50 ≤ B × 1.10) | D1–D4, T1, 20 cells | 4 | **16** |
| C4 screen (no `error`/`signed-out`, no `blank` > 500 ms after FCP) | all 40 A cells | 40 | 0 |
| C5 control (F0 p50 ≤ B × 1.10) | F0, 4 cells | 4 | 0 |

No cell is NOT EVALUATED.

### Timeline visible: A p50 in ms (A/B p50 ratio)
B p50: root 128 / 1,668 ms, channel 130 / 1,638 ms (unthrottled / throttled).

| Condition | root, unthrottled | root, throttled | channel, unthrottled | channel, throttled | Criterion |
|---|---:|---:|---:|---:|---|
| F0 | 102 (0.80) | 934 (0.56) | 102 (0.78) | 933 (0.57) | C5 MET ×4 |
| D1 250 ms | 376 (2.94) | 1,042 (0.62) | 376 (2.90) | 1,047 (0.64) | C3 NOT MET ×2 (unthrottled) |
| D2 1 s | 1,124 (8.77) | 1,789 (1.07) | 1,124 (8.67) | 1,796 (1.10) | C3 NOT MET ×2 (unthrottled) |
| D3 3 s | 3,127 (24.4) | 3,797 (2.28) | 3,123 (24.1) | 3,793 (2.32) | C3 NOT MET ×4 |
| D4 9 s | 9,123 (71.2) | 9,793 (5.87) | 9,123 (70.4) | 9,796 (5.98) | C3 NOT MET ×4 |
| T1 hang | 10,149 (79.2) | 11,417 (6.84) | 10,146 (78.3) | 11,376 (6.94) | C3 NOT MET ×4 |
| E1 500 | 135 (1.05) | 1,580 (0.95) | 133 (1.03) | 1,544 (0.94) | C2 MET ×4 |
| E2 503 | 130 (1.01) | 1,578 (0.95) | 134 (1.03) | 1,548 (0.95) | C2 MET ×4 |
| E3 reset | 129 (1.01) | 1,567 (0.94) | 134 (1.03) | 1,527 (0.93) | C2 MET ×4 |
| E4 invalid | 132 (1.03) | 1,579 (0.95) | 129 (0.99) | 1,534 (0.94) | C2 MET ×4 |

- **C2 p95 ratios:** 0.82–1.04. The highest is E3 channel unthrottled (140 vs 135 ms).
- **Closest MET:** C3 D2 channel throttled, p50 ratio 1.096 (1,796 vs 1,638 ms).
- **C3 NOT MET beyond the expected misses:** the plan expected C3 to miss for D3, D4 and T1. D1 and D2 also miss on the unthrottled profile, where B's baseline is about 130 ms.

### Reported without a criterion
- **Paths:**
  - F0 and D1–D4: `startup` in 15/15 navigations of every cell. No D4 navigation crossed the 10 s deadline (D4 `/startup` received at p50 9.74 s throttled).
  - E1–E4: `fallback-after-error` 15/15.
  - T1: `fallback-after-deadline` 15/15.
  - B: `no-fallback:no-startup` 15/15, as designed.
- **Fault vs F0, Timeline p50 ratio:**
  - E1–E4: 1.27–1.32 unthrottled, 1.64–1.69 throttled.
  - D1: 3.7 unthrottled, 1.12 throttled. D4: about 90 unthrottled, 10.5 throttled. T1: about 100 unthrottled, 12.2 throttled.
- **FCP:** unaffected by the fault. For example, D4 channel throttled is 240 ms against 236 ms for B and for A-F0.
- **Screens:** no `error` or `signed-out` state was shown in any navigation. Screenshot failures: 0. HTTP failures on the individual reads: 0.

### Load stabilisation (rev 4 diagnostics, no pass/fail rule)
All 132 cell records (44 × 3 rounds) carry the fields.

| Field | min | median | max |
|---|---:|---:|---:|
| `settleWaitSeconds` | 15.0 | 15.0 | 150.0 |
| `load1AtStart` | 0.87 | 1.46 | 2.91 |
| `inCellLoad1Max` | 1.12 | 1.71 | 8.17 |

- **Waits over 15 s:** 3 cells.
  - `A-D1-channel-unthrottled` (round 1): 30 s.
  - `A-E2-root-unthrottled` (round 2): 150 s.
  - `A-T1-root-throttled` (round 3): 90 s.
- **In-cell load1 over 3:** 3 cells. Under rev 4 none of them voids.
  - `A-F0-root-throttled` (round 1): 3.37.
  - `A-D1-channel-throttled` (round 2): 4.00.
  - `A-E2-channel-unthrottled` (round 3): 8.17.
- **Host load1:** 1.71 before the run and 1.28 after it.

**Command** (harness `9d05cbbe`, under `node load/launch.ts --queue <queue.json>` with HOST-BUSY held): `node web/scripts/first-paint-startup-matrix.ts <config.json> --formal <rev 4 rehearsal dir>`. The config names the output directory, seed `2327957313`, the #955 Mac host guard and the A/B images.

**Limits** (plan rev 3 §8):
- Mac-relative; warm profiles only.
- One fault per navigation, on `/startup` only. Several fallback reads failing together is not covered.
- A is `main` at `d1b834cf`.
- Every cell goes through the harness proxy, so absolute times include its small cost and are not directly comparable with #955.
- Raw output stayed outside Git.

**Follow-up:** the 16 C3 NOT MET cells are filed as defect #1367 (#1173 Done-when 4). Changing the 10 s deadline or the fallback is a later maintainer product decision, not part of #1173.

## PGroonga M1 summary (#153, moved 2026-12-08)

Moved verbatim from `docs/measurements.md`:

2026-11-20 JST at `31118ce`, Mac. **No material impact** in `many` or `hot` under #153 criteria. All three pairs sustained 50–250/s. Median A/B send p95 ratio ≤ 1.13 (+0.26 ms). At 250/s, WAL/send rose 26–29 %, DB growth ~2.5× and peak DB CPU ~1.8×. App CPU stayed flat. Limiter raised in both arms. F1 input only, outside #431. Search latency unmeasured. Adoption on hold. [Full record](../load/measurements-archive.md#pgroonga-message-send-write-cost-153-m1-2026-11-20-jst-mac)

Overnight on an idle Mac with Node 26.13.1 run `node load/search-m1.ts --out <new-absolute-dir>` and `node load/search-m1-report.ts <dir>`. Smoke mode is unjudged.

## Subscription burst (#530, 2026-12-08 JST, Ubuntu)

One recorded run (R1), evidence only: no capacity or latency threshold, no pass or fail, and no claim about production performance.

**Conditions:**
- Server and harness `7e87e7d9526055986921ebb31f87ec6136cd571b`, clean build. Production watermark limits and Account socket cap, and the default connection pools (no override).
- 512 sockets, 32 Channels, 4 of them popular. Half the sockets went to the popular Channels and half across all 32. 32 sockets per Account, 32 concurrent handshakes, 65 s hold before the burst, 30 s outcome timeout, 65,536 file limit.
- Ubuntu 26.04.1, AMD Ryzen AI 7 350 (16 logical CPUs, 4 for Docker), Docker 29.10.0, Node 26.13.1, k6 2.4.0, PostgreSQL 18.6. The generator joined the project network directly (no proxy or TLS).
- HOST-BUSY held after three idle minutes; no other containers. A 64-socket check passed first. Started 2026-12-07 16:09:56Z.

**Validity:** the five P1 criteria and the R1 readiness check all hold. Every socket has an outcome, and complete aggregates bracket the burst. Eight CPU samples per container fall inside the burst, with gaps up to 101.5 ms (limit 150), clock uncertainty 2.7 ms (limit 10) and no telemetry issue.

| Result | Value |
|---|---|
| Sockets subscribed | 512 of 512 (256 popular, 256 spread) |
| 1011 or other Closes, errors, upgrade failures | 0 |
| Watermark rejections (per Channel, global) | 0, 0 |
| All frames sent within | 11 ms |
| All outcomes settled, from the first send | 863 ms |
| Subscribe to `subscribed`, min/p50/p90/p95/p99/max | 621/815/845/848/849/851 ms |
| WebSocket handshake, min/p50/p90/p95/p99/max | 3/10/21/29/42/50 ms |
| General pool, peak connections in use | 14 |
| General pool, peak acquisitions in flight | 512 |
| Pool acquisitions, over 1 s, timeouts | 4,098, 0, 0 |
| CPU cores in the burst, about 100 ms intervals: database | 2.1–3.4 |
| Same: app, generator | 0.3–0.9, up to 0.4 |

Watermark stages completed in the covering second, 512 each, as histogram upper bounds:

| Stage | First read, p50 / p99 | Confirmation, p50 / p99 |
|---|---:|---:|
| Per-Channel admission wait | 500 / 500 ms | 100 / 500 ms |
| Global admission wait | 100 / 500 ms | 5 / 100 ms |
| Pool acquisition | 5 / 500 ms | 0.5 / 5 ms |
| SQL work | 5 / 10 ms | 1 / 5 ms |

The stage percentiles cannot be added up. Most of the time was spent waiting for admission, not in SQL.

**Limits:**
- One run on one host, warm, with no sends during the burst.
- The pool peaks come from the server's one-second statistics (#1302) around the burst (84 ms before to 52 ms after), so they are upper bounds for the burst itself.

**Command:** `LOAD_DIRECT_NETWORK=1 make load-subscriptions` (`load/record.ts` with `load/subscriptions.ts`, default inputs). Raw output stayed outside Git: `results.json` SHA-256 `255772a7b936ef9a92e56f2e88f360ec5b2c026047d19f05261d70c04ba6c962`.

## Channel log replay diagnostics (#515, moved 2026-12-08)

Replay SQL (2026-11-22 JST) put A's page statement +0.38–0.53 ms p50 over B. App path (2026-11-23 JST) put A − B HTTP p50 at 0.48–0.58 ms, almost all in the component sum.

INVALID full run, reference only: [record](#channel-log-full-run-reference-160-moved-2026-12-02)

## Search engine and PGroonga M1 pointers (#153, moved 2026-12-10)

Moved verbatim from `docs/measurements.md` (#1550 doc budget). Superseded: Search uses d3r ([#689](../docs/measurements.md#d3r-message-search-689)).

2026-11-18 JST, frozen v2 at `df13a2c` (#510, #518). At 1,000,000 Messages, 5 concurrent searches and 28 classes, P2 PGroonga passed the measured subset (worst p95 309.9 ms). pg_trgm and pg_bigm missed latency (2568.7 / 1154.9 ms). Micro F1 for split-query/kana-query/literal was 0.830 / 0.829 / 0.639.

Run `node load/search-engines/run.ts` and `node load/search-engines/quality/run.ts` at the frozen manifest. The [selection gate](../docs/decisions/process.md#rules-ci-and-ai-process) stays open for P2 security, DMs and deploy/restore. [Full record](../load/measurements-archive.md#search-engine-comparison-p2-definer-at-1m-153-2026-11-18-jst-mac)

2026-11-20 JST at `31118ce`, Mac. **No material impact** on sends at 50–250/s, but at 250/s WAL/send rose 26–29 %, DB growth ~2.5× and peak DB CPU ~1.8×. Search uses d3r instead. [Full record](../load/measurements-archive.md#pgroonga-message-send-write-cost-153-m1-2026-11-20-jst-mac) · [Command and limits](../load/measurements-archive.md#pgroonga-m1-summary-153-moved-2026-12-08)

## Organization switch (#1184, moved 2026-12-10)

#1184 Organization switch **MET**: p50 −181/−707 ms at 80/250 ms RTT. Old path +12–17 ms accepted (#1043).
