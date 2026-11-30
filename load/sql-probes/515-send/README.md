# #515 DIAGNOSTIC send probes

Every run is DIAGNOSTIC and carries no #515 criterion evidence. The harness uses A `110a5242`, B `b975ffa0` and the U2 send settings and inputs from `0b66d632`. By default each body runs B then A on fresh disposable stacks. The probe uses the full U2 Part B fixture (4,000 Members, 200 Channels, 5,000 prefilled Messages per Channel). Only one Channel receives sends. The U2 second-Organization fixture is present and there is no reader traffic. The runner checks the logical fixture checksum and applied settings before sampling each arm.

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

The default six sample windows take 12 seconds in rehearsal and 120 seconds in probe mode, with an additional 2 or 10 seconds of P2 warmup. Reserve roughly 3–8 minutes for rehearsal and 6–20 minutes for the probe including fixture setup and teardown. Image builds and launcher cooldown are separate.

## DIAGNOSTIC #1266 P1 rerun

`--p1-rerun` selects B, A, then A1266 for each P1 body using the same fixture, placement, verification and one in-flight request. A1266 uses A's `110a5242` source and stack files. Its image patch adds the server product change from `3b810109` (#1266) and the timing spans. A1266 records `d3r_extract` before advisory-lock acquisition and times only the unnest insert in `d3r_index`. Patch checks and image builds above cover all three arms.

Use these job commands with the same launcher procedure, rehearsal first.

```sh
node load/sql-probes/515-send/run.ts --rehearsal --p1-rerun --out "$rehearsal_out" --chain-dir "$rehearsal_chain"
node load/sql-probes/515-send/run.ts --probe --p1-rerun --out "$probe_out" --chain-dir "$probe_chain"
```

The six windows use the usual two-second rehearsal or 20-second probe duration, with no P2 warmup. After verifying that A and A1266 have identical term counts on every commit for each body, `comparison.json` reports the per-arm metrics and A1266/A and A1266/B ratios. It uses `appPhasesMs.lock_to_commit` for writer-slot hold and divides verified commits by the configured window length for sends/s. Unavailable phases appear as null in the comparison. WAL per commit uses cluster LSN advancement.

## Artifacts

- `metadata.json`, `placement.json`, host records and `status.json` bind the run to its images, #796 placement and launcher session. Check completion before comparing the six summaries.
- Each body/arm directory holds the fixture identity, k6 attempts, app phase timestamps in nanoseconds, and the committed Message IDs, sequences and d3r term rows matched by client Message ID. The summaries show nearest-rank p50, p95 and p99 for app phases and terms per verified commit. App preflight starts after request extraction. Lock-to-COMMIT runs from the advisory-lock acknowledgment through COMMIT acknowledgment.
- `before.json` and `after.json` hold app-role statement counters and cluster WAL boundaries. `summary.json` divides run-level WAL LSN advancement by verified commits and reports maintenance counters. It separately reports executor time and statement WAL for each query. Nested statements can overlap top-level time and WAL. The aggregate COMMIT row also covers transactions from read-only preflight. Prepared-statement counts are session-local, so the recorded companion-session count cannot describe the app pool.
- `after.json` includes raw sampled Message INSERT plans. Trigger summaries use PostgreSQL's 10% `auto_explain` sample and show sample counts. A's digest is included in `messages_created` timing. The digest encoder can be inlined, so there is no standalone digest metric. B has neither trigger. [PostgreSQL auto_explain settings](https://www.postgresql.org/docs/18/auto-explain.html)
