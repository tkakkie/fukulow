import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { nearestRankIndex } from '../../harness-core/nearest-rank.ts';
import type { Stack } from '../../slice5/stack.ts';
import { readSamplerCpu, samplerCpuCost } from './p2-sampler-cpu.ts';

const periodMs = 10;
const stderrLimit = 4096;
const query = `SELECT json_build_object('at',extract(epoch FROM clock_timestamp())*1000,
  'backends',coalesce(json_agg(json_build_object('pid',pid,'commit',coalesce(query ~* '^COMMIT;?$',false),
  'queryStart',query_start,'backendXid',backend_xid::text,'type',wait_event_type,'event',wait_event) ORDER BY pid),'[]'))
  FROM pg_stat_activity WHERE datname=current_database() AND usename='fukulow_app' AND state='active';\n`;

type Backend = { pid: number; commit: boolean; queryStart: string; backendXid: string | null; type: string | null; event: string | null };
type Sample = { at: number; backends: Backend[] };

export function parseWaitSample(line: string): Sample {
  const sample: Sample = JSON.parse(line);
  if (!Number.isFinite(sample.at) || !Array.isArray(sample.backends) || sample.backends.some(b =>
    !Number.isSafeInteger(b.pid) || b.pid <= 0 || typeof b.commit !== 'boolean' || typeof b.queryStart !== 'string' || !(b.backendXid === null || /^\d+$/.test(b.backendXid)) ||
    !((b.type === null && b.event === null) || (typeof b.type === 'string' && typeof b.event === 'string'))))
    throw new Error('Malformed PostgreSQL wait sample');
  return sample;
}

export function waitSummary(samples: Sample[], skippedTicks = 0) {
  const counts = new Map<string, number>(), commitWithXid = new Map<string, number>();
  for (const sample of samples) for (const { commit, type, event, backendXid } of sample.backends) {
    const wait = `${type ?? 'running'}${event ? ':' + event : ''}`;
    const key = `${commit ? 'COMMIT' : 'other active statement'}/${wait}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (commit && backendXid) commitWithXid.set(wait, (commitWithXid.get(wait) ?? 0) + 1);
  }
  const gaps = samples.slice(1).map((next, i) => next.at - samples[i].at).sort((a, b) => a - b);
  const spanMs = gaps.length ? samples[samples.length - 1].at - samples[0].at : 0;
  const gapAt = (fraction: number) => gaps[nearestRankIndex(gaps.length, fraction) ?? -1] ?? null;
  return { periodMs, samples: samples.length, spanMs, samplesPerSecond: spanMs > 0 ? gaps.length * 1000 / spanMs : null,
    meanGapMs: gaps.length ? spanMs / gaps.length : null,
    p50GapMs: gapAt(0.5), p95GapMs: gapAt(0.95), p99GapMs: gapAt(0.99),
    maxGapMs: Math.max(0, gaps.at(-1) ?? 0), skippedTicks,
    events: Object.fromEntries(counts), commitWithXid: Object.fromEntries(commitWithXid) };
}

export async function startWaitSampler(stack: Stack) {
  // A persistent, read-only companion connection. Each simple query has a fresh activity snapshot.
  const child = spawn('docker', ['exec', '-i', '-e', 'PGAPPNAME=515_wait_sampler', '-e',
    'PGOPTIONS=-c auto_explain.log_min_duration=-1 -c log_min_duration_statement=-1 -c statement_timeout=2s',
    // Both execs preserve the container shell's PID, so it identifies this psql exactly.
    stack.db, 'sh', '-c', 'printf "client-pid:%s\\n" "$$"; exec "$@"', 'wait-sampler',
    'stdbuf', '-oL', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'fukulow'],
  { stdio: ['pipe', 'pipe', 'pipe'] });
  let error: Error | undefined, closed = false, pending = false, requestedAt = 0;
  let psqlPid: string | undefined, backendPid: string | undefined, connected = false, skippedTicks = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-stderrLimit);
  });
  const samples: Sample[] = [];
  child.once('error', e => { error = e; });
  child.stdin.on('error', e => { error = e; });
  const done = new Promise<void>(resolve => child.once('close', code => {
    closed = true;
    if (code !== 0) error ??= new Error(`companion psql exited ${code}`);
    resolve();
  }));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (!connected && line.startsWith('client-pid:')) {
      psqlPid = line.slice('client-pid:'.length);
      return;
    }
    if (!connected && line.startsWith('backend-pid:')) {
      backendPid = line.slice('backend-pid:'.length);
      connected = true;
      return;
    }
    try { samples.push(parseWaitSample(line)); } catch (e) { error = e as Error; }
    pending = false;
  });
  const timedOut = () => performance.now() - requestedAt >= 2_500;
  const tick = () => {
    if (closed || error) return;
    if (pending) {
      skippedTicks++;
      if (timedOut()) error = new Error('companion psql did not return a sample');
      return;
    }
    pending = true;
    requestedAt = performance.now();
    child.stdin.write(query);
  };
  const check = () => {
    if (error) {
      const detail = stderr.trim();
      throw new Error(`P2 wait-event sampler failed: ${error.message}${detail ? '\n' + detail : ''}`);
    }
  };
  const close = async () => {
    clearInterval(timer);
    child.stdin.end();
    const timeout = setTimeout(() => {
      error ??= new Error('companion psql did not stop');
      child.kill('SIGKILL');
    }, 3_000);
    try { await done; } finally { clearTimeout(timeout); }
    check();
  };
  child.stdin.write("SELECT 'backend-pid:' || pg_backend_pid();\n");
  for (let i = 0; i < 250 && !error && !closed && !connected; i++) await sleep(periodMs);
  if (!connected || error || closed) {
    error ??= new Error('companion psql did not identify its connection');
    await close();
  }
  const cpuBefore = readSamplerCpu(stack.db, psqlPid, backendPid);
  tick();
  timer = setInterval(tick, periodMs);
  for (let i = 0; i < 250 && !error && !closed && !samples.length; i++) await sleep(periodMs);
  if (!samples.length || error) {
    error ??= new Error('companion psql produced no startup sample');
    await close();
  }
  return {
    async stop() {
      clearInterval(timer);
      try {
        // Read the final counters after the last query returns while both processes still exist.
        while (pending && !closed && !error && !timedOut()) await sleep(periodMs);
        if (pending) error ??= new Error('companion psql did not return a sample');
        check();
        const cpu = samplerCpuCost(cpuBefore, readSamplerCpu(stack.db, psqlPid, backendPid));
        if (samples.length < 2) throw new Error('P2 wait-event sampler did not collect a series');
        return { samples, summary: waitSummary(samples, skippedTicks), cpu };
      } finally {
        await close();
      }
    },
  };
}
