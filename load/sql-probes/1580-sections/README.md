# PR 1626 personal Channel mute read probe

Measures `GET /me/sections` without a proxy and the captured layout snapshot from `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` through `ROLLBACK`. Each arm starts fresh with D-100 r1. Candidate W0 has no mutes. Candidate W1 fills each active Member’s accessible ordinary Channels as the migration owner, then runs `VACUUM ANALYZE`. Each SQL variant warms one transaction, then records 20 plain transactions and 20 EXPLAIN samples per read statement. HTTP warms the hot reader 20 times, then records 200 serial requests. Both lanes sweep 1/4/8/16 clients for 30 seconds each, and HTTP uses the same ordered roster of distinct Members in every arm. The run records the Section count, raw samples, plans, build provenance and verdict.

Under item 3, the only W1 HTTP serial performance gate is p50 ≤ 1.10 × base. Serial p95 is reported only. The p95 ≤ 1.20 × base and 100% HTTP 200 gates apply at each of the 1/4/8/16 client levels.

The W0 exact-bytes check assumes `muted_channel_ids` is serialized last. Any other field position makes the run INVALID.

**Smoke, rehearsal and formal each need their own maintainer go.** Mac smoke and the Ubuntu B/A rehearsal are **NOT EVIDENCE**. Formal runs B/A, A/B, B/A. Use a clean checkout at the posted harness SHA on Ubuntu with the #796 boot configuration. The formal run queues behind the current Ubuntu chain and the disk check before chain-1235. The orchestrator supplies current local `origin/main` and `origin/codex/1580-channel-mute` refs before image preparation and running.

**Docker-free check**

```sh
node load/sql-probes/1580-sections/run.ts --check
```

**Mac smoke** (one B/A pair)

```sh
probe=load/sql-probes/1580-sections
runs_dir=$(mktemp -d)
node "$probe/images.ts" --smoke --runs-dir "$runs_dir" --fill-mutes &&
node "$probe/run.ts" --smoke --runs-dir "$runs_dir" --fill-mutes
```

**Ubuntu rehearsal** (one B/A pair) or **formal** (three pairs)

```sh
probe=load/sql-probes/1580-sections
harness=$(git rev-parse HEAD)
runs_dir="$HOME/dev/fukulow/runs"
perf_helper=${FUKULOW_PERF_HELPER:-$(command -v fukulow-perf-helper)}
node load/harness-core/boot-796.ts check --measurement-user "$(id -un)"
```

Run only the authorized block.

```sh
node "$probe/images.ts" --rehearsal --runs-dir "$runs_dir" --harness-sha "$harness" --fill-mutes &&
node "$probe/run.ts" --rehearsal --runs-dir "$runs_dir" --harness-sha "$harness" --perf-helper "$perf_helper" --fill-mutes
```

```sh
node "$probe/images.ts" --formal --runs-dir "$runs_dir" --harness-sha "$harness" --fill-mutes &&
node "$probe/run.ts" --formal --runs-dir "$runs_dir" --harness-sha "$harness" --perf-helper "$perf_helper" --fill-mutes
```

Budget 12 minutes of timed windows for smoke or rehearsal and 36 minutes for formal, plus image builds, fresh seeds, capture, serial sampling, W1 fills and teardown. Allow about 25 minutes for either one-pair run and an hour for formal with images already built. An INVALID attempt needs a new go. A formal FAIL stops the merge. Recheck the server diff against the current refs before using a result with `node load/sql-probes/1580-sections/run.ts --check --result <results.json>`. A changed diff voids the result.
