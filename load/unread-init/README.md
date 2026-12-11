**DIAGNOSTIC / NOT EVIDENCE.** On Ubuntu with pinned Node, run
`node load/unread-init/c-run.ts --cost POINT --revision SHA --out DIR` from clean HEAD.
`cost.json` reports both arms. Override the 4 h per-arm cap with `--cap-seconds`.

The bounded Ubuntu plan rehearsal, timed rehearsal, and formal collection use
the #796 launcher with `workloadLabel: io.fukulow.load=1330-c`. The runner
checks the current job's session against the launcher's `runs/HOST-BUSY` marker.
Keep `manifest.json` with the run artifacts. It pins the limits and records the
last phase and cleanup result if collection stops early.

Extend a formal run with
`node load/unread-init/c-run.ts --extend PARENT --points ID[,ID...] --out DIR`.
The current HEAD and any supplied `--revision` must match the product commit
in the parent run's `pins.json`.
