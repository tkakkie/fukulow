// Mirror the fair-purge arm of phase-sim.ts. A separate PRNG chooses a delay
// of 1–3 seconds after a randomly selected boundary (one-third probability).
import { cells, type Cell } from './cells.ts';
import { cutoff, judge, type Boundary, type Poll, type Values } from './judge.ts';

function rng(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function simulate(cell: Cell, seed: number, inject: boolean) {
  const random = rng(seed);
  const delay = rng(seed ^ 0xed87c19f);
  const jitter = (base: number) => base * (0.6 + 0.9 * random());
  const rows = Array.from({ length: cell.active }, () => ({ expiry: [] as number[], head: 0, next: 0 }));
  for (let i = 0; i < cell.initialRows; i++)
    rows[0].expiry.push(-3_600_000 + i * 3_600_000 / cell.initialRows);
  const activeAt = new Map(rows.map((_, i) => [Math.floor((i + 0.5) * cell.organizations / cell.active), i]));
  const interval = 1000 / cell.rate;
  const arrivals = (ms: number) => {
    for (const row of rows) {
      while (row.next <= ms) {
        row.expiry.push(row.next);
        row.next += interval * (0.5 + random());
      }
    }
  };
  function expired(i: number, ms: number) {
    const { expiry, head } = rows[i];
    let lo = head, hi = expiry.length;
    while (lo < hi) {
      const middle = Math.floor((lo + hi) / 2);
      if (expiry[middle] <= ms) lo = middle + 1;
      else hi = middle;
    }
    return lo - head;
  }

  const boundaries: Boundary[] = [];
  const polls: Poll[] = [];
  const queue: number[] = [];
  const queued = new Set<number>();
  let after = -1;
  let start = 0;
  let nextPoll = 1;
  for (; start < cell.seconds * 1000; start += 1000) {
    let now = start;
    let first = -1;
    let wrapped = false;
    for (let probe = 0; probe < 32 && now < start + 100; probe++) {
      const org = (after + 1) % cell.organizations;
      if (org === first) break;
      if (first < 0) first = org;
      wrapped ||= after >= 0 && org <= after;
      after = org;
      now += jitter(0.4);
      arrivals(now);
      const i = activeAt.get(org);
      if (i !== undefined && !queued.has(i) && expired(i, now)) {
        queued.add(i);
        queue.push(i);
      }
    }
    while (cell.initialRows && nextPoll < cell.seconds && nextPoll * 1000 < now) {
      polls.push({ second: nextPoll, elapsedMs: 1000 * nextPoll, rows: Math.max(0, cell.initialRows - rows[0].head) });
      nextPoll++;
    }
    for (let batch = 0; batch < 10 && queue.length && now < start + 250; batch++) {
      const i = queue.shift()!;
      arrivals(now);
      const count = Math.min(1000, expired(i, now));
      const row = rows[i];
      row.head += count;
      if (count === 1000) queue.push(i);
      else queued.delete(i);
      now += jitter(2 + 0.012 * count);
    }

    if (!wrapped) continue;
    const atUs = Math.round((now + jitter(5)) * 1000);
    arrivals(atUs / 1000);
    // The first event is a boundary only. Without warnings, sweep 1 ends at the second event.
    const cutoffUs = cutoff(atUs, boundaries.length >= 2 ? boundaries.at(-1)?.atUs : undefined);
    const values = (limit: number): Values => {
      const organizations = Object.fromEntries(rows.map((row, i) => {
        const count = expired(i, limit / 1000);
        return [String(i), { rows: count, oldestUs: count ? atUs - Math.round(row.expiry[row.head] * 1000) : 0 }];
      }));
      return { organizations, total: Object.values(organizations).reduce((total, value) =>
        ({ rows: total.rows + value.rows, oldestUs: Math.max(total.oldestUs, value.oldestUs) }), { rows: 0, oldestUs: 0 }) };
    };
    boundaries.push({ atUs, warnings: [], sample: { raw: values(atUs), aligned: values(cutoffUs), elapsedMs: 0, cutoffUs } });
    if (inject && delay() < 1 / 3) start += (1 + Math.floor(3 * delay())) * 1000;
  }
  while (cell.initialRows && nextPoll < cell.seconds) {
    polls.push({ second: nextPoll, elapsedMs: 1000 * nextPoll, rows: Math.max(0, cell.initialRows - rows[0].head) });
    nextPoll++;
  }
  return judge(cell, boundaries, polls, true);
}

const seeds = 200;
for (const cell of cells) {
  const tally = { PASS: 0, FAIL: 0, INVALID: 0 };
  let late = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const result = simulate(cell, seed, true);
    tally[result.verdict]++;
    late += result.lateSweeps;
  }
  const falseFails = cell.id === 'N0' ? 'n/a (FAIL expected)' : `${tally.FAIL}/${seeds}`;
  console.log(`${cell.id} PASS ${tally.PASS}/${seeds}, FAIL ${tally.FAIL}/${seeds}, INVALID ${tally.INVALID}/${seeds}, false FAIL ${falseFails}, late sweeps ${late}`);
}
