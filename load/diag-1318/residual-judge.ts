import assert from 'node:assert/strict';
import { causes, type Bin, type Cause } from './residual-bins.ts';
import { comparison as limits, residualOrder } from './residual-plan.ts';
import { walLabel, type WalSize } from './wal-check-report.ts';

type Cell = {directory: string; maxWalSizeGB: WalSize; bins: Bin[]};
type Phase = 'write' | 'sync';

function comparable(exposed: Bin, control: Bin, cause: Cause) {
  if (control.exposed[cause] !== false || Math.abs(exposed.age - control.age) > limits.matchAgeMs) return false;
  if (causes.some(other => other !== cause &&
    (exposed.exposed[other] === null || exposed.exposed[other] !== control.exposed[other]))) return false;
  return cause !== 'vacuum' || Math.abs(exposed.awaitMs - control.awaitMs) <= limits.matchDeviceMs &&
    Math.abs(exposed.ioPsi - control.ioPsi) <= limits.matchPsiPoints && Math.abs(exposed.queue - control.queue) <= limits.matchQueue;
}

export function match(cell: Cell, others: Cell[], cause: Cause, phase?: Phase) {
  const candidates = others.filter(other => other !== cell && other.maxWalSizeGB === 16)
    .flatMap(other => other.bins.map(b => ({directory: other.directory, b})));
  const pairs = [];
  for (const exposed of cell.bins.toSorted((a, b) => a.age - b.age)) {
    if (exposed.exposed[cause] !== (phase ?? true)) continue;
    const found = candidates.filter(({b}) => comparable(exposed, b, cause))
      .sort((a, b) => Math.abs(a.b.age - exposed.age) - Math.abs(b.b.age - exposed.age) ||
        a.directory.localeCompare(b.directory, 'en') || a.b.age - b.b.age)[0];
    if (!found) continue;
    candidates.splice(candidates.indexOf(found), 1);
    pairs.push({exposed, control: found.b, controlCell: found.directory});
  }
  return pairs;
}

function assessPairs(pairs: ReturnType<typeof match>, cause: Cause) {
  const sum = (side: 'exposed' | 'control', key: 'issued' | 'timeouts') => pairs.reduce((n, pair) => n + pair[side][key], 0);
  const exposed = {issued: sum('exposed', 'issued'), timeouts: sum('exposed', 'timeouts')};
  const control = {issued: sum('control', 'issued'), timeouts: sum('control', 'timeouts')};
  const enough = pairs.length >= limits.minPairs && exposed.timeouts + control.timeouts >= limits.minExposedTimeouts;
  const rate = enough && exposed.timeouts >= limits.minExposedTimeouts &&
    exposed.timeouts * control.issued >= limits.rateRatio * control.timeouts * exposed.issued;
  const signature = pairs.some(pair => pair.exposed.timeouts > 0 && pair.exposed.signature[cause]);
  return {exposed, control, enough, rate, signature, support: rate && signature,
    pairs: pairs.map(pair => ({age: pair.exposed.age, controlAge: pair.control.age, controlCell: pair.controlCell,
      exposedIssued: pair.exposed.issued, controlIssued: pair.control.issued, exposedTimeouts: pair.exposed.timeouts,
      controlTimeouts: pair.control.timeouts, signature: pair.exposed.signature[cause]}))};
}

function judge(cells: Cell[], cause: Cause, phase?: Phase) {
  const repeats = cells.map(cell => ({directory: cell.directory, ...assessPairs(match(cell, cells, cause, phase), cause)}));
  const supported = repeats.filter(row => row.support).length;
  const tested = repeats.filter(row => row.enough).length;
  const verdict = supported >= limits.repeatCount ? 'supported' :
    tested >= limits.repeatCount && !repeats.some(row => row.rate) && cause !== 'queueing' ? 'not supported' : 'unresolved';
  return {verdict, repeats};
}

export function residualReport(cells: Cell[]) {
  assert.deepEqual(cells.map(cell => cell.maxWalSizeGB), [...residualOrder], 'residual cells missing or out of order');
  const repeats = cells.filter(row => row.maxWalSizeGB === 16);
  const io = judge(repeats, 'io'), vacuum = judge(repeats, 'vacuum'), cpu = judge(repeats, 'cpu'), queueing = judge(repeats, 'queueing');
  const write = judge(repeats, 'checkpoint', 'write'), sync = judge(repeats, 'checkpoint', 'sync');
  const checkpoint = {verdict: [write, sync].some(p => p.verdict === 'supported') ? 'supported' :
    [write, sync].every(p => p.verdict === 'not supported') ? 'not supported' : 'unresolved', write, sync};
  const verdicts = {io, vacuum, checkpoint, queueing, cpu};
  return {label: walLabel, evidence: false,
    result: Object.values(verdicts).some(value => value.verdict === 'supported') ? 'signature supported' : 'unresolved', verdicts};
}
