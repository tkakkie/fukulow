import { randomUUID } from 'node:crypto';
import { Agent } from 'node:http';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { openProxySession } from './http.ts';
import { channel, org, type Arm, type Route } from './plan.ts';
import type { BrowserInput, BrowserWorker, Timing } from './browser-artifact.ts';
import type { NodeTreatment } from './browser-matrix.ts';
import { initialReads, validReadShape, type FrozenRead } from './browser-reads.ts';
import { decodeRead, nodeTransport } from './browser-node-http.ts';

export function replayReads(mode: NodeTreatment, frozen: FrozenRead[], origin: string) {
  const browserHeaders = !['direct', 'proxy'].includes(mode);
  const encoding = browserHeaders && mode !== 'headers';
  const predecessor = mode === 'matched' || mode === 'paced';
  const offsets = mode === 'offsets' || predecessor;
  const firstOrg = frozen.find(read => read.name === 'me')?.offset ?? 0;
  return frozen.filter(read => predecessor || read.name !== 'account').map(read => {
    const headers = browserHeaders ? Object.fromEntries(Object.entries(read.headers).map(([name, value]) =>
      [name, value.replace(/^<origin>/, origin)])) : {};
    if (!encoding) headers['accept-encoding'] = 'identity';
    if (read.name === 'L') headers['x-fukulow-read-id'] = 'diag-' + randomUUID();
    return { ...read, headers, offset: offsets ? read.offset - (predecessor ? 0 : firstOrg) : 0 };
  });
}

export function nodeWorker(input: BrowserInput, arm: Arm, worker: BrowserWorker) {
  const origin = new URL(worker.proxy.origin);
  const agent = new Agent({ keepAlive: true, maxSockets: 3 });
  const transport = nodeTransport(input.direct, agent);
  let retained: Awaited<ReturnType<typeof openProxySession>> | undefined;

  async function prepareSockets(session: NonNullable<typeof retained>, needed: number, signal: AbortSignal) {
    const idle = () => worker.proxy.diagnosticIdleSockets?.() ?? 0;
    if (idle() >= needed) return;
    const preparation = await Promise.allSettled(Array.from({ length: needed }, () =>
      transport.read('/api/v1/health', { 'accept-encoding': 'identity' }, false, signal, session)));
    if (preparation.some(result => result.status === 'rejected' || result.value.status !== 200)) throw new Error('Proxy socket preparation failed');
    await setImmediate();
    if (idle() < needed) throw new Error('Proxy idle sockets unavailable');
  }

  async function replay(mode: NodeTreatment, frozen: FrozenRead[], signal: AbortSignal, preflight = false, preflightPaced = false) {
    const direct = mode === 'direct';
    const paced = mode === 'paced' || preflightPaced;
    const requests = replayReads(mode, frozen, direct ? input.direct.origin : origin.origin);
    const trace = worker.trace.begin('prepare');
    const prep = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    const failures: string[] = [];
    const reads: Timing[] = [];
    const schedule: Array<{ name: string; target: number; realized: number; proxyArrival?: number }> = [];
    const client: Array<object> = [];
    const needed = frozen.length;
    let session: typeof retained;
    let fresh: typeof retained;
    let idleBefore: number | null = null;
    let base: number | null = null;
    let connected: number | null = null;
    let connectionStart: number | null = null;
    let validatedAt: number | null = null;
    let unconfirmed = false;

    try {
      if (!direct) {
        if (!retained || retained.closed || retained.destroyed) retained = await openProxySession(origin, prep);
        if (mode !== 'fresh-agent') await prepareSockets(retained, needed, prep);
        idleBefore = mode === 'fresh-agent' ? 0 : worker.proxy.diagnosticIdleSockets?.() ?? null;
        if (mode === 'fresh-agent') trace.freshPool();
      }
      trace.stage(preflight ? 'preflight' : 'replay');
      const timed = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      timed.throwIfAborted();
      if (mode === 'fresh-h2') {
        connectionStart = performance.now();
        fresh = await openProxySession(origin, timed);
        connected = performance.now();
      }
      session = direct ? undefined : (fresh ?? retained);
      base = performance.now();
      const started = base;
      const drained = await Promise.allSettled(requests.map(async read => {
        const target = started + read.offset;
        const wait = target - performance.now();
        if (wait > 0) await delay(wait, undefined, { signal: timed });
        const response = await transport.read(read.path, { ...read.headers, cookie: input.cookie }, paced, timed, session);
        return { read, target, response };
      }));
      for (const [i, result] of drained.entries()) {
        if (result.status === 'rejected') {
          failures.push(`node-read-incomplete-${requests[i].name}`);
          continue;
        }
        const { read, target, response: { body, fields, socket, ...response } } = result.value;
        const shape = await decodeRead(body, response.encoding).then(data => validReadShape(data, read.name, org, channel), () => false);
        validatedAt = performance.now();
        const { name } = read;
        if (response.status !== 200 || response.bytes <= 0 || !shape || response.protocol !== (direct ? 'http/1.1' : 'h2')) {
          failures.push(`node-validation-${name}`);
        }
        if (['direct', 'proxy', 'headers'].includes(mode) && response.encoding && response.encoding !== 'identity') {
          failures.push(`unexpected-encoding-${name}`);
        }
        schedule.push({ name, target, realized: response.start });
        client.push({ name, responseHeaders: fields, socket });
        reads.push({ name, ...response, shape });
      }
    } catch {
      failures.push('node-set-incomplete');
    } finally {
      fresh?.destroy();
      await setImmediate();
      await trace.settle(AbortSignal.timeout(1000)).catch(() => { unconfirmed = true; });
    }
    const { hops, unfinished } = trace.end();
    const measured = hops.filter(hop => hop.stage === (preflight ? 'preflight' : 'replay'));
    for (const read of reads) {
      const path = requests.find(request => request.name === read.name)?.path;
      const matches = measured.filter(hop => hop.path === path && hop.method === 'GET');
      if (matches.length === 1 && matches[0].end !== null && matches[0].status === 200 && matches[0].protocol === 'h2') {
        read.hop = matches[0];
        const offsets = schedule.find(item => item.name === read.name);
        if (offsets) offsets.proxyArrival = read.hop.arrival;
        if (read.hop.upstreamBytes !== read.bytes) failures.push(`byte-count-${read.name}`);
      } else if (!direct) failures.push(`proxy-match-${read.name}`);
    }
    if (!direct && measured.length !== requests.length) failures.push('proxy-count');
    if (!direct && mode !== 'fresh-agent' && measured.some(hop => hop.reused !== true)) failures.push('reused-agent-unconfirmed');
    if (mode === 'fresh-agent' && (!measured.length || measured.every(hop => hop.reused !== false))) failures.push('fresh-agent-unconfirmed');
    if (unconfirmed || unfinished) failures.push('stop-live-work');
    return { reads, failures, hops, detail: { base, validatedAt, connectionStart, connected, idleBefore, needed,
      idleAfter: worker.proxy.diagnosticIdleSockets?.() ?? null, client, schedule, unfinished } };
  }

  return {
    replay,
    async *preflight(frozen: Record<Route, FrozenRead[]>, signal: AbortSignal) {
      for (const route of ['root', 'channel'] as const) {
        const routeReads = frozen[route];
        for (const read of initialReads(arm, route).filter(read => read.name !== 'account')) {
          signal.throwIfAborted();
          const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
          const { body, status, bytes, start, headers, end } = await transport.read(read.path, { cookie: input.cookie, 'accept-encoding': 'identity' },
            false, signalWithTimeout);
          if (status !== 200 || !validReadShape(await decodeRead(body, null), read.name, org, channel)) {
            throw new Error('Direct endpoint preflight failed');
          }
          yield { kind: 'endpoint' as const, route, endpoint: read.name, status, bytes, start, headers, end };
        }
        // One fast proxy, one paced proxy and one paced direct set per route and arm.
        for (const [mode, paced] of [['proxy', false], ['proxy', true], ['direct', true]] as const) {
          yield { kind: 'set' as const, route, mode, paced, result: await replay(mode, routeReads, signal, true, paced) };
        }
      }
    },
    close() {
      retained?.destroy();
      agent.destroy();
    },
  };
}

export type NodeWorker = ReturnType<typeof nodeWorker>;
