import { readFileSync, writeFileSync } from 'node:fs';
import { checkBody, type BodyEvidence, type FixtureList, type Variant } from './body.ts';
import { latency } from './stats.ts';

export type Reader = { url: string; token: string; fixture: FixtureList; variant: Variant };
export type Sample = [status: number | null, ms: number, decodedBytes: number | null, error?: 'timeout' | 'transport'];
export type HttpWindow = { clients: number; duration: number; completedInWindow: number; warmups: number; serial: number };

export async function getList(reader: Reader, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const start = performance.now();
  let status: number | null = null;
  try {
    const response = await fetch(reader.url, { headers: { Authorization: 'Bearer ' + reader.token, 'Accept-Encoding': 'identity' },
      redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    status = response.status;
    const body = Buffer.from(await response.arrayBuffer());
    return { sample: [status, performance.now() - start, body.length] as Sample, body };
  } catch {
    signal?.throwIfAborted();
    return { sample: [status, performance.now() - start, null, timeout.aborted ? 'timeout' : 'transport'] as Sample };
  }
}

export const is2xx = (status: number | null) => status !== null && status >= 200 && status < 300;

export async function sampleHttp(reader: Reader, window: Pick<HttpWindow, 'clients' | 'duration' | 'warmups' | 'serial'>, signal?: AbortSignal) {
  const problems = new Set<string>();
  const bodies = new Map<string, BodyEvidence>();
  let previous: Buffer | undefined;
  const request = async () => {
    const { sample, body } = await getList(reader, signal);
    if (body && is2xx(sample[0]) && !previous?.equals(body)) {
      previous = body;
      try {
        const evidence = checkBody(body, reader.fixture, reader.variant);
        bodies.set(JSON.stringify(evidence), evidence);
      } catch (error) { problems.add(String(error)); }
    }
    return sample;
  };

  const warmups: Sample[] = [], samples: Sample[] = [];
  for (let i = 0; i < window.warmups; i++) warmups.push(await request());
  for (let i = 0; i < window.serial; i++) samples.push(await request());
  let completedInWindow = 0;
  if (window.duration) {
    const end = performance.now() + window.duration * 1000;
    await Promise.all(Array.from({ length: window.clients }, async () => {
      while (performance.now() < end) {
        samples.push(await request());
        if (performance.now() <= end) completedInWindow++;
      }
    }));
  }
  return { warmups, samples, bodies: [...bodies.values()], problems: [...problems], completedInWindow };
}

export function summarizeHttp(raw: Awaited<ReturnType<typeof sampleHttp>>, window: Pick<HttpWindow, 'clients' | 'duration'>) {
  const statuses: Record<string, number> = {};
  let failures = 0;
  for (const [status, , , error] of [...raw.warmups, ...raw.samples]) {
    const outcome = error ?? String(status);
    statuses[outcome] = (statuses[outcome] ?? 0) + 1;
    if (error || !is2xx(status)) failures++;
  }
  const bad200 = raw.samples.filter(sample => sample[0] !== 200 || sample[3]).length;
  return { ...window, sampleCount: raw.samples.length, warmupCount: raw.warmups.length, failures, bad200,
    statuses,
    latency: raw.samples.length ? latency(raw.samples.map(sample => sample[1])) : null,
    tps: window.duration ? raw.completedInWindow / window.duration : null, bodies: raw.bodies, problems: raw.problems };
}
export type HttpResult = ReturnType<typeof summarizeHttp>;

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  const { reader, window } = JSON.parse(readFileSync(input, 'utf8'));
  const raw = await sampleHttp(reader, window);
  writeFileSync(output, JSON.stringify(raw) + '\n', { mode: 0o600, flag: 'wx' });
}
