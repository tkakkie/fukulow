**DIAGNOSTIC / NOT EVIDENCE.** On Ubuntu with pinned Node, run
`node load/unread-init/c-run.ts --cost POINT --revision SHA --out DIR` from clean HEAD.
`cost.json` reports both arms. Override the 4 h per-arm cap with `--cap-seconds`.

The bounded Ubuntu plan rehearsal, timed rehearsal, and formal collection use
the #796 launcher with `workloadLabel: io.fukulow.load=1330-c`. The runner
checks the current job's session against the launcher's `runs/HOST-BUSY` marker.
Keep `manifest.json` with the run artifacts. It pins the limits and records the
last phase and cleanup result if collection stops early.

**REHEARSAL / NOT EVIDENCE.** After the separate Ubuntu go, run one launcher
job with `node load/unread-init/c-run.ts --rehearsal --revision SHA --out DIR`.
Use the launcher preflight for the reviewed host, pinned tools and image, and
size its free-space requirement for Docker and all retained rehearsal artifacts.

1. Capture the 28 full-size plan pairs in registered order. `plan.json` retains
   the plan review. `initializer-margin.json` records the access statement
   round trip and conservative remaining margin under 3,000 s in both arms
   at points 25–27 with `track_functions=pl`.
2. After plan readiness clears, run the registered A/A at public 10 × 100,
   reactivate 10,000 × 1 and point 25. Each uses five Eager/Eager pairs and 21
   measured reads per cell. Point 25 reuses one template built within 53 min.
   `aa.json` pins the raw `aa-*-r*-*.json.gz` captures.
3. After A/A clears, run two Eager/C pairs at each of the six small operation
   cells and five small routing cells. Then run one pair at each of points 21
   and 25–28, with full-size lifecycle at 21 and 25. Each timed read cell has
   three measured executions. Aggregate into `results.json` and `report.md`.

The plan pass and A/A run first because they can block the timed workload.
The small pairs exercise the operation and routing paths before the full-size
pairs. The phase caps total 89 h 23 min including path setup and the cleanup
reserve, before other session overhead. The external 48 h
deadline includes setup and cuts off collection at 47 h 50 min for cleanup.
The combined workload has no measured duration yet. Cap hits are INVALID,
with partial artifacts and verified cleanup recorded in `manifest.json`.
Structural failures stop at the failing capture. Unresolved temporary I/O in
the plan pass blocks timed collection pending review.

Use `--full --rehearsal-evidence DIR` to admit a formal collection with a
passing rehearsal from the same revision and harness. The standalone `--tiny`
mode runs the small diagnostic fixtures without admission evidence.

Extend a formal run with
`node load/unread-init/c-run.ts --extend PARENT --points ID[,ID...] --out DIR`.
The current HEAD and any supplied `--revision` must match the product commit
in the parent run's `pins.json`.
