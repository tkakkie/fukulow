// #883 sampling-phase check: a model of server/src/messages/receipts/purge.rs
// (32 discoveries in 100 ms, ten 1,000-row batches in 250 ms, 1 s ticks, queue
// pop when a batch deletes < 1,000) with jittered statement times. It applies the
// D6 comparison (each later sweep <= previous, per Organization and total, rows and
// oldest age) to two sample definitions:
//   raw:     expired-but-present rows at the sweep event
//   aligned: rows that had expired by the previous sweep event and are still present
const MARGIN = Number(process.env.MARGIN ?? 2000)
type Cell = { name: string; n: number; k: number; rate: number; backlog: number; seconds: number; purge: 'fair' | 'old' | 'slow' }

function rng(seed: number) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

function run(cell: Cell, seed: number) {
  const r = rng(seed)
  const jitter = (base: number) => base * (0.6 + 0.9 * r())
  // Per active Organization: sorted expiry times (ms) of present rows.
  const rows: number[][] = Array.from({ length: cell.k }, () => [])
  const next: number[] = Array.from({ length: cell.k }, () => 0)
  if (cell.backlog > 0) for (let i = 0; i < cell.backlog; i++) rows[0].push(-3_600_000 + (i * 3_600_000) / cell.backlog)
  // Active Organizations spread over the id space.
  const activeAt = new Map<number, number>()
  for (let i = 0; i < cell.k; i++) activeAt.set(Math.floor((i * cell.n) / cell.k + cell.n / (2 * cell.k)), i)
  const interval = 1000 / cell.rate
  const arrive = (t: number) => {
    for (let i = 0; i < cell.k; i++) while (next[i] <= t) { rows[i].push(next[i]); next[i] += interval * (0.5 + r()) }
  }
  const expired = (i: number, t: number) => { let c = 0; for (const e of rows[i]) { if (e <= t) c++; else break } return c }
  let after = -1
  const queue: number[] = []
  const queued = new Set<number>()
  const samples: { t: number; raw: number[]; rawAge: number[]; al: number[]; alAge: number[] }[] = []
  let prevT = -Infinity
  let oldNext = 0
  let drainTick = cell.backlog > 0 ? -1 : 0
  for (let tick = 0; tick < cell.seconds; tick++) {
    const start = tick * 1000
    let t = start
    let wrapped = false
    if (cell.purge !== 'old') {
      const limit = cell.purge === 'slow' ? 1 : 10, size = cell.purge === 'slow' ? 100 : 1000
      let first = -1
      for (let d = 0; d < 32 && t < start + 100; d++) {
        const org = (after + 1) % cell.n
        if (org === first) break
        if (first < 0) first = org
        wrapped ||= after >= 0 && org <= after
        after = org
        t += jitter(0.4)
        arrive(t)
        const i = activeAt.get(org)
        if (i !== undefined && !queued.has(org) && expired(i, t) > 0) { queued.add(org); queue.push(org) }
      }
      for (let b = 0; b < limit && queue.length > 0 && t < start + 250; b++) {
        const org = queue.shift()!
        queue.push(org)
        arrive(t)
        const i = activeAt.get(org)!
        const del = Math.min(size, expired(i, t))
        if (process.env.ORG && i === Number(process.env.ORG) && tick < 140) console.log('visit', tick, Math.round(t), del)
        rows[i].splice(0, del)
        t += jitter(2 + 0.012 * del)
        if (del < size) { queue.pop(); queued.delete(org) }
      }
    } else {
      // Pre-#1076: one Organization per tick, LIMIT 1000.
      const org = oldNext; oldNext = (oldNext + 1) % cell.n
      wrapped = org === 0 && tick > 0
      arrive(t)
      const i = activeAt.get(org)
      if (i !== undefined) { const del = Math.min(1000, expired(i, t)); rows[i].splice(0, del); t += jitter(2 + 0.012 * del) }
    }
    if (drainTick < 0 && (rows[0].length === 0 || rows[0][0] >= 0)) drainTick = tick + 1
    if (wrapped) {
      const ts = t + jitter(5)
      arrive(ts)
      const raw = rows.map((_, i) => expired(i, ts))
      const rawAge = rows.map((x, i) => (expired(i, ts) > 0 ? ts - x[0] : 0))
      const al = rows.map((_, i) => (prevT === -Infinity ? expired(i, ts) : expired(i, prevT - MARGIN)))
      const alAge = rows.map((x, i) => (al[i] > 0 ? ts - x[0] : 0))
      if (process.env.ORG && tick < 140) console.log('sample', tick, Math.round(ts))
      samples.push({ t: ts, raw, rawAge, al, alAge })
      prevT = ts
    }
  }
  const judge = (label: string, rowsOf: (s: (typeof samples)[0]) => number[], ageOf: (s: (typeof samples)[0]) => number[]) => {
    if (samples.length < 3) return 'INVALID'
    for (let k = 1; k < samples.length; k++) {
      const a = rowsOf(samples[k - 1]), b = rowsOf(samples[k]), aa = ageOf(samples[k - 1]), ba = ageOf(samples[k])
      const sum = (x: number[]) => x.reduce((p, q) => p + q, 0)
      if (sum(b) > sum(a) || Math.max(...ba) > Math.max(...aa)) { if (process.env.DBG) console.log(label, 'total fail k', k, sum(a), sum(b), Math.max(...aa), Math.max(...ba)); return 'FAIL' }
      for (let i = 0; i < a.length; i++) if (b[i] > a[i] || ba[i] > aa[i]) { if (process.env.DBG) console.log(label, 'fail k',k,'org',i,a[i],b[i],aa[i],ba[i]); return 'FAIL' }
    }
    return 'PASS'
  }
  if (process.env.DBG) console.log('org0', samples.map(s=>[Math.round(s.t),s.raw[0],s.al[0]]).slice(0,5))
  const drained = drainTick >= 0
  return { sweeps: samples.length, raw: judge('raw', (s) => s.raw, (s) => s.rawAge), aligned: judge('aligned', (s) => s.al, (s) => s.alAge), drained, drainTick, maxAligned: Math.max(...samples.map((s) => s.al.reduce((p, q) => p + q, 0))) }
}

const all: Cell[] = [
  { name: 'R1 fair', n: 2000, k: 4, rate: 125, backlog: 20000, seconds: 600, purge: 'fair' },
  { name: 'R2 fair', n: 2000, k: 200, rate: 2.5, backlog: 0, seconds: 600, purge: 'fair' },
  { name: 'N0 fair', n: 50, k: 1, rate: 15000, backlog: 0, seconds: 180, purge: 'fair' },
  { name: 'R1 slow purge', n: 2000, k: 4, rate: 125, backlog: 20000, seconds: 600, purge: 'slow' },
  { name: 'R2 slow purge', n: 2000, k: 200, rate: 2.5, backlog: 0, seconds: 600, purge: 'slow' },
  { name: 'R2 old purge', n: 2000, k: 200, rate: 2.5, backlog: 0, seconds: 600, purge: 'old' },
  { name: 'R1 old purge', n: 2000, k: 4, rate: 125, backlog: 20000, seconds: 600, purge: 'old' },
]
const cells = all.filter((c) => !process.env.ONLY || c.name.startsWith(process.env.ONLY)); const seeds = Number(process.argv[2] ?? 200)
for (const c of cells) {
  const tally: Record<string, number> = {}
  let sweeps = 0, drained = 0, maxDrain = 0
  for (let s = Number(process.env.SEED ?? 1); s <= seeds; s++) {
    const o = run(c, s)
    tally[`raw ${o.raw}`] = (tally[`raw ${o.raw}`] ?? 0) + 1
    tally[`aligned ${o.aligned}`] = (tally[`aligned ${o.aligned}`] ?? 0) + 1
    sweeps += o.sweeps; if (o.drained) drained++; maxDrain = Math.max(maxDrain, o.drainTick)
  }
  console.log(c.name, `sweeps≈${(sweeps / seeds).toFixed(1)}`, `drained ${drained}/${seeds} max drain tick ${maxDrain}`, JSON.stringify(tally))
}
