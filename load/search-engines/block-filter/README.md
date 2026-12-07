# #621 Block filters

Every artifact from this prototype is **DIAGNOSTIC / NOT EVIDENCE**. The thresholds can end this line of investigation. A complete result within the thresholds leaves adoption open.

## Stages

Run from the worktree root with the pinned Node 26.13.1. Choose fresh output directories outside the worktree.

```sh
p=load/search-engines/block-filter
node "$p/run.ts" --check
node "$p/run.ts" --smoke --out "$smoke_out"
node --test "$p"/*.test.ts
npm --prefix load run check
load/node_modules/.bin/tsc -p "$p/tsconfig.json"
node load/launch.ts --queue "$queue"
```

For each approved Ubuntu stage, use `load/launch.ts` with its own quoted go and a job command of `taskset -c 0,7,8,15 node load/search-engines/block-filter/run.ts --rehearsal --fixture W1_DIR --out NEW_DIR` or the same command with `--run`. Both require the launcher's HOST-BUSY claim and #796 placement. Use `io.fukulow.diagnostic=621` as the queue workload label. Install the existing d3r-diag cache-drop helper as described in its README. Use a successful rehearsal from the same source and pinned fixture before the recorded run. Keep the untouched W1 `fixture.dump` and `case.json` together.

Smoke restores a dump of 551 synthetic W1-shaped Messages through the Ubuntu fixture code on local Docker and grows them to 5,510. Both paths restart PostgreSQL for cold batches and verify that I/O timing stays enabled. Ubuntu cold batches also drop the host page cache. Ubuntu stages check the performance governor and check for AI workers. Rehearsal restores W1, grows it to 10x, times one five-client batch per cache on the common 224-Channel cell, and exercises WAL and bounded exactness. The recorded run measures four five-client batches per cell after one five-client primer on each warm cell. PostgreSQL restart and cache drop happen before each cold batch, so the five requests start cold together and can warm pages for one another.

Allow at least 64 GiB free on Docker storage and 2 GiB on the output filesystem for either Ubuntu stage. W1 restore, indexing, the 10x copy, Bloom building and the text oracle dominate this unmeasured estimate. Reserve 3–8 hours for rehearsal and 4–12 hours for the run. The term table is truncated after the W1 reference.

## Measurement

- `config.ts` pins the Bloom configuration. Each filter uses distinct normalized adjacent scalar pairs. The 7,500 B cap fits on an 8 KiB page with the rest of its row. A capped block keeps every term and may admit more false positives. The sealer closes blocks by text bytes. `history.jsonl` records sizes, inline storage, capped counts, bit fill, and estimated false positives for an absent single bigram. The estimate averages each block’s fill raised to the seventh power, assuming independent hash positions. A whole query’s observed candidate rate also depends on real term occurrences and co-occurrences. Smoke round-trips a capped row and checks every inserted bigram.
- The prototype trusts the supplied Channel scope. Authorization is exercised separately with the production visibility query. The Message scan rechecks all tokens, including a one-character token in an otherwise accepted request. The sealer assumes stable sequence numbers and timestamps, with one worker. The dirty case updates the Message and its dirty block in one transaction. Dirty blocks read directly.
- After 1x sampling, the 10x rebuild orders each Channel by timestamp and assigns lower sequence numbers to nine older copies. It rebuilds coverage from scratch and seals the end of the older copies before sealing W1. The harness checks that timestamps never decrease by sequence number and that only the newest W1 Messages remain unsealed. The copies keep W1's term co-occurrences and vary the filters with deterministic private-use tags. The appended space and two private-use scalars add 7 UTF-8 bytes and up to 3 distinct normalized bigram terms per copied Message. This slightly biases 10x against the design by consuming text and filter capacity.
- The oracle uses plain text containment with the same scope, cursor and normalization. The fixed workload checks first pages and a cursor after the 1,000th common hit at W1 and the 10,000th at 10x. It validates the query classes from text counts. A small additional corpus exercises exhaustion, timestamp ties and regressions, short tokens, the tail, a dirty block, deletion and access denials.
- The per-Channel page reads the tail first and seeks the next dirty or Bloom-positive block in `blocks_newest`. Each lookup uses the current Kth timestamp as an inclusive index bound and returns only block metadata. The per-Channel function discourages sorts so PostgreSQL also uses ordered early exit on the small smoke tables. `block-plans.jsonl` verifies the generic lookup under `fukulow_app` at each history.
- The latency window starts at prepared execution and ends when psql returns `EXPLAIN ANALYZE`, including psql transport and Explain overhead. `timing.jsonl` retains plans, buffer counts and PostgreSQL read times. A separate execution records exact work counts and elapsed filter lookup and Message re-read times in `oracle.jsonl`. `cancelled-plans.jsonl` records guarded reruns after cancellations, with the cache state of the rerun potentially warmer. The cold batch includes catalog access from preparing the query. Both psql and PostgreSQL use the container's server cpuset.
- SQL and PL/pgSQL give an upper bound on the design’s CPU cost. For a latency ABANDON, report filter lookup time and checked/positive/dirty blocks, Message re-read time and rechecked rows, and buffers read and I/O read time. Phase times include work in the respective queries and can overlap with I/O time.
- WAL measures cluster LSN differences on disposable PostgreSQL with autovacuum off in the Ubuntu stages. Report bulk Message and index inserts separately. Charge a normal per-Channel seal transaction, delayed work forced above two text blocks, and a final per-Channel drain. Relation bytes include the seal table, coverage and indexes. Body lengths follow #515. The 17-byte body draws two Japanese words and a connective from fixed vocabularies, with two ASCII bytes. The 16,000-byte body draws 4,000 four-byte CJK scalars from the #515 range. Both draws are deterministic by Channel and Message sequence. Per-Send values divide every charged byte by every inserted Message, including the low-traffic Channels that need a partial drain. This models background bookkeeping with a single sealer and omits scheduling contention and the rest of the application Send transaction.

The judge abandons on any oracle mismatch, cancelled prototype execution or prototype latency above 2 s at either history in either cache, including warm primers. It checks nearest-rank p95 against 500 ms separately for each W1 class, scope and cache, excluding primers. The 600 B Search WAL limit applies separately to each short-body layout. Production-query timings are reference only. The launcher session and the harness summary belong together. An interrupted or invalid session cannot support continuing the investigation.
