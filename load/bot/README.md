# Native replay bot (#1106)

The `replay` command is a correctness-under-load workload modelled on slice 5
R2's 50-position WebSocket replay. Each case disconnects a reader, commits 50
Messages through a second client, then lets the reader's client-core resume
from its retained Channel cursor. The bot observes the resumed WebSocket
replay and withholds one position from client-core. It checks that the core
fills the gap through HTTP and that the resulting Message identities, positions
and bodies match the committed range exactly.

The results are report-only and form a separate series. The k6 series,
baselines and criteria remain as recorded.

## Prepare an approved run

Use the Ubuntu measurement host and follow the shared [launcher instructions](../harness-core/README.md#launching-runs-867)
and [run rules](../harness-core/README.md#run-rules-maintainer-decisions-2026-11-21-and-2026-11-22-769).
Each run requires the maintainer's separate go in chat. Use the launcher on
an idle host so it holds `HOST-BUSY` for the whole job. Build before the run
with `cargo build --release --locked -p fukulow-load-bot`.

Prepare a disposable server accessible via HTTP on the isolated measurement
network. Each case needs a dedicated Channel, two distinct Members with
access to it, and their bearer sessions. Use separate Accounts across
concurrent cases to avoid sharing Account socket and rate budgets. Keep
unrelated writers off the fixture Channels. Each case can add up to 50
Messages, even if it fails after writing starts. Keep fixture credentials
outside the checkout and out of launcher logs.

The fixture file is a JSON array. Add one entry per case.

```json
[
  {
    "organization": "00000000-0000-4000-8000-000000000001",
    "channel": "00000000-0000-4000-8000-000000000002",
    "reader": {"member": "00000000-0000-4000-8000-000000000003", "token": "READER_TOKEN"},
    "writer": {"member": "00000000-0000-4000-8000-000000000004", "token": "WRITER_TOKEN"}
  }
]
```

Set the launcher job's `command` to the prebuilt binary, the `replay`
subcommand, the HTTP origin, the fixture path and the maximum number of
concurrent cases. For example, use this argv with a matching fixture size.

```json
["target/release/fukulow-load-bot", "replay", "http://127.0.0.1:8080", "/run/fixtures/bot.json", "8"]
```

Each case has a 120 s deadline. `BOT_REPLAY_CASE` records the resumed range,
the withheld position and elapsed times from the reader's resume phase to
`subscribed` and to recovery, or a case error. `BOT_REPLAY` gives the completed
and failed case counts. Inspect those counts and the case records for the
result. The exit status reports command-level failures.
