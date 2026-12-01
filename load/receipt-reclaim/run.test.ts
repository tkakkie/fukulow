import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { hostRecord } from '../harness-core/host-record.ts';
import { expiringRowsPerOrganization, minimumSeedLeadMs, seedRowsPerSecond, smoke } from './cells.ts';
import { fixture } from './fixture.ts';
import { judge } from './judge.ts';

test('an R1 seed checksum mismatch stops before R2 and N0 and records a setup failure', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(resolve(import.meta.dirname, '../..'));
  t.after(() => process.chdir(cwd));
  const { run } = await import('./run.ts');
  t.mock.method(console, 'log', () => {});

  const out = join(directory, 'run');
  const measured: string[] = [];
  const verdict = await run({ mode: 'recorded', out, image: 'test', imageId: 'test' }, {
    recordHost: path => ({ ...hostRecord(path, () => null), platform: 'test' }),
    measureCell: async (cell, _out, _image, _signal, _sets, startSampling) => {
      measured.push(cell.id);
      const seedMatches = cell.id !== 'R1';
      if (seedMatches) startSampling?.();
      return {
        cell, expectedChecksum: 'expected', actualChecksum: seedMatches ? 'expected' : 'mismatch',
        startUs: 0, taggedAtUs: 0, expiringRows: 0, seedLeadMs: 0, seedAndChecksumMs: 0,
        seedLate: false, seedError: null, judgment: judge(cell, [], [], seedMatches),
      };
    },
  });

  assert.deepEqual(measured, ['R1']);
  assert.equal(verdict, 'INVALID');
  const { outcome, sampling, evidence } = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
  assert.deepEqual({ outcome, sampling, evidence }, { outcome: 'setup-failure', sampling: false, evidence: false });
  const { judgment } = JSON.parse(readFileSync(join(out, 'R1', 'result.json'), 'utf8'));
  assert.ok(judgment.invalid.includes('Seed checksum mismatch'));
});

for (const { name, late, matches, reason } of [
  {
    name: 'a matching checksum completed at the planned start is a pre-sampling setup failure',
    late: true, matches: true, reason: 'Seed and checksum did not finish before planned cell start',
  },
  {
    name: 'a checksum mismatch before the planned start reports only the setup failure',
    late: false, matches: false, reason: 'Seed checksum mismatch',
  },
]) test(name, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(resolve(import.meta.dirname, '../..'));
  t.after(() => process.chdir(cwd));
  const { run } = await import('./run.ts');
  const { measure } = await import('./measure.ts');
  t.mock.method(console, 'log', () => {});

  const startTime = Date.UTC(2026, 0, 10);
  t.mock.method(Date, 'now', () => startTime);
  let elapsedMs = 0;
  t.mock.method(performance, 'now', () => elapsedMs);
  // Smoke seeds 560 receipts. Its lead is 5 s plus 12 ms for those receipts.
  const leadMs = 5012;
  const expected = fixture(smoke, (startTime + leadMs) * 1000);
  const queries: string[] = [];
  const out = join(directory, 'run');
  const verdict = await run({ mode: 'smoke', out, image: 'test', imageId: 'test' }, {
    recordHost: path => ({ ...hostRecord(path, () => null), platform: 'test' }),
    measureCell: (cell, path, image, signal, sets, startSampling) =>
      measure(cell, path, image, signal, sets, startSampling, () => ({
        prepare: async () => ({ app: 'app', db: 'db' }),
        sql: () => ({
          query: async sql => {
            queries.push(sql);
            if (sql !== expected.checksumSql) return '';
            elapsedMs = late ? leadMs : leadMs - 1;
            return matches ? expected.expectedChecksum : 'mismatch';
          },
          stop: () => {},
        }),
        start: () => assert.fail('Setup failure started the server'),
        logs: () => assert.fail('Setup failure read logs'),
        appLogs: () => assert.fail('Setup failure began sampling'),
        down: async () => {},
      })),
  });
  assert.deepEqual(queries, ['SELECT 1;', expected.seedSql, expected.checksumSql]);
  assert.equal(verdict, 'INVALID');
  const { outcome, sampling, evidence } = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
  assert.deepEqual({ outcome, sampling, evidence }, { outcome: 'setup-failure', sampling: false, evidence: false });
  const result = JSON.parse(readFileSync(join(out, 'smoke', 'result.json'), 'utf8'));
  assert.equal(result.actualChecksum, matches ? result.expectedChecksum : 'mismatch');
  assert.equal(result.seedLate, late);
  assert.equal(result.judgment.verdict, 'INVALID');
  assert.deepEqual(result.judgment.invalid, [reason]);
  assert.deepEqual(result.judgment.failures, []);
  const summary = readFileSync(join(out, 'summary.txt'), 'utf8').trimEnd().split('\n');
  assert.deepEqual(summary.filter(line => line.startsWith('  ')), [`  ${reason}`]);
  assert.equal(summary.at(-1), `smoke setup failed: ${reason}`);
});

const logCell = { ...smoke, organizations: 1, active: 1, initialRows: 0, seconds: 0.01, live: false };
const epoch = Date.UTC(2026, 0, 10);
const logLeadMs = minimumSeedLeadMs + Math.ceil(expiringRowsPerOrganization(logCell) * 1000 / seedRowsPerSecond);
const at = (ms: number) => new Date(epoch + logLeadMs + ms).toISOString();
const listening = JSON.stringify({ timestamp: at(-1), level: 'INFO', target: 'fukulow', fields: { event: 'server_listening' } });
const sweeps = [1, 2, 3, 4, 6, 7].map(ms => JSON.stringify({
  timestamp: at(ms), level: 'TRACE', target: 'fukulow_receipt_purge_measurement', fields: { event: 'receipt_discovery_sweep' },
}));
const operation = 'operation_receipts_expiry';
const warning = JSON.stringify({
  timestamp: at(5), level: 'WARN', target: 'fukulow', fields: { event: 'database_failure', operation },
});
const serverLines = [listening, ...sweeps.slice(0, 4), warning, ...sweeps.slice(4)];

async function runWithLogs(
  t: TestContext, live: readonly string[], final: readonly string[], startup: readonly (readonly string[])[] = [[listening]],
) {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(resolve(import.meta.dirname, '../..'));
  t.after(() => process.chdir(cwd));
  const { run } = await import('./run.ts');
  const { measure } = await import('./measure.ts');
  t.mock.method(console, 'log', () => {});
  t.mock.method(Date, 'now', () => epoch);
  let elapsedMs = 0;
  t.mock.method(performance, 'now', () => elapsedMs);
  const f = fixture(logCell, (epoch + logLeadMs) * 1000);
  const logText = (lines: readonly string[]) => lines.join('\n') + '\n';
  let streaming = false;
  let startupPoll = 0;
  const out = join(directory, 'run');
  const verdict = await run({ mode: 'smoke', out, image: 'test', imageId: 'test' }, {
    recordHost: path => ({ ...hostRecord(path, () => null), platform: 'test' }),
    measureCell: (_cell, path, image, signal, sets, startSampling) =>
      measure(logCell, path, image, signal, sets, startSampling, () => ({
        prepare: async () => ({ app: 'app', db: 'db' }),
        sql: purpose => ({
          query: async sql => {
            if (sql === f.checksumSql) {
              elapsedMs = logLeadMs - 600;
              return f.expectedChecksum;
            }
            return purpose === 'sample' && sql !== 'SELECT 1;' ? `${f.active[0]}|0|0|0|0` : '';
          },
          stop: () => {},
        }),
        start: async () => { elapsedMs = logLeadMs; return ''; },
        logs: async container => {
          if (container === 'db') return '';
          if (streaming) return logText(final);
          return logText(startup[startupPoll++] ?? assert.fail('Unexpected startup log poll'));
        },
        appLogs: () => {
          streaming = true;
          // Let the deadline close the fake stream without waiting for wall time.
          elapsedMs = logLeadMs + logCell.seconds * 1000 + 250;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          stderr.write(logText(live));
          const child = Object.assign(new ChildProcess(), {
            stdin: null, stdout, stderr, stdio: [null, stdout, stderr] as [null, PassThrough, PassThrough],
            kill: () => {
              if (stderr.writableEnded) return false;
              stderr.end();
              child.emit('close', 0, null);
              return true;
            },
          });
          return child;
        },
        down: async () => {},
      })),
  });
  const result = join(out, 'smoke', 'result.json');
  return {
    verdict, summary: readFileSync(join(out, 'summary.txt'), 'utf8'),
    result: existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined,
  };
}

test('mixed live and final server logs preserve boundaries, warnings, and diagnostic lines', async t => {
  const readError = 'read unix /docker.sock: connection reset by peer';
  const cliWarning = '  Docker CLI warning  ';
  const liveNoise = [readError, 'null', '[{}]', ''];
  const finalNoise = [readError, cliWarning, '"Docker CLI message"', '42', 'true', ''];
  let clean: Awaited<ReturnType<typeof runWithLogs>>;
  await t.test('JSON only', async t => {
    clean = await runWithLogs(t, serverLines, serverLines);
    assert.equal(clean.verdict, 'PASS', clean.summary);
    assert.equal(clean.result.boundaries.length, sweeps.length);
    assert.deepEqual(clean.result.boundaries.at(-2).warnings, [operation]);
  });
  for (const [source, live, final, startup, expected] of [
    ['live', [listening, ...liveNoise, ...serverLines.slice(1)], serverLines, [[listening]],
      { startup: [], live: liveNoise, final: [] }],
    ['final', serverLines, [...serverLines, ...finalNoise], [[listening]],
      { startup: [], live: [], final: finalNoise }],
    ['startup', serverLines, serverLines, [[cliWarning, listening]],
      { startup: [cliWarning], live: [], final: [] }],
  ] as const) await t.test(`mixed ${source} log`, async t => {
    const mixed = await runWithLogs(t, live, final, startup);
    assert.equal(mixed.verdict, 'PASS', mixed.summary);
    assert.deepEqual(mixed.result.boundaries, clean.result.boundaries);
    assert.deepEqual(mixed.result.diagnostics.warnings, clean.result.diagnostics.warnings);
    assert.deepEqual(mixed.result.judgment, clean.result.judgment);
    assert.deepEqual(mixed.result.diagnostics.nonJsonLines, expected);
    const lines = expected[source];
    assert.ok(mixed.summary.includes([`  Non-JSON lines (${source}): ${lines.length}`,
      ...lines.map(line => `    ${JSON.stringify(line)}`)].join('\n')));
  });
});

test('startup diagnostics retain a transient Docker CLI warning', async t => {
  const startupLine = 'Starting server';
  const transient = 'Transient Docker CLI warning';
  const run = await runWithLogs(t, serverLines, serverLines, [
    [startupLine, transient],
    [startupLine, listening],
  ]);
  assert.equal(run.verdict, 'PASS', run.summary);
  assert.deepEqual(run.result.diagnostics.nonJsonLines.startup, [startupLine, transient]);
  assert.match(run.summary, /Non-JSON lines \(startup\): 2\n/);
});

test('startup diagnostics count a cumulative line once across three polls', async t => {
  const startupLine = 'Starting server';
  const transient = 'Transient Docker CLI warning';
  const run = await runWithLogs(t, serverLines, serverLines, [
    [startupLine],
    [startupLine, transient],
    [startupLine, listening],
  ]);
  assert.equal(run.verdict, 'PASS', run.summary);
  assert.deepEqual(run.result.diagnostics.nonJsonLines.startup, [startupLine, transient]);
  assert.match(run.summary, /Non-JSON lines \(startup\): 2\n/);
});

test('startup diagnostics retain both occurrences of a line printed twice', async t => {
  const startupLine = 'Starting server';
  const transient = 'Transient Docker CLI warning';
  const run = await runWithLogs(t, serverLines, serverLines, [
    [startupLine, transient, startupLine],
    [startupLine, startupLine, listening],
  ]);
  assert.equal(run.verdict, 'PASS', run.summary);
  assert.deepEqual(run.result.diagnostics.nonJsonLines.startup, [startupLine, transient, startupLine]);
  assert.match(run.summary, /Non-JSON lines \(startup\): 3\n/);
});

test('the text summary limits non-JSON diagnostics per source and reports the full counts', async t => {
  const noise = (source: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${source} diagnostic ${index + 1}`);
  const diagnostics = { startup: noise('startup', 12), live: noise('live', 10), final: noise('final', 13) };
  const run = await runWithLogs(t, [...serverLines, ...diagnostics.live], [...serverLines, ...diagnostics.final],
    [[...diagnostics.startup, listening]]);
  assert.equal(run.verdict, 'PASS', run.summary);
  assert.deepEqual(run.result.diagnostics.nonJsonLines, diagnostics);
  assert.deepEqual(run.summary.split('\n').filter(line => line.startsWith('  ')), [
    '  Non-JSON lines (startup): 12',
    ...diagnostics.startup.slice(0, 10).map(line => `    "${line}"`),
    '    ... and 2 more',
    '  Non-JSON lines (live): 10',
    ...diagnostics.live.map(line => `    "${line}"`),
    '  Non-JSON lines (final): 13',
    ...diagnostics.final.slice(0, 10).map(line => `    "${line}"`),
    '    ... and 3 more',
  ]);
});

test('a malformed server event still fails in both live and final logs', async t => {
  const malformed = sweeps[0].replace(at(1), 'bad timestamp');
  for (const source of ['live', 'final']) await t.test(source, async t => {
    const logs = [...serverLines, malformed];
    const run = await runWithLogs(t, source === 'live' ? logs : serverLines, source === 'final' ? logs : serverLines);
    assert.equal(run.verdict, 'INVALID');
    assert.match(run.summary, /Missing or invalid server log timestamp/);
  });
});

test('final log reconciliation still catches boundaries and warnings missed by the live stream', async t => {
  await t.test('missing boundary', async t => {
    const run = await runWithLogs(t, serverLines.slice(0, -1), serverLines);
    assert.equal(run.verdict, 'INVALID');
    assert.equal(run.result.boundaries.at(-1).sample, null);
    assert.ok(run.result.judgment.invalid.includes('Missing sweep sample'));
  });
  await t.test('missing warning', async t => {
    const run = await runWithLogs(t, serverLines.filter(line => line !== warning), serverLines);
    assert.equal(run.verdict, 'INVALID');
    assert.deepEqual(run.result.boundaries.at(-2).warnings, [operation]);
    assert.ok(run.result.judgment.invalid.includes('Wrong cutoff at sweep 5'));
  });
});
