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
The restore and every clone must match starting counts and the freeze XID.
The XID age may advance with setup and Sends, within 5,000 XIDs on restore and
10M overall. The fixture uses a fixed cut after churn Send 79,000 and a
visible middle through Send 162,000. Setup stops on a failed gate.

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

At the 34.47 GB reference size, budget about 187 GB free on the Docker
filesystem for prep and at least 52 GB free at the artifact destination.
Allow about 136 GB free plus retained WAL for each session after the artifact
is stored. The study's logical-restore proxy is 12–17 min. Backup, verification,
restore and each clone are extra. At 100–500 MB/s each 34.47 GB copy pass alone
takes about 1–6 min. Full-size prep, including the term reload and index build,
is unverified. Preflight has 15 min of exposure plus setup, drain and analysis.
The base windows have 8 h of exposure, plus overhead. Conditional D1b adds
2 h 40 min of exposure.

`--rehearsal` also accepts the small W1 export for an Ubuntu setup check. The
offline suite is `node --test load/diag-1318/*.test.ts`. For the small local
PostgreSQL integration test, set `STAGE_W_LOCAL_APP` to an existing release
image ID whose labeled revision contains the Stage S Search read path and the
mutations-only Channel log. Run `node --test load/diag-1318/prepare-postgres.test.ts`.
