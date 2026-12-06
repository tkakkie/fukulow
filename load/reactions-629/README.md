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

## Formal P-R3 on the Mac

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
