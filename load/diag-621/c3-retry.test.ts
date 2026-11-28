import assert from 'node:assert/strict';
import test from 'node:test';
import { arms, schedule, type Arm } from './c3-plan.ts';
import { verifySmoke, type Pins } from './c3-pins.ts';
import { clockFailure } from './c3-retry.ts';
import { metrics, retryWindows, summarizeC3, type WindowResult } from './c3-summary.ts';
import { statementEvidence } from './c3-statements.ts';
import type { Statement } from './validity.ts';

const message = 'INSERT INTO messages (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id';
const create = 'INSERT INTO channel_log (event_seq, kind, message_id, client_message_id) VALUES ($1,$2,$3,$4)';
const fused = `WITH m AS (${message}), l AS (${create.replace(/VALUES.*/, 'SELECT seq, $1, id, client_message_id FROM m')}) SELECT id FROM m`;
const search = 'INSERT INTO message_search_terms SELECT term FROM messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) WHERE NOT m.deleted';
const stmt = (query: string, queryid: string): Statement =>
  ({ query, queryid, calls: 2000, toplevel: true, total_exec_time: 80, wal_records: 2, wal_bytes: '12', wal_fpi: 0 });
const tail = [stmt(search, '4'), stmt('COMMIT', '5'), stmt('SELECT 1', '0')];
const base = statementEvidence([stmt(message, '1'), stmt(create, '2'), ...tail], 2000);
const c3 = statementEvidence([stmt(fused, '3'), ...tail], 2000);

const measured = (window: WindowResult['window']): WindowResult => ({ window, reasons: [], late: false,
  statements: window.arm === 'c3' ? c3 : base,
  metrics: Object.fromEntries(metrics.map(metric => [metric, 100 + window.position + (window.arm === 'c3' ? -40 : 0)])) as WindowResult['metrics'] });
// What the runner records when cpuWindow throws: only the clock reason, no metrics, late or statement evidence.
const clock = (window: WindowResult['window']): WindowResult => ({ window, reasons: [clockFailure] });
const find = (rows: WindowResult[], id: string) => rows.findIndex(row => row.window.id === id);

function run(smoke: boolean, failing: string[], retry = (window: WindowResult['window']) => measured(window)) {
  const plan = schedule(smoke);
  const results = plan.map(window => failing.includes(window.id) ? clock(window) : measured(window));
  const retries = retryWindows(plan, results);
  return { plan, results, retries, summary: summarizeC3(smoke, [...results, ...retries.map(retry)], []) };
}

test('a clock failure retries its whole triple once, in schedule order, and the retry replaces it', () => {
  const { plan, retries, summary } = run(false, ['C3-r6-hot-17-base']);
  const triple = plan.filter(window => window.round === 6 && window.shape === 'hot-17');
  assert.deepEqual(retries, triple.map((window, index) => ({ ...window, id: `${window.id}-retry`, index: 73 + index, retry: true })));
  assert.equal(summary.valid, true);
  assert.ok('primary' in summary);
  assert.deepEqual(summary.retried, [{ triple: '6|hot-17', reasons: [`C3-r6-hot-17-base: ${clockFailure}`] }]);
  assert.equal(summary.windows.length, 75);
  assert.deepEqual(summary.windows.filter(row => 'replaced' in row).map(row => row.window.id), triple.map(window => window.id));
  assert.ok(summary.pairs.every(pair => pair.deltas.length === 12));
  assert.match(summary.limits.join(), /Triple 6\|hot-17 was retried after the scheduled windows/);
});

test('a clock failure in a non-base arm and in two triples are retried; three triples are not', () => {
  assert.equal(run(false, ['C3-r2-many-17-c3']).summary.valid, true);
  const two = run(false, ['C3-r2-many-17-c3', 'C3-r9-hot-17-split']);
  assert.equal(two.retries.length, 6);
  assert.equal(two.summary.valid, true);
  const three = run(false, ['C3-r2-many-17-c3', 'C3-r9-hot-17-split', 'C3-r11-hot-17-base']);
  assert.deepEqual(three.retries, []);
  assert.equal(three.summary.valid, false);
  assert.match(three.summary.reasons.join(), /clock failures in more than 2 triples; no retry/);
});

test('any other failure means no retry and INVALID, even next to a clock failure', () => {
  const plan = schedule(false);
  for (const other of ['C3-r6-hot-17-split', 'C3-r1-many-17-base']) {
    const results = plan.map(window => window.id === 'C3-r6-hot-17-base' ? clock(window) : measured(window));
    results[find(results, other)].reasons.push('eviction');
    assert.deepEqual(retryWindows(plan, results), []);
    const summary = summarizeC3(false, results, []);
    assert.equal(summary.valid, false);
    assert.equal(summary.windows.length, 72);
  }
  // The clock reason followed by a reason the clock failure does not explain is not a clock failure.
  const results = plan.map(window => window.id === 'C3-r6-hot-17-base' ? { ...clock(window), reasons: [clockFailure, 'tmpfs'] } : measured(window));
  assert.deepEqual(retryWindows(plan, results), []);
  // A non-base window is excused only when its base is a clock failure: a late base is another failure.
  const late = plan.map(window => window.id === 'C3-r6-hot-17-c3' ? clock(window) : measured(window));
  late[find(late, 'C3-r6-hot-17-base')].late = true;
  assert.deepEqual(retryWindows(plan, late), []);
});

test('an invalid, missing or extra retry window makes the run INVALID', () => {
  const invalid = run(false, ['C3-r6-hot-17-base'], window => window.arm === 'split' ? clock(window) : measured(window));
  assert.equal(invalid.summary.valid, false);
  assert.equal(invalid.summary.windows.at(-2)!.valid, false);
  const { plan, results } = run(false, ['C3-r6-hot-17-base']);
  assert.match(summarizeC3(false, results, []).reasons.join(), /retry windows do not match/);
  const extra = { ...plan[0], id: `${plan[0].id}-retry`, index: 73, retry: true };
  const valid = plan.map(measured);
  assert.match(summarizeC3(false, [...valid, measured(extra)], []).reasons.join(), /retry windows do not match/);
});

test('a smoke with a valid retry is accepted as smoke evidence; replaced windows are not read', () => {
  const pins = { ...Object.fromEntries(arms.map((arm, index) => [arm, { ref: arm, revision: String(index).repeat(40),
    imageId: `sha256:${String(index).repeat(64)}` }])) as Record<Arm, Pins[Arm]>, harness: '3'.repeat(40) };
  const { summary } = run(true, ['C3-r1-hot-17-base']);
  assert.equal(summary.valid, true);
  const report = { ...summary, pins, harness: pins.harness };
  assert.doesNotThrow(() => verifySmoke(report, pins));
  const rows = report.windows, retryAt = rows.findIndex(row => row.window.retry);
  const reject = (windows: typeof rows) => assert.throws(() => verifySmoke({ ...report, windows }, pins), /matching valid smoke/);
  // Retries removed, with or without the replaced marks.
  reject(rows.filter(row => !row.window.retry));
  reject(rows.filter(row => !row.window.retry).map(row => ({ ...row, replaced: undefined })));
  // A partial triple: one replaced original unmarked, or one retry missing.
  reject(rows.map(row => row.window.id === 'C3-r1-hot-17-c3' ? { ...row, replaced: undefined } : row));
  reject(rows.slice(0, -1));
  reject(rows.map(row => row.window.id === 'C3-r1-hot-17-c3' ? { ...row, valid: true, replaced: undefined } : row));
  // Another triple marked replaced without retries of its own.
  reject(rows.map(row => row.window.round === 1 && row.window.shape === 'many-17' ? { ...row, valid: false, replaced: true } : row));
  // A retry marked replaced, invalid, late, or out of order.
  reject(rows.map((row, index) => index === retryAt ? { ...row, replaced: true } : row));
  reject(rows.map((row, index) => index === retryAt ? { ...row, valid: false } : row));
  reject(rows.map((row, index) => index === retryAt ? { ...row, late: true } : row));
  reject([...rows.slice(0, retryAt), rows[retryAt + 1], rows[retryAt], ...rows.slice(retryAt + 2)]);
});

test('a clock failure in the base and a non-base arm of one triple is retried', () => {
  const { retries, summary } = run(false, ['C3-r6-hot-17-base', 'C3-r6-hot-17-c3']);
  assert.equal(retries.length, 3);
  assert.equal(summary.valid, true);
  assert.deepEqual(summary.retried[0].reasons.length, 2);
});

test('paired deltas for a retried round use the retry windows', () => {
  const shifted = (window: WindowResult['window']) => { const row = measured(window);
    return window.arm === 'c3' ? { ...row, metrics: { ...row.metrics!, dbCpuUsec: row.metrics!.dbCpuUsec + 1000 } } : row; };
  const plain = run(false, ['C3-r6-hot-17-base']).summary, retried = run(false, ['C3-r6-hot-17-base'], shifted).summary;
  assert.ok('pairs' in plain && 'pairs' in retried);
  const delta = (summary: typeof plain, round: number) => (summary as { pairs: { shape: string; candidate: string; baseline: string; metric: string;
    deltas: { round: number; delta: number }[] }[] }).pairs.find(pair => pair.shape === 'hot-17' && pair.candidate === 'c3'
      && pair.baseline === 'split' && pair.metric === 'dbCpuUsec')!.deltas.find(row => row.round === round)!.delta;
  assert.equal(delta(retried, 6), delta(plain, 6) + 1000);
  assert.equal(delta(retried, 5), delta(plain, 5));
});
