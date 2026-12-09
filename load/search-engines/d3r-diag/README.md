# d3r diagnostic harness

**DIAGNOSTIC.** Runs the fixed #1394 selection-cost and #1395 cold-margin plans
against the #1303 W1 fixture used by #1320. The reports do not approve Search
enablement or a production SQL change.

Use Node 26.13.1. Check the SQL source pins and print the full schedule without
connecting to PostgreSQL.

```sh
node load/search-engines/d3r-diag/run.ts --check-plan
node load/search-engines/d3r-diag/run.ts --dry-run
npm --prefix load run check
node --test load/search-engines/d3r-diag/*.test.ts
```

Run each database stage on the approved Ubuntu host with the launcher holding
`runs/HOST-BUSY`. Use the #1320 fixture with its two Organizations and measure
Org 1 (`00000000-0000-4000-8000-000000000001`). Use the #1320 grants and install
`pg_visibility`. Cold blocks use a local Docker restart followed by
`sudo -n /usr/local/sbin/fukulow-drop-caches`, which runs `sync` and the Linux cache
drop. The maintainer installs it once from `drop-caches.sh` and allows exactly that
path via `visudo -f /etc/sudoers.d/fukulow-dropcaches` (sudo-rs matches arguments word
by word, so a shell-command entry never matches). A bare path in sudoers permits any
arguments; the script itself refuses them, and the harness passes none:

```sh
sudo install -o root -g root -m 0755 load/search-engines/d3r-diag/drop-caches.sh /usr/local/sbin/fukulow-drop-caches
```

```sudoers
MEASUREMENT_USER ALL=(root) NOPASSWD: /usr/local/sbin/fukulow-drop-caches
```

Check it on the idle host with `sudo -n /usr/local/sbin/fukulow-drop-caches`, not
`sudo -l`, which also succeeds through a general password rule. Each output directory must be new and
outside the checkout. The run takes an approved census and a successful preflight
from the same checkout and inputs.

```sh
node load/search-engines/d3r-diag/run.ts --census --fixture "$fixture" --out "$census"
node load/search-engines/d3r-diag/run.ts --preflight --fixture "$fixture" --out "$prep" \
  --queries "$census/queries.json"
node load/search-engines/d3r-diag/run.ts --run --fixture "$fixture" --out "$run" \
  --queries "$census/queries.json" --preflight-report "$prep/status.json"
```

The fixture JSON supplies `container`, `database`, `owner`, `organization` (UUID),
and `image` (the #1320 image reference with its digest). Copy `channels` arrays
keyed by 1 (`send1`), 20 (`send20`) and 224 (`all`) from the PR 1319 exactness
scopes. Include the #1303 A4 arrays `base0` (`n = 0`), `priv2` (`n IN (5, 15)`)
and `mixed30` (`in_scope AND (n % 8 = 0)`), ordered by `md5(id::text)`.
Copy the December 2 V0 counters into `previous.T1` and the December 4 #1320
V0 counters into `previous.L1` with fields `driving`, `probes` and `visits`.
Put the 66 historical A4 cases in `a4` with fields `id`, `raw` and `scope`.
The historical input files live with the original Ubuntu run.

The census writes partial `queries.json` and exits with the empty class IDs
if any class is empty. Review the frozen census before the timed go. Classes
listed in its `empty` field stay off the schedule and appear as
**excluded by census** in D1. D1 applies its existing missing-data rule to
each remaining class. The matching risk boundaries use observed distinct gram
counts, including the count of any L254 substitute.

T5 (#1394) and R-L16 / R-L120 (#1395) are **not representable on the W1
fixture; not verified safe**. Each issue report lists its retired classes
under `fixtureLimitations`.

A V4 statement error attributable to its SQL shape excludes only V4. The
shared transaction setup, rollback, connection, fixture, settings, harness
and host checks can still invalidate the stage. `v4Disposition` records
`NOT RUN` with the reason and, for a SQL failure, the location and SQLSTATE.
A V4 exclusion in census or preflight carries forward to the timed run. If
V4 fails during the run, earlier V4 samples remain in the raw events and
the validity and recommendation calculations omit V4.

Plans, raw EXPLAIN, timings, counters and checks are saved in `plan.json`,
`order.json`, `events.ndjson` and `validity.json`. The run writes
`status`, `exitCode` and `issueValidity` to both `status.json` and
`report.json`. The report includes the issue verdicts and the disposition of
Phase V. A shared validity failure makes both issue verdicts `INVALID`.
An issue-specific check makes that issue `INVALID` and leaves the other
issue's verdict determined by its own checks.

| #1394 validity | #1395 validity | Session status | Exit code |
| --- | --- | --- | --- |
| VALID | VALID | completed | 0 |
| INVALID | VALID | INVALID | 1 |
| VALID | INVALID | INVALID | 1 |
| INVALID | INVALID | INVALID | 1 |

A valid issue may still report `NOT EVALUATED` when its evidence cannot
support a verdict.

Sample pairs are adjacent tokens in UTF-8 lexicographic order. M windows use
the shortest exact-level windows per body in sample order. N-L29 uses the same
generic window search as N-L8 and N-L120. M-L29 remains the L1 anchor. T4a
requires multiple ranked grams, a first-ranked count above the minimum and
`t42` winning at cap 16,384. V2's A1 and A2 use
the unchanged count path, and its D5 reduction on T1 is zero by construction.
The named cases give six A and two cold standalone restarts per cycle. D2 reports
Index Only Scan time, loop and tuple counters, and the heap/index block split.
PostgreSQL exposes no separate time for counting tuples, descending the index,
or reading term-heap pages within the same node.

## Stage S (#1318)

Stage S is **DIAGNOSTIC**. In the same approved session, run it after the
completed #1394/#1395 run, using that run's checkout, fixture JSON, and output
directory. The W1 samples come from the baseline artifacts. Stage S takes
its own Phase V FILE_COPY clone and stops with **NOT RUN** below 1.5× the
database size plus 50 GB free. The clone inherits disabled term autovacuum.
A manual VACUUM establishes T = 0, then the fixture churn SQL appends up to
3,000, 18,000 and 116,000 cumulative Sends on that clone. The harness drops
the clone on exit from the measurement.

N-L29 can enter Stage S through the usual AT RISK or OUT rows. The retired
classes have no risk rows or Stage S classifications.

```sh
node load/search-engines/d3r-diag/run.ts --stage-s --dry-run
node load/search-engines/d3r-diag/run.ts --stage-s --fixture "$fixture" \
  --baseline-run "$run" --out "$stage_s"
```

The report gives timings, counters, heap fetches, block deltas, the
piecewise-linear g(T), and R1 across all measured tails. Pass the Step 0
decision tails with optional `--decision-tails "$T_D0,$T_candidate"` (two
positive integer Send counts) to include cold and warm g(T) for each cell.
Values outside the measured range are **NOT DECIDABLE**. Omit the flag to
record `decision tails not given`. The original
fixture's 18k data is a separate reference from the clone's 18k level.
`events.ndjson` retains the raw blocks and `validity.json` records the checks.

## Joint #1394/#1395 design

Use the archived r6 `fixture.json` and `run/queries.json` byte for byte. Rebuild
churned W1 with the r6 driver through its database setup, including the same
image, settings, grants, FORCE RLS and `pg_visibility`. Use the reviewed
checkout and Node 26.13.1. The printed plan freezes the SQL, criteria, census
and seed-1394 schedule. Budget 4–6 hours including rebuild and checks.

In a disposable PostgreSQL 18 container, run the targeted SQL and verdict
tests. The container needs a `postgres` superuser and creates a temporary ICU
database. Remove the container after the tests. Run preflight and timing
under the Ubuntu launcher with r6 placement, HOST-BUSY, the performance
governor and the cache-drop helper above. Use a new absolute directory for
each stage and supply the maintainer's go for this run.

```sh
joint=load/search-engines/d3r-diag/joint.ts
node "$joint" --check-plan
SEARCH_ORACLE_POSTGRES="$test_container" node "$joint" --verify-sql --out "$tests"
node "$joint" --preflight --fixture "$fixture" --queries "$queries" \
  --test-report "$tests/status.json" --out "$prep"
node "$joint" --run --fixture "$fixture" --queries "$queries" \
  --preflight-report "$prep/status.json" --go "$approval" --out "$run"
```

The timed run records 642 independently cold P/T blocks. Keep the raw events,
observations, plan and exactness artifacts. An existing results location is
always refused, including after failure. V1 remains selected until an arm
passes every applicable gate. The #689 tests ship with the product PR. To replay a
completed joint run with those formal results, use a reviewed JSON mapping
whose `short` and `long` keys map candidate names to `{sqlHash, report}`. Use
the arm's hash from the frozen plan and a path to that arm's formal verdict
JSON, relative to the mapping file or absolute. The report records each
verdict artifact's checksum. Replay only reads artifacts, and only from the
commit that made the run: another harness is refused.

```sh
node "$joint" --report --baseline-run "$run" --leak "$mapping" --out "$replay"
```
