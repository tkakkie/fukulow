# #413 desktop-notification load harness

The formal plan uses PR #1555 at `5ffc2b20fe737fac66afffe12be7c393e1d57a49` in both arms. The kit builds the production release from that Git archive using its Dockerfile and pins the image ID. It separately builds Chromium observer assets from the same archive. Those assets add read-only probes for the actual client queue, floor, and dispatch batches. Browser API traffic uses the production Compose Caddy profile. The native writer uses the pinned load bot and client-core over the app's private loopback port.

The fixed seed is `notify-413-v1`. Each block starts with fresh, empty Channels, the same Member IDs, the same writer assignments and Message bodies, and fresh Sessions. Each page opens the first public Channel. Every page and writer is a member of the second public Channel, which receives the bursts and stays unopened. Steady gives each page 19 shared public Channels and a DM. Burst and fan-out give each page 20 shared public Channels. Each burst or fan-out Mention targets every page's Member. Steady alternates targeted DMs and Mentions and includes ordinary self-sends. The formal cells use OFF/ON four times for steady and twice for burst and fan-out. The two issue comments define the workloads and verdict thresholds. [Plan](https://github.com/tkakkie/fukulow/issues/413#issuecomment-7557125634) · [Amendment](https://github.com/tkakkie/fukulow/issues/413#issuecomment-7569379389)

## Commands

Prepare on x86-64 Ubuntu with the clean harness checkout, the pinned app Git object, pinned Node and Rust, and local Docker. Build the writer natively for the measurement host. The plan budgets about one worker day for harness implementation.

```bash
npm --prefix load ci
npm --prefix web ci
npm --prefix load run check
node --test load/notify-413/*.test.ts

KIT=/absolute/path/to/new-kit
node load/notify-413/kit.ts "$KIT"
PLAYWRIGHT_BROWSERS_PATH="$KIT/browsers" npm --prefix web exec -- playwright install chromium
```

On #796, replace `MODE` for each separately approved attempt. Smoke uses two pages and short windows. Rehearsal keeps all 50 pages and the six bursts, with two-minute steady blocks and one-minute fan-out blocks. Both are labelled **REHEARSAL / NOT EVIDENCE**. The plan estimates about 1.5 hours for rehearsal and about 2 hours for formal. Formal reserves 124 minutes of traffic windows before fixture setup, cooldown, and cleanup.

```bash
MODE=rehearsal
OUT=/absolute/path/to/new-output
GO=/absolute/path/to/maintainer-go.json
HOST_BUSY=/absolute/path/to/runs/HOST-BUSY
node load/notify-413/queue.ts "$MODE" "$KIT" "$OUT" "$GO" "$HOST_BUSY"
node load/launch.ts --queue "$KIT/queue-$MODE.json"
node load/notify-413/report.ts "$MODE" "$OUT" "$KIT/chain-$MODE"
```

The go file has `issue` (413), `mode`, `app` (the full pinned revision), `date` (YYYY-MM-DD), and the maintainer's `quote` for that mode. The launcher claims HOST-BUSY, checks disk and cooldown, and runs each attempt once. The runner verifies #796 placement before scoring. Use the final report after launcher teardown, including when the launcher exits with an error.

`raw.jsonl` contains per-page reads, response metadata, queue maxima, Notification calls, the independent Create oracle, and Caddy access samples. Caddy rows join to browser evidence by request ID, which supplies the gated Notification count. Burst validity requires activity notices and accepted notification /events pages with burst Creates for each ON page and burst. A subscription or Create frame on the burst Channel invalidates the run. A normal sync /events read has a null Notification floor. Each accepted notification page records its floor. Archived clients may also record a capped-tail skip. The verdict requires zero eligible omissions in each cell alongside criteria 1–7. App CPU uses the measured cgroup interval through a fixed 12-second drain. PostgreSQL execution totals identify the /me identity queries and the authorized page query used by /events and WebSocket replay. Supporting SQL is grouped separately because pooled statement counters have no route identity. The raw statement deltas retain every query ID.
