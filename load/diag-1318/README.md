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
