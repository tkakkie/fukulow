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
`runs/HOST-BUSY`. Use the existing #1320 container and grants, including
`pg_visibility`. Cold blocks use a local Docker restart followed by noninteractive
`sudo` for `sync` and the Linux cache drop. Each output directory must be new and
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
keyed by 1, 20 and 224 from the PR 1319 exactness scopes. Copy the December 2
V0 counters into `previous.T1` and `previous.L1` with fields `driving`, `probes`
and `visits`. Put the 66 historical A4 cases in `a4` with fields `id`, `raw`
and `scope`. The historical input files live with the original Ubuntu run.

The census writes partial `queries.json` and exits with the missing class IDs
if any class is empty. Those IDs stay excluded from the schedule. Review the
frozen census before the timed go. Plans, raw EXPLAIN, timings, counters and
validity checks are saved in `plan.json`, `order.json`, `events.ndjson` and
`validity.json`. `status.json` records failure or completion. Read
`report.json` for the two verdicts and the disposition of Phase V.

Sample pairs are adjacent tokens in UTF-8 lexicographic order. M windows use
the shortest exact-level windows per body in sample order. N-L29 uses occurrences
of the fixed L29 anchor to obtain its two following tokens. V2's A1 and A2 use
the unchanged count path, and its D5 reduction on T1 is zero by construction.
The named cases give six A and two cold standalone restarts per cycle. D2 reports
Index Only Scan time, loop and tuple counters, and the heap/index block split.
PostgreSQL exposes no separate time for counting tuples, descending the index,
or reading term-heap pages within the same node.
