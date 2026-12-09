# #515 DIAGNOSTIC send probes

Every run is diagnostic and carries no #515 criterion evidence. The harness uses A `110a5242`, B `b975ffa0` and the U2 send settings and inputs from `0b66d632`. Each body runs B then A on fresh disposable stacks. The probe uses the full U2 Part B fixture (4,000 Members, 200 Channels, 5,000 prefilled Messages per Channel). Only one Channel receives sends. The U2 second-Organization fixture is present and there is no reader traffic. The runner checks the logical fixture checksum and applied settings before sampling each arm.

- P1 uses one in-flight request for 20 seconds per arm for each of the original and control bodies. Both have 16,000 UTF-8 bytes and 4,000 Unicode scalars. The four-scalar control can also change TOAST compression. Use B's INSERT and WAL comparison when interpreting that effect.
- P2 offers 100 sends per second for 20 seconds per arm using the U2 17-byte body, after five seconds of fixed-rate warmup. The app and database stay up between warmup and sampling. k6 starts a fresh client for the sampled window.
- Rehearsal uses 25 prefilled Messages per Channel, two-second sample windows and a one-second P2 warmup. Every window in both modes starts from a settled fixture and verifies one instrumented send before sampling.

## Ubuntu commands

Use Node from `.node-version` and the prepared #796 host. Build while the host is idle, before taking the launcher claim. The build archives each pinned revision and applies only its harness-owned patch. Image tags carry both revision and patch identity. The uninstrumented image tags used by U2 are separate.

```sh
node load/sql-probes/515-send/run.ts --check-patches
node load/sql-probes/515-send/run.ts --build
```

Run the following as the job commands in separate `load/launch.ts` queues. Set each job's `out` to the corresponding absolute fresh output directory outside the checkout and the job command's `--chain-dir` to its queue's absolute `chainDir`. Quote the maintainer's go for each stage. Use the U2 launcher settings and workload label `io.fukulow.load=slice5-ubuntu`. The app and PostgreSQL use the #796 server CPUs, and k6 uses the client CPUs in `fukulow796.slice`. The harness verifies effective cpusets before releasing the client.

```sh
node load/sql-probes/515-send/run.ts --rehearsal --out "$rehearsal_out" --chain-dir "$rehearsal_chain"
node load/sql-probes/515-send/run.ts --probe --out "$probe_out" --chain-dir "$probe_chain"
```

```sh
node load/launch.ts --queue "$rehearsal_queue"
node load/launch.ts --queue "$probe_queue"
```

The six sample windows take 12 seconds in rehearsal and 120 seconds in probe mode, with an additional 2 or 10 seconds of P2 warmup. Reserve roughly 3–8 minutes for rehearsal and 6–20 minutes for the probe including fixture setup and teardown. Image builds and launcher cooldown are separate.

## DIAGNOSTIC SQL and Rust send probes

`--p1-rust` runs B `b975ffa0` (reference), S `546a73a5` (SQL extraction before the advisory lock, inside the global permit), then R `c48f9ab8` (Rust preparation before the global permit). Each of P1 original, P1 control and P2 short uses that order on fresh stacks. The plan reuses the input sizes, fixture and verification procedure above. All three stacks use the same pinned PostgreSQL 18.6 image. Image tags and labels bind each full source revision to its harness patch SHA-256. The earlier `--p1-rerun` lives in the historical harness at `af40c80d`.

After independent harness-validity review and the respective maintainer approvals, use the same Ubuntu launcher procedure above. Use separate fresh output directories and queues for rehearsal and probe.

```sh
node load/sql-probes/515-send/run.ts --p1-rust --check-patches
node load/sql-probes/515-send/run.ts --p1-rust --build
# Rehearsal queue job
node load/sql-probes/515-send/run.ts --p1-rust --rehearsal --out "$rehearsal_out" --chain-dir "$rehearsal_chain"
# Probe queue job
node load/sql-probes/515-send/run.ts --p1-rust --probe --out "$probe_out" --chain-dir "$probe_chain"

node load/launch.ts --queue "$rehearsal_queue"
node load/launch.ts --queue "$probe_queue"
```

The nine windows use 18 seconds of rehearsal sampling plus 3 seconds of P2 warmup, or 180 seconds of probe sampling plus 15 seconds of P2 warmup. Allow roughly 5–12 minutes for rehearsal and 9–30 minutes for probe including fixture setup and cleanup. Image builds and launcher cooldown are separate.

The artifact set below is supplemented by `comparison.json` and `comparison.md`. They show p50/p95/p99 for HTTP and available phases, verified P1 serial sends/s, P2 accepted sends/s at 100 offered/s, terms per verified commit, statement WAL and cluster LSN bytes per verified commit. Phase notes identify combined intervals and untimed work. S measures SQL normalization, gram generation and deduplication as one round trip. R times preparation wait, worker time, normalization and gram/dedup separately. B has no Search spans.

Each sample requires HTTP 201 responses matched to committed Messages and successful phase traces, zero drops, matching fixtures and settings, and zero checkpoint, autovacuum, watched autoanalyze or statistics-reset activity. The collector compares every S or R commit with its window's first commit using byte-sorted UTF-8 terms. It saves that exact reference set and the per-commit checks in `commits.json`, then requires S/R equality for each of the three bodies. Any failure marks the comparison INVALID. DIAGNOSTIC results carry no formal performance verdict.

## DIAGNOSTIC relation WAL (#621)

`--wal-breakdown` selects the pinned R probe for original, control and short. Use the Ubuntu launcher steps above with `--wal-breakdown` in place of `--p1-rust`. Preview the plan anywhere with `node load/sql-probes/515-send/run.ts --wal-breakdown --dry-run`. The preview accepts the optional flags and exits before checking images or opening fixtures.

- Each `relation-wal.json` records the measured LSN range, the starting distance in bytes from the last checkpoint's redo LSN, and raw stats from the recorded `pg_waldump --version`. It reports record bytes, full-page-image (FPI) bytes and record counts per verified commit and per verified term row. Compare the record bytes for the per-Send comparison. FPI bytes reflect first touches since the checkpoint and can vary with the checkpoint distance, warmup and number of index pages touched.
- The relation inventory includes foreign-key targets such as `channels` and `users`. The `messages` filter includes locks from the term table's foreign-key check. The unfiltered total uses the same LSN range. A WAL record can match several filters, so the report bounds the attributed share between the largest filter and the lesser of their sum and the whole-window total. The unattributed bounds are the complement. LSN distance also includes WAL page and segment overhead. Changed relation identity or an unreadable range marks the run INVALID.
- `--without-maintenance --w1-fixture DIR` pairs R and R-without-maintenance on fresh disposable stacks. R runs first for original and short. R-without-maintenance runs first for control. `wal-summary.json` shows that order with verified-commit WAL, term INSERT and lock-to-COMMIT percentiles. The W1 check restores the original synthetic W1 database from `DIR/fixture.dump` (custom-format pg_dump). `DIR/case.json` supplies the original page parameters `organization`, `channels`, `candidates`, `tokens`, `beforeAt`, `beforeId` and `pageSize`. Use UUID strings for IDs, string arrays for Channels, candidate terms and tokens, a timestamp or `infinity` for the cursor timestamp and an integer for page size. `w1-explain.json` compares the generic #1303 Search plan, logical work counters and returned rows before and after dropping the index. It retains raw EXPLAIN buffers and timings for context.
- `--rebuild-index DUMP` adds a maintenance index rebuild from a custom-format synthetic fixture dump, including W1.
- Fixture provenance uses basenames and SHA-256 digests in metadata and the corresponding W1 or rebuild report. Each report also records the restored Message and term row counts.

Both index options default to off and require their own measurement approval. Use a fresh output directory for each approved run. Check `status.json` for validity before interpreting the report.

Prepare the #1303 fixture for `--w1-fixture DIR` on the Ubuntu host with Node from `.node-version` and Docker. Use a new or empty directory.

```sh
node load/diag-621/w1-fixture/run.ts --out "$fixture_dir"
```

Add `--dry-run` to preview the build without Docker, or `--scale small` for a smoke fixture. Use the default full fixture for Run 3.

### Run 4 isolated rebuild

Use the full W1 `fixture.dump` in an approved #796 launcher job with workload label `io.fukulow.diagnostic=621`. Put `fixture-meta.json` and `case.json` next to the dump. Both must contain JSON objects, and the metadata must specify `"scale": "full"`, the row counts and the dump size. Set `--out` and `--chain-dir` or set `FUKULOW_621_OUT` and `FUKULOW_621_CHAIN_DIR` in the job environment. Use separate fresh outputs for `--rehearsal` and the default probe. Both rebuild the same fixture.

```sh
node load/sql-probes/515-send/run.ts --wal-breakdown --rebuild-only --rebuild-index "$fixture_dir/fixture.dump" --out "$probe_out" --chain-dir "$probe_chain"
```

`--rebuild-only` uses the R PostgreSQL pin in a disposable cluster and skips WAL windows and app images. Add `--dry-run` to print the order without Docker. Setup checks the restored rows and index definition, reads back `checkpoint_timeout=1h` and the WAL ceiling of at least 8 GiB or twice the restored index size times `1 + checkpoint_completion_target`, rounded up to whole MiB. After drop, freeze, analyze and checkpoint, PGDATA needs free bytes for that ceiling plus twice the restored index size. Setup failures produce no result.

`rebuild-setup.json` records settings and capacity. Both it and `rebuild-index.json` record the fixture scale. `rebuild-index.json` reports server wall time, WAL bytes, restored and rebuilt index sizes, term row counts and `reltuples`, temp counters and logged totals, PostgreSQL I/O by backend type, host disk and memory counters, lock and phase bounds, and worker counts when available. Per-million-row figures are for reading only, not an extrapolation. Cache state is **post-restore OS page cache, not dropped**. Default `maintenance_work_mem` and `max_parallel_maintenance_workers` are recorded.

A checkpoint start, completion or counter change, or a change in term-table autovacuum or autoanalyze counts, makes the run INVALID. The report includes checkpoint starting flags. `rebuild-samples.jsonl` records 250 ms samples and query durations. The samples must bracket the markers and have no gap over 2 s. Every rebuild requires at least one in-window sample showing the build backend. Missing output is INVALID. Phases missed by sampling are listed as unobserved. Check `status.json` before reading the DIAGNOSTIC result (`evidence: false`).

## Stage 1 P2 repeat

`--p2-repeat` uses the same B/S/R images, U2 fixture and #796 launcher setup. The P2 short order is B · S R · R S · S R · R S · B on fresh stacks. Each probe window uses 5 s warmup and 20 s at 100 sends/s. The rehearsal uses 1 s warmup, 2 s sampling and 25 prefilled Messages per Channel, as in `--p1-rust`. Each window reports the wait sampler's effective interval and CPU cost as diagnostic instrument overhead. Unavailable sampler CPU counters fail rehearsal and are recorded in probe mode.

After independent review, obtain separate maintainer goes for rehearsal and probe. Use the Ubuntu commands above with `--p2-repeat` in place of `--p1-rust`. Keep a fresh queue, chain and output for each run. After the launcher exits, including on STOP, invoke the same harness arguments with `--finalize` to write `comparison.json` and `comparison.md` from the completed launcher session. A failed gate, invalid window or launcher STOP ends the run. There is no automatic rerun.

Stage 1 requires readable per-thread `/proc/<tid>/schedstat` counters from a kernel built with `CONFIG_SCHED_INFO=y`. A window fails if either the app or PostgreSQL has no CPU runtime or slice progress among surviving threads. With Linux 6.8 scheduler accounting, leave `kernel.sched_schedstats` at its existing value. The per-thread counters also work at `0`. [Linux 6.8 scheduler source](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/refs/tags/v6.8/include/linux/sched/stat.h#25)

The report is **DIAGNOSTIC / NOT EVIDENCE**. It uses the four adjacent S/R pairs. A pair qualifies if R's app COMMIT p95 is ≥3 ms and ≥2× S's. Three or four qualifying pairs read reproduced, zero or one read not reproduced, and two read inconclusive. The B windows show host drift.

`host-io.jsonl` records one-second device deltas and server-CPU I/O wait through stack setup and teardown. Use each window's `devices.json` and `boundaries.json` to identify the data and WAL series. `pre-window.json` records I/O wait with Tctl. I/O wait is report-only unless the approved job sets `--max-io-wait-percent` up front. Other window artifacts include PostgreSQL I/O and WAL snapshots, schedstat run delay, 10 ms target wait samples with backend PID and transaction ID, and ≥2 ms server COMMIT and lock-wait logs. App-role activity can include other transactions. The rehearsal checks the COMMIT logging boundary against a timed WAL fsync on a disposable transaction. The report estimates idle gaps and Channel queue overlap from the existing send traces.

## Artifacts

- `metadata.json`, `placement.json`, host records and `status.json` bind the run to its images, #796 placement and launcher session. Check completion before comparing the window summaries.
- Each body/arm directory holds the fixture identity, k6 attempts, app phase timestamps in nanoseconds, and the committed Message IDs, sequences and d3r term rows matched by client Message ID. The summaries show nearest-rank p50, p95 and p99 for app phases and terms per verified commit. App preflight starts after request extraction. Lock-to-COMMIT runs from the advisory-lock acknowledgment through COMMIT acknowledgment.
- `before.json` and `after.json` hold app-role statement counters and cluster WAL boundaries. `summary.json` divides run-level WAL LSN advancement by verified commits and reports maintenance counters. It separately reports executor time and statement WAL for each query. Nested statements can overlap top-level time and WAL. The aggregate COMMIT row also covers transactions from read-only preflight. Prepared-statement counts are session-local, so the recorded companion-session count cannot describe the app pool.
- `after.json` includes raw sampled Message INSERT plans. Trigger summaries use PostgreSQL's 10% `auto_explain` sample and show sample counts. A's digest is included in `messages_created` timing. The digest encoder can be inlined, so there is no standalone digest metric. B has neither trigger. [PostgreSQL auto_explain settings](https://www.postgresql.org/docs/18/auto-explain.html)
