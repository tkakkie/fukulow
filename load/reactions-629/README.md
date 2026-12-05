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
