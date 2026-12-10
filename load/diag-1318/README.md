# #1318 Stage W

`node load/diag-1318/run.ts --check [--stage-s REPORT]` prints the offline plan.
The base order is D2, D1a, D0, D0, D1a, D2 at 50/s and D0, D1a, D2, D2, D1a, D0
at 250/s. A cost-only D1a failure triggers the registered D1b pairs. The
per-rate WAL selections must agree. All Stage W output is diagnostic.

## Build the Ubuntu artifact

Use Node 26.13.1 and the #796 host configuration. Use a clean, pinned Stage W
checkout and the full #621 W1 export, `runs/621-w1-full-20261205T231342Z`.
Its `fixture.dump` SHA-256 is
`949b6119e10decdccaccb98181f0784db400bde18cb6ae43ff2d57266a38d219`.
Keep the export metadata and case file alongside the dump.

1. Read the app revision from `fixture-meta.json`. Build or load its release
   image with OCI label `org.opencontainers.image.revision` set to that full
   revision. To build it from a local checkout, use the following commands.

   ```sh
   app_rev=$(node -p 'require(process.argv[1]).commit' "$w1_dir/fixture-meta.json")
   git worktree add --detach "$app_tree" "$app_rev"
   docker build --label "org.opencontainers.image.revision=$app_rev" -t "stage-w-app:$app_rev" "$app_tree"
   app_image=$(docker image inspect --format '{{.Id}}' "stage-w-app:$app_rev")
   ```

2. Load the PostgreSQL and k6 digests printed by `--check` and shown in
   `stack.ts`. Put the following command in the Ubuntu launcher job's argv.
   Use absolute paths, a fresh artifact directory, and the quoted build go.
   Use issue 1318, the pinned harness worktree and commit, and
   `workloadLabel: "io.fukulow.stage-w"`. Set `hostBusy` to the absolute
   `runs/HOST-BUSY` path and use the #796 cooling and airflow fields. Run the
   queue with `node load/launch.ts --queue "$queue"`. The launcher format and
   #796 setup are in [harness-core](../harness-core/README.md#launching-runs-867).

   ```sh
   node load/diag-1318/run.ts --prepare --fixture "$w1_dir" \
     --fixture-sha256 "$w1_dump_sha" --app-image "$app_image" --out "$artifact"
   ```

3. Keep the successful output directory. Record SHA-256 of
   `fixture-manifest.json` as `artifact_sha`. The manifest pins the verified
   physical archive, app image, source dump, harness revision, PostgreSQL
   image and Stage S report. Preparation checks the migrated schema, scoped
   history, Unread totals, three physical term zones, lookup index, r6 anchor
   counters and nonvisible term profiles. The profile compares the initial W1
   tail and 1,000 fixed app Sends against r6's 18k append generator. It bounds
   terms per Send and per-Message anchor gram prevalence within 8 percentage
   points. The build publishes the manifest after a trial restore.

The full-size gates are `u` 0.17–0.18, reltuples within 1% of 159.76M, 57,891
nonvisible pages ±1%, 84–89 rows per heap page and zero inserts since vacuum.
The restored template and every measurement clone check the manifest's Message
and Channel fingerprint, Unread totals and read positions, and Search lookup,
anchor counters and nonvisible term profile. The preparation probe checks the
starting fingerprint and Unread totals before generating Search evidence.
Geometry, zone placement and the freeze XID are checked after the state scans.
The XID age may advance with setup and Sends, within 5,000 XIDs on restore and
10M overall. The fixture uses a fixed cut after churn Send 79,000 and a
visible middle through Send 162,000. A failed clone gate drops the clone and
invalidates the session before Member seeding, arm settings, app startup or traffic.

Verification scans can warm PostgreSQL and OS caches, set hint bits and prune
pages on access. All arms use the same check order. A checkpoint flushes dirty
pages and WAL before the opening counters. The cache warming carries into the
window. Verification limits temporary files to 1 GiB per PostgreSQL process.

## Preflight and timed sessions

Use a fresh approved launcher queue for preflight and for each timed night.
For all three, pass the same `--fixture "$artifact" --fixture-sha256
"$artifact_sha" --app-image "$app_image" --wal-budget-gb "$wal_gb"`.
Pass a fresh `--out` per job.

- `--preflight` executes D0, D1a and D2 once each at 250/s for 300 seconds on
  fresh clones with the normal drain and closing VACUUM. It publishes
  `preflight.json` after cleanup. The receipt contains no timing or window rows.
- `--run --rate 50 --stage-s "$stage_s" --preflight-receipt "$preflight/preflight.json"`
  runs the first night. The Stage S report must match the pinned SHA-256.
- For the second night, use the same run arguments with `--rate 250` and
  `--resume "$night1/windows.json" --resume-sha256 "$night1_sha"`. A triggered
  D1b extension starts at 50/s and needs its own approved continuation.
  Only completed, cleaned timed sessions publish `windows.json`.

At the 34.47 GB reference size, prep needs about 187 GB free on the Docker
filesystem and 52 GB at the artifact destination, about 239 GB when shared.
For preflight and timed sessions, allow about 136 GB on the Docker filesystem
plus the retained WAL budget. This includes extraction at the reference size,
with more space reserved if the archive is larger. The output filesystem needs
the archive size for a temporary verified copy plus 40 GiB for generated bodies,
logs, samples and reports. The harness sums the budgets on a shared filesystem
or when device identity is uncertain. It checks space before creating `--out`
and removes the staged copy after extraction.

The study's logical-restore proxy is 12–17 min. Backup, verification, restore
and each clone are extra. At 100–500 MB/s each 34.47 GB copy pass alone takes
about 1–6 min. Full-size prep, including the term reload and index build, is
unverified. Preflight has 15 min of exposure plus setup, drain and analysis.
The base windows have 8 h of exposure, plus overhead. Conditional D1b adds
2 h 40 min of exposure.

`--rehearsal` also accepts the small W1 export for an Ubuntu setup check. The
offline suite is `node --test load/diag-1318/*.test.ts`. For the small local
PostgreSQL integration test, set `STAGE_W_LOCAL_APP` to an existing release
image ID whose labeled revision contains the Stage S Search read path and the
mutations-only Channel log. Run `node --test load/diag-1318/prepare-postgres.test.ts`.

## WAL size diagnostic

Rebuild the physical fixture at the pinned harness commit. With a separate
Ubuntu launcher go and the same `io.fukulow.stage-w` claim and placement, use
the following job command with a fresh output directory.

```sh
node load/diag-1318/run.ts --wal-check --fixture "$artifact" \
  --fixture-sha256 "$artifact_sha" --app-image "$app_image" \
  --wal-budget-gb "$wal_gb" --out "$out"
```

Allow about 136 GB free on the Docker filesystem plus `$wal_gb` GB. The
output filesystem needs the archive size plus 40 GiB. Add the two budgets
when the filesystems are shared. `--wal-budget-gb` still caps retained WAL
per cell in decimal GB. The window guard requires both filesystems to pass its
first check, then polls one second after each check. It aborts on an observed
breach of the 50 GB database or 1 GiB output reserve, on a fourth consecutive
3-second database `df` timeout, or on any other observer error. Each timeout
is logged in `disk-timeouts.ndjson`. The database can go roughly 16 seconds
between a good reading and the next reading or abort. At the failed preflight's
estimated 180 GB of writes per 300-second cell, that is about 9.6 GB of writes.
If writes consumed free space at that rate from the reserve, it would fall to
about 40.4 GB. Actual space consumption can burst, so the reserve is a sampled
threshold and free space could fall as far as zero.

Budget 30–60 minutes plus up to 80 minutes of host idle waits after the roughly
25-minute fixture rebuild. Before settings and again before cloning, each cell
checks the claim, containers, workers and host conditions while waiting for the
15-minute load average to fall below 3. The two waits share a 20-minute budget
per cell and are recorded in `host-idle-*.json`. A failed check or exhausted
wait invalidates the run. The pre-window check still verifies the other host
conditions after cloning. The run includes 20 minutes of exposure, up to 40
seconds of k6 grace, one restore, four clone verifications and copies, and
checkpoint cleanup.

On the restored cluster, the diagnostic runs A, B, B, A at 250 Sends/s for
300 seconds each using D0. Each fresh clone uses the reloaded and verified
`max_wal_size` before its opening checkpoint. When a cell ends, the harness
releases its retention slot, removes the app and drops the clone. Between
cells it reloads `max_wal_size` at 1 GB before the forced cleanup checkpoint
and verifies that redo has advanced past the previous cell's WAL. It then
applies the next cell's size. PostgreSQL can retain recycled files, so each
cell records `pg_ls_waldir()` bytes at window start. The cumulative log must
show the forced opening checkpoint after that cell's own marker.

Each cell reconciles 75,000 scheduled Sends to HTTP 201 ACKs, HTTP 429/500/503
refusals, k6 drops and unfinished Sends. Unfinished Sends include interrupted
iterations and transport failures, which the report counts by k6 error code
including HTTP timeouts (1050). k6's cutoff falls between the last planned arrival
and the 300-second endpoint. A count mismatch, unexpected HTTP status, or
missing or unrecognized transport error invalidates the run. PostgreSQL inserts
can include Sends that failed at the client, and ACKs during k6 grace can arrive
after the ending counter sample. The report includes both ACK counts and the
counter deltas.

The sampler records late or missed interior observations, including observer
timeouts. It requires opening and ending counters within five seconds and
checks their statistics epochs and counter order. Startup, collector failure
at a boundary, process failure and missing summary data remain INVALID.
The clone's Search and fixture checks still run. Search timings and Stage S
scoring are outside this load. The WAL retention ceiling still applies.
The diagnostic skips relation inventory, `pg_waldump`, the closing VACUUM
and its attribution. It keeps autovacuum logs and activity, including ongoing
work and log/statistics differences, without waiting for workers to finish.
Unreadable logs, catalog or anti-wraparound vacuum, and host, placement,
fixture, settings, disk or cleanup failures stop the run without a rerun.

`wal-check-report.json` is emitted after cleanup and labeled
**DIAGNOSTIC / NOT EVIDENCE**. Each cell's `samples.ndjson` includes PostgreSQL
wait groups by backend type, wait type and event every 10 seconds.
With the pinned PostgreSQL image cached locally, the settings integration
test is `WAL_CHECK_LOCAL_PG=1 node --test load/diag-1318/wal-check-postgres.test.ts`.

## Residual timeout diagnostic

**DIAGNOSTIC / NOT EVIDENCE.** `node load/diag-1318/run.ts --check --residual`
prints the eight-cell plan offline. A separately approved launcher job uses
the WAL diagnostic command above with `--residual`. A separately approved
rehearsal replaces `--wal-check` with `--rehearsal` and keeps `--residual`
and the physical fixture arguments. It runs one 30-second 16 GB cell through
the same recorders, budget checks and bin aggregation.

The full diagnostic runs ABBA then BAAB. Each cell records one second at a
time for 60 seconds before arrivals, 300 seconds of arrivals, and through k6
drain and checkpoint completion. `sends.ndjson` has client issue and finish
times and the raw HTTP status and transport code. `k6-timeline.ndjson` has
timestamped drops and active VUs. `residual-samples.ndjson` has Linux and
PostgreSQL samples, swap and the cost of recording. The existing fixture has
`pg_visibility`, so the sampler records current all-visible and all-frozen
page counts for the term table. The pinned app has no pool metrics endpoint.

`diagnostic-cell.json` contains phase boundaries, thresholds and comparison
bins. `residual-report.json` lists the matched intervals and per-cause
verdicts. Each comparison uses 16 GB repeats and holds the other observed
exposure states fixed. A repeat is evaluable only with two matched pairs and
at least 10 matched-exposed timeouts; control timeouts never count. Insufficient comparisons and inseparable signatures
leave attribution unresolved. The recorder aborts on budget or validity
violations and leaves partial files for diagnosis.
