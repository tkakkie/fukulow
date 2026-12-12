# #1367 C7 replay diagnostic

**DIAGNOSTIC / NOT EVIDENCE**

Run on the rehearsal Mac from the repository root. The waiter uses the sibling rehearsal records and the same hashed foreign-process guard from the Mac runs directory.

```sh
./load/startup-1367-diag/waiter.sh --check
mise exec node@26.13.1 -- node --test load/startup-1367-diag/*.test.ts
mise exec node@26.13.1 -- npx --prefix load --no-install tsc -p load
```

The check reads local Git objects and rehearsal records to validate the image and source pins, seed, F0 paths, C7 baselines, and matrix. It makes no Docker calls. The unit suite uses a small synthetic HTTP fixture for the paced read test.

Exact launch command for the approved diagnostic run, after other Mac work has ended.

```sh
nohup ./load/startup-1367-diag/waiter.sh > ../../../runs/1367-diag-waiter.out 2>&1 &
```

Budget about **12–20 minutes** after the host becomes quiet, including the three-minute quiet window, two DB seeds, 4,480 replay sets, DB readouts, and teardown. Transfer time scales with response bytes and the quiet-window wait can extend to 12 hours. The waiter refuses an existing `HOST-BUSY`. It checks AC power, load1 below 2.5, running containers, and foreign processes every 10 seconds for three elapsed quiet minutes. It claims `HOST-BUSY` with an atomic hard link. Docker pulls and builds are disabled. Each arm runs in a uniquely named diagnostic Compose project with its own database volume and dynamically assigned loopback ports. Both arms must pass setup before sampling. A failure stops the run. Teardown targets only these projects, and an unconfirmed teardown retains the host marker. The output directory is `../../../runs/chain-1367-diag-<UTC timestamp>-<suffix>`. It holds `run.log`, `timing.jsonl`, `database.jsonl`, `summary.json` and `summary.md`. A failed run can leave partial raw files and its summaries show the stopping phase.

## Pins and replay

| Component | Source or tag | Digest |
| --- | --- | --- |
| A | `fukulow-1173:A`, `d1b834cf3cc552077483ace8cfd5ec2d60dc5b77` | `sha256:0441d9a60c5d7cd26f0a42294bd70c5a3f63eb418fd4ed10aa0201b2a987befe` |
| A′ (`Aprime` in artifacts) | `fukulow-1367:Aprime`, `0c8ff3b7ea3af0ea9ed866cb732e14f5fca23160` | `sha256:1d7a498b635d56561ee85c62bd5b566a3618ebe778bcb6617c4cdfdc5ea71c80` |
| PostgreSQL | `postgres:18.7` | `sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328` |
| Caddy | `caddy:2.11.9` | `sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b` |

The Mac must already have the pinned images. The waiter checks the local A/A′ image IDs and source labels before Compose starts. Seed is `load/hot-plans/seed.sql` (SHA-256 `c1c876a0fb477987d34c6d57f7d42b950f542b45309c1122303b42cea8b96c70`). The runner uses real setup and login, the rehearsal's `m2@a.invalid` Member and the same F0 Organization and Channel. It copies the server-generated password hash as the rehearsal does. The replay sends the resulting Session cookie over both paths. Cookie, password and response payload stay out of artifacts.

A runs `/me` and one `/startup`. A′ runs `/me`, L (`/startup?timeline=false`) and T (`/initial-timeline`). The Channel route supplies the captured Channel hint only where the rehearsal did. The direct path uses persistent HTTP/1.1 to the server port. The Caddy path uses persistent HTTP/2 to the unmodified rev-5 capture proxy from `30acf3cb803a602b3001a9799aeb3bd1cab6ecff` with fault injection disabled, then HTTPS to Caddy and the server. `upstreamMs` is the capture proxy's complete upstream response time through Caddy. The request uses identity content encoding. Fast replay has isolated, serial (complete each body in request order), and parallel (dispatch in one turn) sets. The paced pass repeats isolated and parallel sets. Each set has 20 warm-ups and 50 samples, with all cases shuffled once per round using seed `2816065573`. Each phase runs once. Browser F0 capture is omitted because the scored path would need a separate Resource Timing capture.

## Reading the output

- **Timing by request** reports response-header time, time through the last byte consumed by the client, body bytes and the capture proxy's upstream time. **Timing by set** gives sums and interval unions from the individual starts. The union counts overlapping time once and excludes gaps. C7-shaped upstream sums count each request.
- **Contention** gives parallel minus isolated request TTFB and parallel minus serial aggregate timing for corresponding replay rounds. These are net scheduling and contention effects across the client, server, DB and proxy path. The direct path removes the proxy from that comparison.
- **Transfer** gives paced minus fast header, body, last-byte, proxy upstream and byte deltas. With the replay reader, 200,000 B/s applies separately to each response. The replay omits the rehearsal's 150 ms RTT and upstream limit and shares no browser bandwidth budget across requests. The last-byte metric includes pacing to the cumulative byte budget. Node, TCP, HTTP/2 and Caddy buffers can absorb an entire small response, so little or no upstream delta can coexist with a longer paced body time. Read this as transfer sensitivity on the replay path.
- **Database attribution** follows both timing passes. Statement collection and I/O timing are disabled during replay. The attribution pass enables them in the diagnostic PostgreSQL instances, resets `pg_stat_statements` for each isolated batch, and records 50 serial requests of one type. It reports normalized top-level statements for the app role, including calls, total and mean executor time, rows and shared block I/O time. Whole statements get one category. For example, the Channel-list Unread query includes Topic reads, and tenant setup inside a visibility CTE stays with that visibility statement. The explicit transaction counts come from SQL. Database-wide commit/rollback deltas include implicit transactions, observer transactions and background work, and can lag. A matched idle interval shows the observed floor. Unmatched SQL stays in the “other” bucket. [PostgreSQL 18 pg_stat_statements](https://www.postgresql.org/docs/18/pgstatstatements.html)
- **Residual** is uninstrumented isolated direct mean TTFB minus attributed DB mean executor time. It can include connection or pool waits, DB round-trip and planning time, SQL result transfer, handler work and JSON serialization. Separate passes, background activity, measurement noise and incomplete SQL attribution can also shift it.
- **Counterfactual estimate** has two bases, reported in separate rows. The **guarantee-preserving** saving is the measured SQL cost of T’s repeated Session lookup plus one read-only `BEGIN`/tenant/`ROLLBACK` envelope each for that lookup and the separate page transaction. It keeps the pre-barrier visibility check, the snapshot Session recheck, page visibility, the watermark barrier, snapshot consistency and read work. The **theoretical upper bound** also removes the Channel route's pre-barrier visibility statement. Today's authorization order needs that statement, so the bound is not achievable without a separate authorization design. Root keeps its pre-barrier candidate lookup in both bases. The report shows the isolated and parallel T TTFB, subtracts the savings from T's upstream contribution (capped at that contribution) before taking replay p50, and applies the same savings to the existing rehearsal medians for context. A missing expected statement count leaves the corresponding estimate blank. Each route/profile uses the original `max(A × 1.10, A + 3 ms)` formula with its named A baseline. Gap is estimate minus bound. The rehearsal column maps paced replay to the original throttled cell only for that estimate. Executor costs do not resolve how much the wall clock would change under concurrency, and the estimate assumes no change to transfer or contention. Auth, authorization, the watermark barrier and snapshot consistency are exercised by the original images. C1–C6 and the formal C7 definition are outside the diagnostic judgement.

## Option (b) timing diagnostic

**DIAGNOSTIC / NOT EVIDENCE.** One pinned candidate serves the Root and
Channel cases over the direct and Caddy paths. Fast replay uses the same
seed, 20 warm-ups and 50 samples. It runs one isolated `/startup`, isolated
L and T, and serial and parallel L+T. The matrix omits `/me` to focus on the
startup split. Serial and parallel are equivalent for one `/startup`.
The report-only off/on comparison pairs isolated `/startup`, L and T on both
paths and parallel L+T on the Caddy path by case and round. The off stack uses
the production Caddyfile. The L+T totals sum isolated request durations and
take the longer duration of the two parallel requests for each client metric.

```sh
./load/startup-1367-diag/waiter.sh --timing --check
```

Fill the candidate image ID in `plan.ts` and have the image available locally
with the pinned source revision label. For the approved Mac run, launch
from the repository root. Budget for the three-minute quiet window, two seeds
and 2,380 replay sets (20 timing cases and 14 report-only off cases per round).
Before sampling, one request through Caddy on the timing-on stack must join
with its proxy capture and access-log row. The off Caddy path checks that its
response has no timing headers.

```sh
nohup ./load/startup-1367-diag/waiter.sh --timing > ../../../runs/1367-timing-waiter.out 2>&1 &
```

Under `chain-1367-timing-*`, `timing.jsonl` joins the client, capture proxy,
`caddy/caddy-timing.jsonl` and app by server UUID. The split uses header
latency differences. Proxy→Caddy includes Caddy work outside the upstream
round trip. The remainder includes capture-proxy work around that round
trip. Differences stay signed. App time is the sum of pool wait, hold and app
other. Hold bounds DB time. The Caddy log also records full durations.
`summary.md` reports p50, p90, means and paired parallel deltas.

A missing or ambiguous scored join, incomplete scored replay, pin or
preflight failure, invalid Caddy log schema, or ownership or teardown
failure makes the run **INVALID**. Off/on overhead coverage is report-only.

## Option (d) browser-path diagnostic

**DIAGNOSTIC / NOT EVIDENCE.** Check the schedule without starting Docker or Chromium:

```sh
mise exec node@26.13.1 -- node load/startup-1367-diag/browser.ts --check
mise exec node@26.13.1 -- node --test load/startup-1367-diag/browser-*.test.ts web/scripts/first-paint-startup-diag-*.node-test.ts
```

For the separately approved Mac run, invoke the same entry point with
`--out <new-directory>` on the runs filesystem. Chromium must already be
installed for the pinned Playwright. The runner reuses the waiter's quiet
window and exclusive claim. Allow 54.3–74.2 minutes after the host becomes
quiet. The cap starts at stack setup. Pair launches stop by 115 minutes
with up to five more minutes for teardown and reporting.

`setup.jsonl` includes warmups, frozen inputs and replay preflight.
`attempts.jsonl`, `pairs.jsonl` and `host.jsonl` hold navigation and set
traces, pair disposition and CPU samples. `primary.{json,md}` is saved
before secondary sampling. `summary.{json,md}` includes partial coverage
and unstarted attempts when a run stops. Proxy, CDP and page timings use
local monotonic clocks. Raw records include browser clock calibration.
Read the bridge against its late anchors and its per-request phase
coverage. Caddy-to-app phases remain unmeasured.

## Four-arm startup matrix

Inspect the rev 6 plan from the repository root without starting Docker or Chromium.

```sh
node web/scripts/first-paint-startup-matrix.ts <config.json> --check
```

The config supplies `out`, a uint32 `seed`, the local `hostGuard` module, and
`images` with an image reference and full `sha` for each of `B`, `A`, `A′`, and
`A″`. The accepted `tFaultModes` arrays are `["first-only"]` and
`["first-only", "all-matching-T"]`. The check prints the selected count and
these clean-run estimates from the previous Mac rehearsal.

| T fault modes | Cells | Rehearsal, 1 round | Formal, 3 rounds |
| --- | ---: | --- | --- |
| `first-only` | 104 | 520 scored, ~3 h 36 min | 1,560 scored, ~10 h 48 min |
| Also `all-matching-T` (DIAGNOSTIC) | 120 | 600 scored, ~4 h 09 min | 1,800 scored, ~12 h 28 min |

Estimates exclude image preparation, host wait, replacements and make-ups.
A round uses 12 warm-ups and five scored navigations per cell, with a cache
prime before each scored attempt. F0 interleaves A/A′/A″. Other matched cells
interleave A′/A″. Each group completes a replacement before advancing to the
next arm, and reverses arm order on even rounds.

Each run requires its own maintainer approval. Use a single-job queue in
`load/launch.ts` with the matrix command as plain Node argv, for example
`["node", "web/scripts/first-paint-startup-matrix.ts", "config.json", "--rehearsal"]`.
On Ubuntu the supervisor creates a run-specific systemd scope in
`fukulow796.slice` with the #796 client CPUs. The kernel constrains every
process in the scope, including short-lived helpers. The browser worker
verifies thread affinity after Chromium launch, at page setup, after each
capture, and before closing Chromium. The scope and process leaders must match
the client CPUs exactly. Other threads may use a non-empty subset. The worker
appends successful checks and narrowed threads to each cell's
`chromium-affinity.jsonl` at these boundaries. During scored
windows the five-second monitor checks host conditions only. A failed affinity check marks the
matrix `INVALID`. macOS uses process group teardown.

The launcher supervisor records the process group and the run's exclusive
Docker label in the job's `*-teardown` directory. It stops the workload on
SIGINT, SIGTERM, SIGHUP, failure, or loss of the launcher. It removes only
containers, networks, and volumes with that run's label. It polls for
resources from in-flight Docker requests for 35 seconds, then makes a final
removal and verification pass.
The launcher releases `HOST-BUSY` after confirmed teardown. If the launcher
dies, its supervisor can release the claim after the same checks.

If the supervisor is also killed or teardown cannot be confirmed, the next
matrix start refuses the retained `HOST-BUSY` marker. Check the job log and
`*-teardown/status.json` for the reason and run UUID. Verify the recorded
process groups (and `fukulow668-fp1367-<run UUID>.scope` on Ubuntu) have
stopped. Check the same Docker daemon for
`io.fukulow.first-paint-startup-owner=<run UUID>` on all three resource types
before manually clearing the marker. Use a new chain directory after recovery.

For the approved #1367 Ubuntu diagnostic, use the reviewed single-job
rehearsal queue with a fresh output, the shared `HOST-BUSY` path, and pinned
images in the matrix config format above. The matrix verifies the resolved
image IDs and source revisions before capture. Start the checklist and
rehearsal together:

```sh
node web/scripts/first-paint-startup-preflight.ts --queue "$D/queue.json" --measurement-user tomoya
```

Each smoke uses its own scope and Compose stack. The checklist runs a normal
unscored capture, injects an affinity reader mismatch before navigation,
signals the launcher with SIGTERM, then kills a disposable supervisor with
SIGKILL. It verifies the claim is still held with live matrix or scope
processes, then probes refusal. Recovery verifies the scope, recorded process
groups and labelled Docker resources before clearing that claim.
The checklist writes receipts and logs under `<chainDir>/startup-preflight`.
A failure marks the attempt `INVALID` before sampling. The same command
checks teardown again after the scored batch. Add `--preflight-only` for a
separately approved smoke-only run with a fresh chain directory.

Use `--rehearsal` for the rehearsal and `--formal <rehearsal-dir>` for formal
capture with the rehearsal's image IDs and T fault modes. The standalone
check of saved rehearsal artifacts is
`node web/scripts/first-paint-startup-gate.ts --reh <rehearsal-dir>`.

The matrix writes `summary.json` and `summary.md`. The T treatments have
separate rows and are diagnostic. D2-T holds headers after the proxy finishes
reading upstream. T1-T sends zero requests upstream for the streams it hangs.
The proxy reports body bytes received and written on its two legs. For
readiness margins, `timelineGraceArmed` supplies the full gate time when A″
emits it. The transport and Wasm timestamps supply a lower bound on readiness
when all inputs are present. The original transport margins retain the
maximum of the Organization `/me` and L body-end times as their basis.
