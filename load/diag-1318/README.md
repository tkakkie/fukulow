# #1318 Stage W

`node load/diag-1318/run.ts --check [--stage-s REPORT]` is offline. The report
must match the pinned Stage S SHA-256. Base order is D2, D1a, D0, D0, D1a, D2
at 50/s and D0, D1a, D2, D2, D1a, D0 at 250/s. D1b needs a cost-only D1a failure, then two
windows at each rate. All output is diagnostic.

Setup modes take `--out NEW_DIR --fixture EXPORT_DIR --fixture-sha256 SHA
--app-image sha256:ID`. The app revision must match the export.
`--preflight` checks setup on Ubuntu. Its short-window variant also takes the
approved `--preflight-rate` and `--preflight-seconds`. `--rehearsal` allows the
small export and attempts one Send on a qualified fixture. Both modes are
**NOT EVIDENCE**.

An approved timed launch needs the launcher claim and `--wal-budget-gb`.
`--run` also needs `--stage-s REPORT`. Use `--rate 50` and `--rate 250` to
split the approved sessions. Continue with `--resume WINDOWS_JSON
--resume-sha256 SHA`. Only completed, cleaned sessions publish that file.
Fixture preparation, measurement, adoption and migration approvals are separate.

The current logical W1 export is blocked at fixture qualification. It has no
SQLx ledger or Send Channel history, and restoring it loses the analyzed heap
geometry and visibility map. A qualified W1 input needs an approved preparation
path. SQL replay would answer only the WAL, I/O and CPU questions.

The Stage S database was 34.47 GB. Allow about 136 GB plus retained WAL before
restore, including a 50 GB reserve. A clone copy at 100–500 MB/s takes about
1–6 minutes before checkpoints, setup and cleanup. Per-relation WAL scans and
closing VACUUM are extra. The base exposure is 8 h and conditional D1b adds
2 h 40 min of exposure.

`node --test load/diag-1318/*.test.ts` and `load/node_modules/.bin/tsc -p load/diag-1318`
run the new checks. The shared CI scripts are unchanged.
