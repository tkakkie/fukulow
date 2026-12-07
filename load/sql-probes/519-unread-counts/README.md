# #519 Channel-list counts probe (A3)

DIAGNOSTIC / NOT EVALUATED. Reproduces the #519 A3 prototype: the Channel-list Unread and Mention counts as committed at `65f63307`, against the A3 counter design, plus a send micro-bench. It gives no PASS/FAIL and is not evidence for any #196 or #519 gate. The product design and its pre-registered checks are on #519.

## Run

On an idle host (the operator checks for other measurement work first):

```sh
node --test load/sql-probes/519-unread-counts/probe.test.ts
npm --prefix load run check
node load/sql-probes/519-unread-counts/run.ts --smoke --out /absolute/new/dir/outside/checkout
node load/sql-probes/519-unread-counts/run.ts --diagnostic --out /absolute/new/dir/outside/checkout
```

Smoke takes about 30 s (one cut, a 5 s bench pair) and only validates the harness. Diagnostic takes about 4 min. The runner starts one disposable `postgres:18.6` container with no network (pinned digest, `shared_buffers=512MB`, `jit=off`) and removes it at the end.

## What it does

- Migrations, `deploy/db-roles.sql`, `deploy/db-grants.sql` and `LIST_COUNTS_SQL` come from the pinned commit through `git archive`/`git show`, so later product changes do not alter the baseline. Each migration runs in its own transaction, as SQLx applies them.
- `sql/seed.sql`: 1 Organization, 1,000 Members, 200 public Channels with 2,000 Messages each (senders rotate over 200 Members). Channel 1 has 200 Topics holding 70% of its Messages. The measured Member is Member 2. Member 2 sends every 97th seq, every 89th is deleted, and every 50th mentions Member 2. Then `VACUUM ANALYZE`.
- `sql/{current,a3}-fresh.sql`: 150 more seqs per Channel with autovacuum off on `messages`, so the tail is not all-visible, as under continuous sends.
- `sql/a3-schema.sql`: the prototype A3 schema and its backfill. `sql/a3.sql` is the A3 counts query. `sql/a3-ordinals.sql` writes the ordinals that mark-read would store.
- For each cut (75, 150, 575, 2,150 unread seqs per scope), `sql/setcut.sql` places Member 2's positions (with a Topic position for every Topic). The query then runs as `fukulow_app` with RLS active and the Organization set, as a prepared statement in auto plan mode. The runner saves the second `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)` in a read-only REPEATABLE READ transaction, then 30 timed executions without EXPLAIN after one warm-up, `pg_prepared_statements` counters and a checksum over every output row. Arm order alternates per cut. A checksum mismatch fails the run.
- Send: `sql/send-{current,a3}.sql` emulate the send statements in plpgsql (counter, Message, `channel_log`, Mention, Topic; no search terms). Each block runs `CHECKPOINT`, then pgbench with 8 clients for 30 s through `sql/bench.pgb`, and records the WAL between LSNs. Three pairs alternate the arm order.

## Output

`metadata.json` (commits, image id, settings, host, cache condition, repetitions), `reads.json` (per arm and cut: EXPLAIN time and shared blocks, timed samples with p50/p95, prepared counters, checksum, role/RLS check), `plans/*.json` (raw EXPLAIN), `sends.json`, `summary.md` and `status.json`. The output is a local working artifact and is not stored in Git.

## Limits

- EXPLAIN ANALYZE times include instrumentation overhead. Compare the timed p50/p95.
- The send bench runs as the superuser without RLS and emulates statements in one plpgsql call. It has no HTTP, pool, search terms, admission or network. Each 30 s block follows a `CHECKPOINT`, so full-page images inflate WAL and table growth lowers throughput over the run.
- The prototype differs from the proposed product design (DB triggers, one count table, kept Mention rows). See #519.
- One synthetic fixture on a shared Mac.

## §10 step 1: final design (`final.ts`)

DIAGNOSTIC. It compares the merged A3 design (`fd6a5949`: real triggers, backfill migration and `LIST_COUNTS_SQL`), plus the #820 UPDATE-first migration from `c672b0a4` in the final arm, with its parent `5ef561e5` on the same seed. Only the pre-registered stop rule from #519 §10 step 1 applies; it is not a gate.

```sh
node load/sql-probes/519-unread-counts/final.ts --smoke --out /absolute/new/dir/outside/checkout
FUKULOW_HOST_BUSY=/path/of/the/held/host-busy/marker \
  node load/sql-probes/519-unread-counts/final.ts --diagnostic --out /absolute/new/dir/outside/checkout
```

- **Schema:** both arms start from the parent's migrations and the same seed. The final arm then applies the A3 migration and, since the #814 fix (#820), the UPDATE-first follow-up from `c672b0a4`, each in its own transaction, as a deploy onto existing data would. The driver refuses any other A3 migration diff; unrelated migrations merged in between are not applied.
- **Reads:** at the same four cuts, as `fukulow_app` under RLS. The checksums must match and must be non-empty. The final arm's `count_drift` must stay false at every cut, and `message_counts_check` must be empty after the cuts and after the sends.
- **Sends:** `sql/send-current.sql` in both arms, because A3 does not change the app's send SQL. pgbench runs as `fukulow_app` with the Organization set as a per-database role default; RLS is checked before the blocks. 8 clients × 3 alternating pairs.
  - Each block runs `CHECKPOINT`, a 60 s warm block, then a 120 s measured block with `--log`.
  - `max_wal_size=64GB` and `checkpoint_timeout=1h` keep checkpoints out of the blocks. A block that crosses a checkpoint fails the run, after the block's results are saved.
  - A crossing is judged by server-log timestamps (`log_checkpoints=on`, `%m` prefix in UTC, both checked at start). The opening and closing starts are the first forced starts stamped at or after each `CHECKPOINT` request, on the server clock. Any start logged between them and stamped at or before the end of the measured block is a crossing. A start after the block ends, such as a WAL-driven one before the closing request, is recorded as `afterBlock` and not flagged. A `pg_stat_checkpointer` count change or a moved redo LSN up to the end of the measured block is also a crossing.
  - The log is polled until the closing start is visible (capture can lag; starts are logged in order). A log-read failure, an unreadable timestamp or 60 s without the closing start fails the block: it is never treated as clean.
  - The row is built as soon as pgbench completes. A closing `CHECKPOINT` or host-probe (`docker ps`/`docker events`) failure is recorded in the row's `errors`, the row is written to `sends.json`, and then the run fails.
  - Reported per block: tps, p95/p99 from the per-transaction log (the line count must equal pgbench's transactions), WAL bytes/send from the `pg_current_wal_insert_lsn()` delta, the `pg_stat_wal` bytes, records and full-page images, and images per WAL record.
- **Consistency check:** every `message_counts_check`, including the one in the A3 migration's backfill guard, runs under `statement_timeout = 45min` (fixed before the run; the last unbounded check took about 33 min on three blocks' rows). Drift, a timeout or any error fails the run at once; the check is never skipped. Results, with the migration as its own row, go to `checks.json` and `summary.md`. Each send block is written to `sends.json` before its check, so a failed check keeps every completed block.
- **Stop rule, fixed before the diagnostic run:**
  - Per pair, compute the final/current ratios. The rule fires when the median ratio exceeds a limit: WAL/send above 1.20, or tps below 0.90.
  - Every pair and every individual breach is reported.
  - A zero, negative or non-finite WAL/send, tps, ratio or median fails the run instead of counting as no breach (#803).
- **Run conditions:** `--diagnostic` requires the held host-busy marker and records its line in `metadata.json`. Smoke uses 5 s blocks and one cut, and only validates the harness.
- **Limits:**
  - WAL statistics are cluster-wide, so idle clones can add background WAL.
  - The send databases are reused across pairs, so the faster arm accumulates more rows.
  - Shared caches persist across blocks.
  - `docker events` returns at most the daemon's last 256 events. A container start is missed if more than 256 daemon events (any type) follow it before the post-block query; one block's own `docker exec` calls add far fewer. The query window opens at least 1 s before the pre-block `docker ps`, so a start between the two is not lost to whole-second rounding.
  - It is one plpgsql call per send, with no HTTP, pool or search terms.

### Send re-measure (`--sends-only`)

Approved by the maintainer on 2026-11-23 after the step 1 STOP; that STOP stands. Each run needs its own go.

```sh
node load/sql-probes/519-unread-counts/final.ts --smoke --sends-only --out /absolute/new/dir/outside/checkout
FUKULOW_HOST_BUSY=/path/of/the/held/host-busy/marker \
  node load/sql-probes/519-unread-counts/final.ts --diagnostic --sends-only --out /absolute/new/dir/outside/checkout
```

- **Unchanged:** the baseline and A3 pins (`c672b0a4` only adds the UPDATE-first migration), image, server settings, seed, `sql/send-current.sql` in both arms, `fukulow_app` under RLS, 8 clients and 4 threads, a forced `CHECKPOINT` then 60 s warm and 120 s measured per block, the checkpoint-crossing failure, and the stop rule.
- **Order, fixed:** blocks 1 to 6 are current, final, final, current, current, final (pairs 1 to 3, as in step 1).
- **Changed, with reasons:**
  - Reads are skipped (already decided by step 1), so no idle read databases add background WAL.
  - Each block runs on its own database, cloned from a per-arm template and dropped (`WITH (FORCE)`) after the block. In step 1 the two send databases were reused, so each block ran on the rows and autovacuum debt of earlier blocks; pair 1, the first two blocks, had current at about twice the tps of every later block.
  - Both templates get `VACUUM (ANALYZE)` before any clone, so no block pays the A3 backfill's vacuum or analyze.
  - `message_counts_check` runs on the final template and after every final block, on that block's database.
- **Host:** `--diagnostic` refuses to start a block while any other container runs, and fails a block if another container runs after it or started during it (`docker events`). Load average and containers are recorded before and after each block. The operator also holds the host-busy marker and runs no other workers.
- **Reported:** per block in run order: tps, p95/p99, WAL bytes/send, images per WAL record and per send, start and end times, host state. Per pair: both ratios and each breach. Every check with its duration.
- **No exclusion or rerun after results.** A failed run (setup, check, timeout or crossing checkpoint) is reported as failed. At most one rerun for a known setup failure, as #769 allows.
- **Time:** about 25 min of blocks, plus setup and three final-block checks (each expected well under the 45 min limit).

### Send-cost attribution (`--attribution`)

DIAGNOSTIC / NOT EVALUATED. Instrumentation lowers tps. Totals are not comparable to #796 or to the stop rule. Use only the split between arms.

For the Ubuntu smoke, run the five-second send smoke on the idle host, once plain (output unchanged) and once with attribution (checks the extensions and WAL inspection on a real server; it takes no CPU sets or frequency stage).

```sh
node load/sql-probes/519-unread-counts/final.ts --smoke --sends-only --out /absolute/new/smoke
node load/sql-probes/519-unread-counts/final.ts --smoke --sends-only --attribution --out /absolute/new/smoke-attribution
```

For the Ubuntu diagnostic, use a single job in the [#796 formal launcher setup](../../harness-core/README.md#796-frequency-validity-v3). Keep the image, disk and host gates, frozen floors, and `issue: 796` for launcher routing. Supply the go for this #519 diagnostic and fresh output paths. Put the following command in the job's `command` argv, then run `node load/launch.ts --queue /absolute/519-attribution-queue.json`.

```sh
node load/sql-probes/519-unread-counts/final.ts --diagnostic --sends-only --attribution \
  --cpu-sets 'server=2,4,6,10,12,14;client=1,3,5,9,11,13;housekeeping=0,7,8,15' \
  --frequency-v3 formal --perf-helper /absolute/fukulow-perf-helper --out /absolute/new/attribution
```

Attribution requires diagnostic sends-only. Formal v3 supplies the Ubuntu placement and host gates for the same six blocks. Control changes the arm order and caps a block. Rehearsal 2 is reserved for floor qualification. The stability report rejects attribution runs.

The probe checks for 40 GiB free on PostgreSQL's WAL filesystem and retains at least 8 GiB of recent WAL. It writes `block*/attribution.json` plus `attribution-summary.json` and `attribution-summary.md`. Unavailable WAL marks attribution incomplete and preserves the block's statement and function data.

## Channel-list counts plans (`counts-explain.ts`)

DIAGNOSTIC / NOT EVIDENCE. On the idle D-100 r1 baseline, the capture runs serial EXPLAIN/plain pairs, logs the sixth prepared execution with `auto_explain`, and runs pgbench at 1, 4, 8 and 16 clients. It uses `fukulow_app` with FORCE RLS.

From the checkout root, use mise, Docker with Compose and an idle Ubuntu host with the [#796 placement setup](../../harness-core/README.md#796-frequency-validity-v3). Set `RUNS_DIR` to an existing writable directory outside the checkout. The runner claims `HOST-BUSY` there and requires no running containers.

```sh
docker build --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" -t fukulow-519-counts-explain:local .
mise exec node@26.13.1 -- node load/sql-probes/519-unread-counts/counts-explain.ts --runs-dir "$RUNS_DIR" --image fukulow-519-counts-explain:local
```

On Mac, append `--smoke` for a short check. Each run writes `summary.md`, `plan-NN.json`, `plan-summary.json`, `auto-explain.log`, `pgbench-*.log`, `pgbench.json`, `host.json` and `placement.json` in its own directory under `RUNS_DIR`.

### Stored H3 run (2026-12-04)

DIAGNOSTIC / NOT EVIDENCE. The [§14 record](../../../docs/workflow.md#14-focused-sql-measurements) of PR 1392's merge bar, run once with the commands above on the checkout and image of `8f7e3c91`.

- **Result:** plain median 7.99 → 2.670 ms (bar ≤ 5.593). pgbench p95 at 1/4/8/16 clients: 2.641/4.500/8.671/17.176 ms. `LIST_COUNTS_SQL` merged unchanged as `9f8953ed`.
- **Raw data:** [`runs/2026-12-04-h3/raw.tar.xz`](runs/2026-12-04-h3/raw.tar.xz), 734,488 bytes, synthetic fixture only. SHA-256 `f5318cdb8203fcc27f4febac29f6dd61cdd9ba6e217e3e6b841e908572667fa7`; `SHA256SUMS` inside covers each file. One edit before bundling: the host's output path in `host.json` became `$RUNS_DIR`.
- **Retention:** until 2027-12-04, and longer while a current result or decision cites it.
- **Code and image:** commit and image IDs in `source.json`. PostgreSQL `18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42`, every setting in `postgres.json`.
- **Role:** `fukulow_app`, checked by the runner (it stops unless RLS is forced and active); FORCE RLS on the counts tables, REPEATABLE READ READ ONLY, transaction-local Organization context.
- **Plans:** `plan_cache_mode=auto`. `pg_prepared_statements` on the serial connection ended at 5 custom and 36 generic plans (`plan-summary.json`).
- **Cache and repetitions:** warm, one warm-up, then 20 alternating EXPLAIN/plain pairs; pgbench 30 s at each client count. No cold case and no repeat run.
- **Not stored:** the 7.99 ms "before" run (`e90835f8`, PR 1370).

## Direction 3 set-wise Topic counts

**DIAGNOSTIC / NOT EVIDENCE.** From the repository root on the Mac with the pinned
Node version and local Docker, run:

```sh
node load/sql-probes/519-unread-counts/setwise-run.ts /absolute/new/dir/outside/checkout
```

Pass `--smoke` for three serial pairs and two seconds per pgbench level.
Use a fresh output directory. The driver migrates and removes an isolated PostgreSQL
container. It compares the frozen `9146fcab` SQL with the working-tree statement
on the same settled D-100 r1 counts fixture. The SQL seed reproduces PR #1370's
200 public Channels, 4,000 Members, four chains (1, 10, 100 and 1,000 Replies),
100 background Topics on the size-100 Channel, every hundredth Reply tombstoned,
and the hot reader's 108 unread Topics, 1,208 unread Messages and 1,100 unread
Mentions. Authentication Sessions and replay data are outside the counts probe.

Each arm uses PR #1370's prepared serial sequence (one warm-up and 20 alternating
plain/EXPLAIN pairs) and sixth-execution auto_explain capture. pgbench uses
prepared counts with transaction-local Organization context over TCP loopback,
with 1, 4, 8 and 16 clients for 30 seconds each and alternating arm order.
Both use the app role, FORCE RLS, REPEATABLE READ READ ONLY, JIT off and auto
planning. pgbench binds each occurrence of a variable separately. Mac clients and
PostgreSQL share the unpinned VM. The output includes SQL, settings, plans,
plan attribution, prepared-plan counters and raw timing samples.

The CI plan guard also runs the D-1000 shape, with the 100 background Topics
on the size-1,000 Channel. It adds 20 already-read Topics per other Channel
in the hot Organization and 20 Topics per Channel in two more Organizations
(200 Channels each). This yields 24,056 append-counter rows in three
Organizations. The reader has 108 unread Topics out of 4,028 (2.68%).
The Ubuntu pre-merge run requires separate maintainer approval. Use PR #1370's
`counts-explain.ts` with its original D-100 r1 fixture, reviewed PR-head app image
and host placement.
