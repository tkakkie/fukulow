# #629 PR 7 preregistration

Review the frozen D4–D6 config with the repository's pinned Node version.

```sh
node load/reactions-629/inspect-config.ts --print-config
node load/reactions-629/inspect-config.ts --check
node --test load/reactions-629/*.test.ts
```

The maintainer approves this config before P-R3 or P-R6 runs. Each run needs its own go.
The seeds, expanded cursor schedule, warm-up counts, refill subscriber set size, deleted Message distribution, Organization mix and sampling per Channel case are proposed.

The future harness resolves each statement source to its full observer key for the pinned arm before timing. PostgreSQL assigns these keys on the arm's instance. The harness records the bindings with the fixture checksums, samples raw requests, takes observer snapshots around timed blocks, and captures logged maintenance intervals. WebSocket handshakes, discarded warm-ups and the psql pass take place outside those brackets. The statement judge counts page and support calls by key. Purger deltas are recorded separately. Other statements with shared-buffer activity invalidate the bracket.

Each surface, Channel case and reactor point runs four matched 1,000-request blocks per arm. Cell a uses the #515 Part C REST schedule from the settled fixture, including for REST limit 200, plus its 50-position WebSocket gap. Expanded overlay pages use fixed depths. Cell f's tail has 50 positions on directly seeded tombstones, so REST limit 200 also returns 50. The judge applies the #137 timeline ceiling on Mac and Linux.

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

Cell a combines target and support statement calls per page from timed snapshots
with per-request PostgreSQL protocol counts from one serialized pass of the
same request schedule on each arm. The pass runs after timing, with statement
duration logging enabled and verified for capture, then reset and verified.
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

After the maintainer's separate go for P-R3:

```sh
node load/reactions-629/run.ts --formal-pr3 --candidate <full-candidate-git-sha> --go '<issue-comment-url>'
```

The launcher records the suite and link in `runs/reactions-629-pr3-*/configuration.json`.
Each formal mode refuses a go link already recorded for the other suite.
See P-R3's `formal.json` for the write latency and per-arm D6 verdicts.

A formal P-R3 workload also requires Reaction writes. The runner issues Sends
on both arms and Reaction writes on the candidate along with D6, using the
configured rates and 600-second window. It measures HTTP acknowledgments or
responses and delivery to a separate WebSocket peer or subscriber, applying
the registered absolute limits and Send regression limit. A candidate with
Reaction writes disabled yields INVALID.

Before D6 observation, the launcher verifies the seeded keys and counts,
rebases expiry times and checks each Organization's expiry distribution in one
transaction. The arm's `*-reclaim-verification.json` records the counts, bounds,
histogram summary and the database clock sampled immediately after commit.
A mismatch rolls back. Missing evidence of a commit before the scheduled
start makes the arm INVALID and is an issue during calibration.
