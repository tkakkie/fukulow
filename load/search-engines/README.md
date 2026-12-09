# Search engine harnesses

## #689 item 3 timing-leak harness

The paired d3r runner lives in `d3r-leak/`. Its independent manifest pins the production Search source, migrations, PostgreSQL image, settings, seeds and fixture sizes. Each arm gets a fresh database on that schema. Raw pgbench logs, transaction samples, fixture assertions and generic EXPLAIN plans are saved by pair.

1. Prepare the harness PR with the fixture assignments and configurable P candidate count.
2. Have an independent reviewer check the harness and its refusal, invalidation and verdict paths against the pre-registration.
3. Run the smoke on the pinned Node version with the manifest's PostgreSQL image available locally. It uses small fixtures, exercises the judged pairs and tries the manifest's P counts by default. The output is labelled **SMOKE / NOT EVIDENCE** and has no verdict. Freeze the smallest K whose P ratios meet the registered 1.5 target at both p50 and p95 in the PR before the go.

   ```sh
   node load/search-engines/d3r-leak/run.ts --smoke --out=/tmp/fukulow-689-leak/smoke
   ```

4. After freezing K, rehearse on the #796 Ubuntu host with `--rehearsal --out=<new-directory>`. This runs the full-size fixtures, one block per arm, aggregation and verified cleanup. Output is labelled **REHEARSAL / NOT EVIDENCE** and has no verdict.
5. Obtain the maintainer's explicit go for one formal run. Both rehearsal and formal runs use a clean checkout and a fresh output directory. The caller owns `runs/HOST-BUSY` and supplies the launcher job and session. Run the coordinator on the #796 housekeeping CPUs. PostgreSQL and pgbench use separate #796 CPU sets.
6. Take the formal verdict only from that run, after verified cleanup. There is no automatic rerun.

The formal command accepts `--formal --out=<new-directory>`. The v42 manifest freezes the E, S, V and A/A assignments. Its K = 512 is the smallest smoke candidate whose p50 and p95 ratios both met 1.5 (1.52 and 1.78; 1,024 gave 2.01 and 2.16) in the 2026-12-05 smoke at 16167cad. The v41 manifest carried forward K = 128 from the earlier smoke, where it was the smallest candidate to meet the target, with p50 and p95 ratios of 2.27 and 2.06 (32 gave 1.34 and 1.41). The full-size rehearsal must complete before the formal go.

For V, each arm's fixture record contains SHA-256 fingerprints of the complete Message and search-term rows. Separate per-arm visibility records capture the heap pages occupied by the C2-Q4 slots before and after sampling. Both heaps must have every such page all-visible in the vacuumed reference and every such bit clear in the delayed-insert arm.

## #689 item 4c Phase A churn harness

Phase A reports the growth of `message_search_terms` under real Sends and the effect of **W2 MODEL** Edit and Delete transactions on the disposable fixture. A W1 term mismatch is a defect. A W2 mismatch invalidates the MODEL. Phase A has no item 4c verdict.

1. Prepare the harness PR with the independent `manifest-d3r-churn-v33.json`. Have an independent reviewer compare the implementation, tests and refusal paths with the approved [pre-registration](https://github.com/tkakkie/fukulow/issues/689#issuecomment-7219092045) and maintainer decisions.
2. Build the production release image from a clean checkout of the manifest's `sourceCommit`, label it `org.opencontainers.image.revision` with that SHA, and record its immutable image ID. Make the manifest's pinned PostgreSQL and k6 images available locally. Use the pinned Node version and run from the harness checkout root.
3. Smoke on macOS or Ubuntu with a new absolute output directory outside the checkout. Smoke uses one real Send, a small seeded MODEL, untimed Search first pages and all six snapshot transitions. It skips the rate windows, latency capture, the scored `EXPLAIN ANALYZE` and idle wait. It still runs the report-only W0/W1 plan diagnostics on the small fixture, so that path is exercised before a full-size run.

   ```sh
   node load/search-engines/d3r-churn/run.ts --smoke --messages=100 --out=/tmp/689-churn-smoke --app-image=sha256:APP_IMAGE_ID
   ```

4. Rehearse at full size, using the launcher on the #796 Ubuntu host with a clean harness checkout. Pin the coordinator to the #796 housekeeping CPUs in the queued command. App and PostgreSQL use the server set, k6 and pgbench use the client set. The launcher holds `runs/HOST-BUSY`; queue the approved command, pinned harness commit, and a new output directory. Budget space for fixture growth, the temporary lookup index during concurrent reindex, archive copies if used, and the 7 GiB increase in the WAL target. An unsustained W1 leaves the report INVALID while the rehearsal continues through W2 and W3.

   ```sh
   node load/search-engines/d3r-churn/run.ts --rehearsal --out=/absolute/new-rehearsal --app-image=sha256:APP_IMAGE_ID
   ```

5. Obtain the maintainer's explicit go for one formal run. Queue the same command with `--formal` and a fresh output directory. The harness refuses both full-size stages outside the launcher. There is no automatic rerun.

Use `--preserve-backfill` to keep the verified cluster and its receipt before Send Channel provisioning. Use `--from-backfill=/absolute/previous-phase-a-output` to restore it in the next run. Reuse requires matching fixture inputs, including the product revision, PostgreSQL image and version, fixture size, seed, generator, migration checksums and fixture source hashes. The runner verifies SQLx migration history and restored terms, then runs with the current measurement manifest. Prepare a new archive if the receipt predates the `fixtureInputs` format.

Rehearsal 12 pins product revision `0f599041506b523650a378130c5d6a64858a2cce`. The harness reads the pinned Git tree for schema, role setup and product SQL. The preserved rehearsal 11 backfill requires a rebuild because its product revision and migration history differ and it still contains the removed Search maintenance index. The new schema and scheduler limit direct comparisons with prior rehearsals. MODEL uses the pinned Message updates and term maintenance SQL. It advances versions locally and uses the existing SQL workload without exercising the disabled Edit and Delete endpoints.

The fixture uses the pinned d3r generator. Before W0 the harness removes empty Channel watermarks, sets empty Topic summaries to zero Messages with null bounds, and verifies every Channel's contiguous positions. It provisions the 200 public Send Channels in the Search Organization before W0. W1 reuses them with four Members on the M1/S1 k6 path at 50 Sends/s for one hour, the generator's body distribution, 100 preallocated VUs at the existing 100-VU cap, and the S1 sustained-step rule. W2 MODEL freezes the non-deleted Message population at its start. It interleaves disjoint sets of floor(10%) Edit and floor(5%) Delete targets selected by the fixed seed, one operation each over the hour with 50 slots/s. Delayed dispatches catch up at up to 60/s without dispatching before their original slots or extending the hour. W3 takes snapshots after 30 minutes of idle autovacuum, plain VACUUM of the term heap, and concurrent reindex of the lookup index.

`settings.json` records effective timeout, checkpoint and durability settings and the override inventory. The PostgreSQL 18.6 cluster uses `max_wal_size=8GB`, up from the production default of 1 GB. Measured SQL app sessions mirror the production 10 s statement timeout and JIT off. Search uses the production 2 s transaction timeout and forced generic plan. The backfill disables the statement timeout locally, and direct fixture RLS probes disable it on their own app connection. W1 uses the raised M1/S1 Send limiter, the app runs as `fukulow_app` on the private Docker network, and FORCE RLS is verified.

`report.json` includes stage execution status, reasons for skipped stages, and the Channel count and scope hash checked before sampling. Stage files include five-minute counters, W1 end times, WAL deltas, per-query latencies, EXPLAIN scan facts and consistency checks. `warmup.json` identifies Search failures by query label and records SQL failure metadata or the pagination error. PostgreSQL samples capture checkpoint, VACUUM and aggregate wait state at W1 and snapshot boundaries. `evidence.json` retains bounded psql timings and allowlisted cancellation reasons. WAL per operation uses the Message insert or update counter delta for that interval. PostgreSQL statistics can lag a commit, and the WAL delta includes background activity. Keep evidence files outside Git.

`w1-k6-series.json` stores one-second UTC epoch buckets through W1 Send drain, plus the timestamped Docker CPU samples. Each bucket contains drop and HTTP error counts, sampled VU peaks, and counts, maxima, and counts at or above 1 s for the three latency metrics. k6 timestamps HTTP metrics at completion. The harness also attributes long requests to the seconds they overlapped. In `report.json`, `send.dropTelemetry` shows adjacent buckets and PostgreSQL clock references to `w1-samples.json` or `w1-end-sample.json`. An empty coincidence list means neither signal was observed in that bucket. W1 keeps the existing k6 gzip output mode, reduces it after k6 exits, and removes the temporary point file.

`evidence.json` stores full-size MODEL timing under `modelTiming` outside the SQL group cap. Counts and nearest-rank percentiles use the dispatch second relative to W2 start. Latency runs from dispatch to session release and lateness is measured against the scheduler's assigned slot. Saturation is time with every MODEL session busy, apportioned by second through the window end. `report.json` and the console show 300-second diagnostic summaries. `model.dispatchUs` stores monotonic microsecond offsets in dispatch order. Validity checks the original window and slots, a minimum 16,667 µs between dispatches, and completion of every planned operation.

`w1-pg-diagnostics.jsonl` and `w2-pg-diagnostics.jsonl` sample aggregated waits, I/O, WAL, checkpointer counters and vacuum progress once a second. Collection and writes run on the client and housekeeping CPUs. PostgreSQL executes one read-only stats statement on its server CPU set with a 50 ms timeout. Estimate a few milliseconds per tick, unmeasured. The timeout budgets up to 5% of one backend's time at one statement per second. Each row is limited to 16 KiB plus its timestamp envelope. Diagnostics stop on failure and record status and counts in window evidence. They do not enter validity checks.
