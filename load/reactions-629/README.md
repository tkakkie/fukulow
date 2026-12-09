# #629 PR 7 preregistration

Review the frozen D4–D6 config with the repository's pinned Node version.

```sh
node load/reactions-629/inspect-config.ts --print-config
node load/reactions-629/inspect-config.ts --check
node --test load/reactions-629/*.test.ts
```

The maintainer approves this config before P-R3 or P-R6 runs. Each run needs its own go.
The seeds, expanded cursor schedule, warm-up counts, refill subscriber set size, deleted Message distribution, Organization mix and sampling per Channel case are proposed.

The harness resolves page and purger statement sources to full observer keys on each pinned arm. It saves the bindings, fixture checksums, raw samples, observer snapshots with SQL text, and logged maintenance intervals. Handshakes, discarded warm-ups and the psql pass take place outside timed brackets. The judge attributes the exact receipt and DM reclamation lookups by database, effective role, query level and SQL identity. Those deltas stay separate from page calls and target buffers. Any other shared-buffer activity invalidates the bracket.

Cell a uses the #515 Part C REST schedule from the settled fixture, including for REST limit 200, plus its 50-position WebSocket gap. Expanded overlay pages use fixed depths. Cell f's tail has 50 positions on directly seeded tombstones, so REST limit 200 also returns 50. The judge applies the #137 timeline ceiling on Mac and Linux.

For D6, the harness records every Organization visit's purge outcome, then samples the expired backlog at the end of each complete sweep. It supplies the per-Organization sample plus the summed row count and maximum age. The first complete sweep is the baseline, and comparisons continue across complete sweeps. A discovery cursor wrap is insufficient evidence of purge success.

## Untimed calibration on the Mac

```sh
node load/reactions-629/run.ts --calibrate --candidate <full-candidate-git-sha>
```

The launcher uses the main checkout's `runs/HOST-BUSY` as an exclusive claim.
It builds both Git objects and starts disposable Compose stacks from each
arm's deployment files. Evidence goes in `runs/reactions-629-*`. Calibration
records request completeness, statement counts, purge evidence, and D6 fixture
verification. It exits nonzero when a check cannot be evidenced.

## Formal P-R6 on the Mac

After the maintainer's go for this run:

```sh
node load/reactions-629/run.ts --formal-pr6 --candidate <full-candidate-git-sha> --go '<issue-comment-url>'
```

Use a fukulow issue-comment permalink for the go. The launcher records the
suite and link in `runs/reactions-629-pr6-*/configuration.json` with the replay
verdict in `formal.json`. It shares calibration's exclusive host claim and
provisions fresh matched arm stacks for each replay point.

P-R6 arm B is pinned to B′ (`6e76829ceb9af0508657bd2c54110c82ca8cf103`).
B′ adds the opt-in one-connection purger pool and the PR 1426 receipt visit
trace to `ae1cb3b3`. All 11 preregistered SQL statements were re-derived from
B′ and are byte-identical to the original SQL. The source identity test reads
both commits from the local Git object store.

Both arms use `FUKULOW_RECEIPT_PURGE_DATABASE_URL` with a dedicated purger
role. Calibration and timed replay require distinct observer, API, refill
and purger roles. D6 stacks enable `FUKULOW_RECEIPT_PURGE_MEASUREMENT=1`
to record purge visit outcomes on both arms.

### P-R6 Mac conditions for the full-size rehearsal

- Each of 72 cells uses four matched blocks per arm in B/A, A/B, B/A, A/B order.
  Each block takes 1,600 samples with four HTTP or WebSocket lanes at 400
  requests each, or 1,600 single-client pgbench refill transactions. The
  eight replay points yield 576 blocks and 921,600 timed replay samples.
  Apply the 10% rule to the spread of the same four block p95 values per arm.
- Discard 20 warm-up pages per lane or 80 refill probes per block. Run the
  diagnostic outside timing, settle for two seconds, then sample one second
  apart until three consecutive samples are quiet. The 120 s preparation
  bound includes settling, all host sample commands and any Session window
  alignment, including its SQL observations. Each command uses the time left
  on that bound. A timeout, interruption or command failure makes the run
  INVALID and saves the samples so far, the failure reason and any affected
  command. Save wait start, end and duration, non-quiet count and whether the
  bound was hit. Results list the blocks that
  retried or hit the bound, their count, total and max wait, and the busiest
  foreign process in each non-quiet sample. Sample again at block end and
  cool down for two seconds. The timeline ceiling probe follows the same rules.
  Initial Docker inspection and each block or timeline end capture have a
  separate 20 s limit. If an end capture fails, the harness saves the timed
  samples and any completed bracket.
- Use a local Docker Desktop VM with 10 vCPUs and a 20 GiB memory allocation.
  Record the daemon's reported CPU count and effective memory. The harness
  requires 19–20 GiB of usable VM memory and the same reported byte count
  throughout each replay point. Only the two arm stacks may have running
  containers. Record one-, five- and 15-minute host load, `pmset -g therm`
  and foreign-process CPU. Require nominal thermal status, one-minute load
  per logical CPU at most 0.5, foreign processes at most 20% of one CPU
  each, and foreign CPU at most 80% of one CPU in total. The launcher fails
  the run if the host checks fail.
- A WebSocket lane uses two distinct Accounts across warm-up and timing.
  Each Account alternates between two sockets opened before timing, with at
  most 250 subscribe/unsubscribe pairs. The observer finds the next exact
  Account Session recheck, allows five seconds for the worker to finish,
  then brackets one block before the next possible 30-second tick. If quiet
  qualification misses the opening, observe a fresh window and require three
  quiet samples again within the same 120 s bound. A block that crosses the
  window is INVALID. Each fresh subscription still requires
  exactly four access reads for registration, post-registration refresh,
  catch-up refresh and confirmation refresh.
- Reserve five hours for one full-size rehearsal. The estimate is about
  four hours and 15 minutes, including fresh fixtures and the cell a
  protocol pass. The previous 105-minute run spent 32 minutes in replay
  brackets. Scaling those brackets adds about 19 minutes, the fixed host
  waits add about 60, and Session alignment plus extra warm-up and protocol
  capture account for the remaining estimate. Label the rehearsal
  **REHEARSAL / NOT EVIDENCE**. The subsequent formal run needs a separate go.

Cell a combines target and support statement calls per page from timed snapshots
with per-request PostgreSQL protocol counts from one serialized pass of the
same cursor schedule on each arm. The pass runs after timing, capturing each
group of 50 serialized requests before Docker can rotate their logs.
Statement duration logging is enabled and verified for capture, then reset
and verified.
WebSocket handshakes and shared-refill SQL preparation are outside the page
counts. The evidence records Parse, Bind, Execute and simple Query separately.
Missing, unparseable or mismatched protocol evidence makes cell a INVALID.
Before each shared-refill block, an untimed pass runs the same statements for
the block's cursor and subscriber set. The harness checks the rows and hydration
and records their SHA-256 checksum with the cursor outside the observer bracket.
It saves the timed pgbench transaction log and failure output. Incomplete
untimed evidence, failed timed iterations or missing timed samples make the
cell INVALID.

## Ubuntu #796

Use the qualified x86-64 Ubuntu host with the #796 boot setup, rootful Docker on a
local Unix socket, systemd cgroup v2, and the repository's pinned Node. The
same P-R6 cells, block order, warm-ups, settle and cool-down, 120 s preparation
bound, Session windows, thresholds and INVALID rules apply. Use a separate go
for each calibration or formal launch and the issue-comment permalink for P-R6.

- App and PostgreSQL share CPUs `2,4,6,10,12,14` under `fukulow796.slice`.
  Each arm's single pgbench client uses `1,3,5,9,11,13` and the same
  PostgreSQL Unix socket through a read-only volume mount. It uses the arm's
  PostgreSQL image and the same script, role, transaction boundaries and
  pgbench latency log. Untimed refill validation and observer psql use the DB
  container as before.
- HTTP, WebSocket and timeline lanes are asynchronous in the coordinator's
  Node process. Run it and the launcher on `0,7,8,15`. Keeping the lanes in
  that process preserves their event loop, open sockets and bracket boundaries
  on both arms. Moving them to the client set would require moving the
  coordinator too or changing how the lanes are scheduled. The app publishes on
  IPv4 loopback. The harness records verified process affinities and effective
  cgroup cpusets. For launcher and coordinator cgroups that inherit their
  cpuset, the harness reads the nearest ancestor that exposes it and still
  verifies every thread's exact affinity. Placement mismatch makes the run INVALID.
- Record and check the full #796 host conditions, including systemd services and
  snap, before quiet qualification starts at each formal replay point and after
  the point finishes. A violation at either boundary makes the run INVALID.
  The ACPI platform profile must be `performance` and is read only at these
  two boundaries.
  Resolve the local Docker endpoint and read daemon information at both
  boundaries. Docker NCPU and MemTotal must stay constant across the point.
  Each sample checks load average, sysfs power settings (including governor and
  AC), placement, and that exactly the arm containers are running. Require a
  one-minute load average at most 8 across the host's 16 logical CPUs
  (0.5 per CPU), no foreign process above 20% of one CPU, and total foreign CPU
  at most 80% of one CPU. Both arms share six server CPUs. Six busy server
  CPUs plus the Node event loop give seven runnable tasks, or eight with one
  pgbench client. Additional runnable threads, Docker work, or tasks blocked in
  uninterruptible I/O can take the load above eight even with only our workload.
  Linux load average includes that activity and decays after the block.
- Ubuntu quiet qualification scans `/proc`, waits 500 ms, then scans again.
  After the closing scan, make one running-container list request through the
  local Docker Unix socket. Use the full container IDs, PIDs and cgroups
  recorded at the point start to check live process identities and CPU masks
  in procfs and sysfs. Read load, power and thermal settings at every sample.
  Successive opening scans are at least one second apart,
  with at least 250 ms after the previous checks finish for daemon activity to
  subside. For WebSocket, the first attempt settles for 2 s after observing the
  Session recheck. The target for host checks is under 100 ms per sample.
  The three samples must finish before the window opens at 5 s. The quiet
  wait can retry within its original bound. Each WebSocket block takes two
  timed halves of 200 requests per lane. Each half qualifies in a fresh
  Session window using the same preparation bound. Both arms keep the block's
  sockets, Accounts and cursor order, with the 20 warm-up pages per lane
  before the first half only. The idle gap can change cache warmth, GC and
  connection state. Both arms use the same wait and reuse policy. A half
  that crosses its window stops the run as INVALID. Half files are diagnostic
  and only the complete block enters the judge. Wait diagnostics identify
  each half separately.
- For replay and timeline, the end verdict averages user plus system CPU tick
  deltas over a fresh monotonic interval. The replay scans bracket the opening
  SQL observation, timed requests and closing SQL observation. The timeline
  scans bracket the requests themselves. Session alignment, refill script
  staging, host checks, log reads and cool-down are outside the interval. The
  evidence records both scans, the lead-in duration and `hostChecksMs`.
  For split WebSocket blocks, exclude the gap by summing timed durations,
  SQL counter deltas and CPU scan intervals. Sum CPU ticks by process
  identity before dividing by the combined scan duration. Check maintenance
  against each timed SQL bracket and reset continuity across the gap. Pool
  raw samples in the original lane order before computing block p95 and
  normalise total statement counters by all 1,600 pages.
- The preregistered own-CPU classification includes the launcher tree, app, DB
  and refill client cgroups, and Docker infrastructure. This includes descendants
  of `dockerd`, `containerd` and `containerd-shim` (the 15-byte `/proc` `comm`
  for `containerd-shim-runc-v2`), such as `runc`. Observer psql runs in the DB
  cgroup. Linux exposes `kthreadd` and its descendants in `/proc`. This tree
  services workload I/O and networking. Its CPU is recorded separately and
  excluded from the foreign limits. The Mac process check has no corresponding rows.
- New surviving processes contribute from their start, and PID reuse is
  identified by starttime. Vanished or unmatched foreign counts are diagnostics.
  The two scans cannot measure the missing CPU delta, and a process whose entire
  lifetime is between scans is invisible. Whole-host CPU would include own work
  outside the arm cgroups. Reaped-child counters can include CPU from before the
  interval. A missing accepted quiet sample or non-quiet end sample makes the
  run INVALID without retry.
- Use the #515 Ubuntu launcher cooling settings below. Keep the launcher's
  thermal, frequency, clock and host records with the run. Boundary thermal
  samples use the same #796 recorder, which reads procfs and sysfs without
  spawning commands. They have no additional block threshold.

The Mac-based estimate is about four hours and 15 minutes of work. With
consecutive 30 s windows and 9.45 s per half, the 144 split blocks add about
49 minutes before any extra realignment. Allow for host cooling before launch.
A full-size rehearsal is **REHEARSAL / NOT EVIDENCE** and takes a separate go.

### Read-only preflight

From the prepared worktree, use a fresh check-log directory. Pass the shared,
absolute `runs/HOST-BUSY` path used by the measurement queues. Its parent
directory must exist. On the Ubuntu host, `runs` is a sibling of `repo`.
The launcher briefly holds that marker, writes the check output to
`reactions-629-check-host.log` and releases the claim. The check confirms both
arm commits are in the local Git object store, checks host placement and takes
one quiet capture with zero running containers. It needs no go and starts no stack.
Container placement and the socket mount are verified when the real stacks start.

```sh
mkdir -p "$check_dir"
env -u DOCKER_CONTEXT DOCKER_HOST=unix:///var/run/docker.sock \
  taskset -c 0,7,8,15 node load/launch.ts --check-reactions-629 "$candidate" \
    --chain-dir "$check_dir" --host-busy "$runs/HOST-BUSY"
```

### Launch calibration or formal P-R6

Create a fresh chain directory and a queue JSON file. The example calibrates.
Use absolute paths, the full commit of the clean harness worktree and the full
candidate commit. The launcher passes its claim in `FUKULOW_HOST_BUSY`.
Put the new `reactions-629-*` output directory directly in the marker's
parent `runs` directory, where the harness also checks prior go records.
Set `FUKULOW_629_OUT` to the same path as `out`. Have the pinned PostgreSQL image from each arm's `load/compose.yml`
available locally before launch. Retain the chain and output directories together.

```json
{
  "name": "reactions-629-calibration",
  "chainDir": "/measurement/runs/reactions-629-calibration-chain",
  "hostBusy": "/measurement/runs/HOST-BUSY",
  "jobs": [
    {
      "name": "calibration",
      "issue": 629,
      "worktree": "/measurement/repo/wt/629-ubuntu",
      "commit": "<full harness SHA>",
      "command": ["node", "load/reactions-629/run.ts", "--calibrate", "--candidate", "<full candidate SHA>"],
      "out": "/measurement/runs/reactions-629-calibration",
      "env": { "FUKULOW_629_OUT": "/measurement/runs/reactions-629-calibration" },
      "go": { "quote": "<maintainer's calibration go from chat>", "date": "<date>" },
      "workloadLabel": "io.fukulow.load=reactions-629-ubuntu",
      "thermalSampleSeconds": 5,
      "cooldown": { "maxTctlC": 50, "maxWaitSeconds": 1200 },
      "requireHost": { "boost": "0", "policyBoost": "0", "platformProfile": "performance" },
      "confirmations": { "airflow": { "quote": "<maintainer's L3 airflow confirmation>", "date": "<date>" } }
    }
  ]
}
```

For formal P-R6 use a fresh chain and output, quote its go in the queue, and
use this job command array.

```json
["node", "load/reactions-629/run.ts", "--formal-pr6", "--candidate", "<full candidate SHA>", "--go", "<issue-comment permalink>"]
```

Launch either queue from the prepared worktree.

```sh
env -u DOCKER_CONTEXT DOCKER_HOST=unix:///var/run/docker.sock \
  taskset -c 0,7,8,15 node load/launch.ts --queue "$queue"
```

## Formal P-R3

`--formal-pr3` is disabled. The P-R3 write workload (Sends on both arms and
Reaction writes on the candidate alongside D6) lands in its own PR, which
re-enables the mode. P-R3 then needs its own go. Each formal mode refuses a
go link already recorded for the other suite.

Before D6 observation, the launcher verifies the seeded keys and counts,
rebases expiry times and checks each Organization's expiry distribution in one
transaction. The arm's `*-reclaim-verification.json` records the counts, bounds,
histogram summary and the database clock sampled immediately after commit.
A mismatch rolls back. Missing evidence of a commit before the scheduled
start makes the arm INVALID and is an issue during calibration.
