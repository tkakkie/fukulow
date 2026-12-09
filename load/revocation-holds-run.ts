// #668: one run on a fresh PostgreSQL and a fresh release server (measurement tracing on).
// Timeline (path A), aligned to the expected fallback pass P as the #592 runner does:
// stall at P - 4 s, Role change to Guest at P - 3 s, gate on at P - 0.3 s, resume at P + 0.1 s,
// Hfence restore at P + 2 s, gate off at P + 3.5 s or P + 15 s. Controls skip only the gate.
import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { encloseClockBrackets, intersectClockBrackets, runUncertaintyMs, THRESHOLDS, type ClockSample, type Probe } from './revocation-burst-judgment.ts';
import { installGate, removeDatabase, seedMembers, Session, startDatabase, waitReady, type Database } from './revocation-burst-db.ts';
import { Relay } from './revocation-burst-relay.ts';
import { startRssSampler } from './revocation-burst-rss.ts';
import { emptyLog, readLogLine, type ServerLog, type ServerPoolSample } from './revocation-holds-log.ts';
import { BYSTANDERS, CELLS, DURATIONS, restoreAccount, runId, stallBody, targetSockets, TIMELINE, type PlannedRun, type Stall } from './revocation-holds-plan.ts';
import { M1PoolStopped, poolStopMonitor, sendAdmission } from './revocation-holds-m1-stop.ts';
import { stallReadouts } from './revocation-holds-m1-readouts.ts';
import type { M1Slot } from './revocation-holds-m1-plan.ts';
import { NativeStall } from './revocation-holds-native-stall.ts';
import { requirePreflight, requireReadbacks, requireSendBuffers, SetupAbort, startStall, targetSendBuffers, type Setup } from './revocation-holds-setup.ts';
import { reconcileStall, type StallSend, type StallSnapshot } from './revocation-holds-e6.ts';
import { snapshotStallRows } from './revocation-holds-stall-rows.ts';
import { openSockets } from './revocation-holds-sockets.ts';
import { postgresContainer, postgresPid, recordPlacement, serverPrefix } from './revocation-holds-placement.ts';
import { messagesForSender } from './revocation-holds-preflight.ts';
import { readTrace, watchTrace } from './revocation-holds-trace.ts';
import { spawnMeasuredServer, stopMeasuredServer } from './revocation-measured-server.ts';
import type { AccountMutations, HoldsRun } from './revocation-holds-judgment.ts';
import type { Channel, ChangeRoleRequest, CreateChannelRequest, ErrorBody, Message, NativeSessionResponse, SendMessageRequest, SetupRequest } from '../web/src/api-schema.d.ts';

const exec = promisify(execFile);
const FALLBACK_INTERVAL_MS = 30_000; // RECHECK_INTERVAL in server/src/auth/session.rs
const PROBE_INTERVAL_MS = 50;
const MUTATION_CONCURRENCY = 64;
const now = () => performance.now();
const sleep = (ms: number) => new Promise(r => setTimeout(r, Math.max(0, ms)));
const at = async <T>(time: number, work: () => Promise<T> | T) => { await sleep(time - now()); return work(); };

export type Active = { server?: ChildProcess; relay?: Relay; db?: Database; sessions?: Session[]; sockets?: WebSocket[]; helper?: NativeStall; stopProbes?: () => void; stopSampling?: () => void; stopWatchingTrace?: () => void; beforeRemoveDatabase?: (db: Database) => void; interruptExtension?: () => void };
const cleanups = new WeakMap<Active, Promise<boolean>>();
export function cleanup(active: Active): Promise<boolean> {
  const running = cleanups.get(active);
  if (running) return running;
  const done = stopRun(active).finally(() => cleanups.delete(active));
  cleanups.set(active, done);
  return done;
}

async function stopRun(active: Active) {
  active.stopSampling?.();
  active.sockets?.forEach(s => { try { s.close(); } catch { /* closing */ } });
  active.stopProbes?.();
  active.sessions?.forEach(s => s.close());
  await active.helper?.close();
  const graceful = active.server ? await stopMeasuredServer(active.server) : false;
  active.stopWatchingTrace?.();
  await active.relay?.close();
  if (active.db) {
    try {
      const server = active.server;
      if (server && (server.exitCode !== null || server.signalCode !== null)) active.beforeRemoveDatabase?.(active.db);
    } finally {
      removeDatabase(active.db.name);
    }
  }
  for (const key of Object.keys(active) as (keyof Active)[]) delete active[key];
  return graceful;
}

async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await work(items[next++]); }));
}

type Calibration = { server: [number, number]; wall: [number, number] };
async function sampleServerClock(base: string, samples: number[]) {
  const index = samples.length, before = now();
  const response = await fetch(`${base}/api/v1/health`, { signal: AbortSignal.timeout(5_000) });
  const after = now();
  if (!response.ok || await response.text() !== 'ok') throw new Error('clock calibration health request failed');
  for (let attempt = 0; samples.length === index && attempt < 100; attempt++) await sleep(20);
  if (samples.length !== index + 1) throw new Error('missing or ambiguous server clock sample');
  return { index, before, after };
}

async function sendBufferLogPosition(base: string, log: ServerLog) {
  // The health sample and the listener readbacks share the server's stderr stream.
  try { await sampleServerClock(base, log.clock); }
  catch (error) { throw new SetupAbort(`SA1: could not synchronize SO_SNDBUF readbacks: ${(error as Error).message}`); }
  return log.sendBuffers.length;
}

async function calibrateClock(base: string, samples: number[], walls: (number | undefined)[]): Promise<Calibration> {
  // Same serial health-request brackets as load/revocation-burst.ts. The same log line's tracing
  // timestamp calibrates the server wall clock for events without server_ms.
  const brackets: ClockSample[] = [], wallBrackets: ClockSample[] = [];
  for (let i = 0; i < 8; i++) {
    const { index, before, after } = await sampleServerClock(base, samples);
    brackets.push({ beforeMs: before, afterMs: after, serverMs: samples[index] });
    wallBrackets.push({ beforeMs: before, afterMs: after, serverMs: walls[index] ?? NaN });
  }
  return { server: intersectClockBrackets(brackets), wall: intersectClockBrackets(wallBrackets) };
}

type Context = {
  binary: string; helperBinary: string; output: string; stall: Stall; active: Active; interrupted: () => boolean;
  setup: Setup; linuxPlacement: boolean; overhead?: 'on' | 'off'; preflightVolume?: number; e6ObserveMs?: number; m1?: { slot: M1Slot; markSampled: () => void };
};

type CheckPlacement = ReturnType<typeof recordPlacement>;

async function startServer(ctx: Context, dir: string, check: CheckPlacement, sendBuffer: number | undefined) {
  const db = startDatabase(`fk592-h668-${randomUUID().slice(0, 8)}`, ctx.linuxPlacement ? postgresContainer() : undefined); ctx.active.db = db;
  await waitReady(db);
  check('postgres', () => postgresPid(db.name));
  const url = (user: string, password: string, port: number) => `postgres://${user}:${password}@127.0.0.1:${port}/fukulow?sslmode=disable`;
  const prefix = ctx.linuxPlacement ? serverPrefix() : [];
  const [migrate, ...migrateArgs] = [...prefix, ctx.binary, 'migrate'];
  await exec(migrate, migrateArgs, { env: { PATH: process.env.PATH, DATABASE_URL: url('fukulow', db.ownerPassword, db.port), POSTGRES_APP_PASSWORD: db.appPassword } })
    .catch(() => { throw new Error('migrate failed (diagnostics suppressed)'); });
  installGate(db);
  const relay = new Relay({ host: '127.0.0.1', port: db.port }); ctx.active.relay = relay;
  const relayPort = await relay.listen();
  const appPort = 20000 + Math.floor(Math.random() * 20000);
  const setupToken = randomBytes(16).toString('hex');
  const server = spawnMeasuredServer(ctx.binary, dir, appPort, setupToken, url('fukulow_app', db.appPassword, relayPort),
    ctx.overhead !== 'off', prefix, sendBuffer, ctx.m1?.slot.arm);
  ctx.active.server = server;
  const watcher = ctx.overhead && watchTrace(server.tracePath);
  if (watcher) ctx.active.stopWatchingTrace = watcher.stop;
  let spawnError: Error | undefined;
  server.once('error', error => { spawnError = error; });
  const file = createWriteStream(resolve(dir, 'server.log'));
  const logsClosed = new Promise<void>(done => server.once('close', () => file.end(done)));
  const log = emptyLog();
  const poolEvents: { sample?: (sample: ServerPoolSample) => void } = {};
  for (const stream of [server.stdout!, server.stderr!]) createInterface({ input: stream }).on('line', line => {
    file.write(line + '\n');
    const before = log.pool.length;
    readLogLine(log, line, now());
    if (log.pool.length > before) poolEvents.sample?.(log.pool[before]);
  });
  const base = `http://127.0.0.1:${appPort}`;
  for (let i = 0; ; i++) {
    if (spawnError || server.exitCode !== null || server.signalCode !== null || i > 100) throw new Error('server did not start');
    try { if ((await fetch(`${base}/api/v1/setup`)).status === 200) break; } catch { /* starting */ }
    await sleep(200);
  }
  check('server', () => server.pid);
  return { db, relay, appPort, setupToken, log, logsClosed, poolEvents, base, server, arrivals: watcher ? watcher.arrivals : undefined };
}

type Request = (method: string, path: string, token: string, body?: unknown) => Promise<{ status: number; json: () => unknown }>;
const requester = (base: string, cancel?: AbortSignal): Request => async (method, path, token, body) => {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout });
  const text = await response.text();
  return { status: response.status, json: () => JSON.parse(text) as unknown };
};

/** Owner, target, sender and bystander Members; C public Channels; private Channel K for the stall. */
async function seedFixture(db: Database, base: string, setupToken: string, run: PlannedRun, stall: Stall) {
  const request = requester(base);
  const password = randomBytes(16).toString('hex');
  const setup: SetupRequest = { email: 'owner@example.invalid', password, name: 'Load Owner', organization_name: 'fk668', setup_token: setupToken };
  if ((await fetch(`${base}/api/v1/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(setup) })).status !== 201) throw new Error('setup failed');
  const signIn = await fetch(`${base}/api/v1/native/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: setup.email, password }) });
  if (signIn.status !== 200) throw new Error('sign-in failed');
  const owner = await signIn.json() as NativeSessionResponse;
  const org = owner.identity.organizations[0].organization_id;
  const { accounts, channels } = CELLS[run.cell];
  const seeded = seedMembers(db, org, accounts + stall.senders + BYSTANDERS).members;
  const targets = seeded.slice(0, accounts), senders = seeded.slice(accounts, accounts + stall.senders), bystanders = seeded.slice(accounts + stall.senders);
  const create = async (body: CreateChannelRequest) => {
    const created = await request('POST', `/api/v1/orgs/${org}/channels`, owner.token, body);
    if (created.status !== 201) throw new Error('Channel creation failed');
    return (created.json() as Channel).id;
  };
  // Members reach public Channels without a grant; as Guests they lose them (docs/spec/accounts.md).
  const revoked: string[] = new Array(channels);
  await pool([...Array(channels).keys()], MUTATION_CONCURRENCY, async i => { revoked[i] = await create({ name: `fk668-public-${i}`, visibility: 'public' }); });
  const stallChannel = await create({ name: 'fk668-stall', visibility: 'private' });
  let failures = 0;
  await pool([...targets, ...senders], MUTATION_CONCURRENCY, async member => {
    if ((await request('POST', `/api/v1/orgs/${org}/channels/${stallChannel}/members`, owner.token, { member_id: member.id })).status !== 204) failures++;
  });
  if (failures) throw new Error(`${failures} stall Channel grants failed`);
  return { request, org, owner, targets, senders, bystanders, revoked, stallChannel };
}

type Fixture = Awaited<ReturnType<typeof seedFixture>>;

function startProbes(db: Database, request: Request, org: string, token: string) {
  const session = new Session(db);
  const dbProbe: Probe[] = [], httpProbe: Probe[] = [];
  let probing = true;
  const done = Promise.all([
    (async () => { while (probing) { const start = now(); const ok = await session.run('SELECT 1;', 5_000); dbProbe.push({ at: start, ms: now() - start, ok }); await sleep(PROBE_INTERVAL_MS); } })(),
    (async () => { while (probing) { const start = now(); try { const r = await request('GET', `/api/v1/orgs/${org}/me`, token); httpProbe.push({ at: start, ms: now() - start, ok: r.status === 200, status: r.status }); } catch { httpProbe.push({ at: start, ms: now() - start, ok: false }); } await sleep(PROBE_INTERVAL_MS); } })(),
  ]);
  return { session, dbProbe, httpProbe, stop: () => { probing = false; return done; } };
}

async function changeRole(fixture: Fixture, member: { id: string }, role: ChangeRoleRequest['role']) {
  const startedAt = now();
  const r = await fixture.request('PATCH', `/api/v1/orgs/${fixture.org}/members/${member.id}/role`, fixture.owner.token, { role } satisfies ChangeRoleRequest).catch(() => ({ status: 0 }));
  return { startedAt, status: r.status, doneAt: r.status === 200 ? now() : undefined };
}

async function postStall(fixture: Fixture, stall: Stall, sends: StallSend[], volume = stall.senders * stall.messages) {
  const body = stallBody(stall.chars);
  let failures = 0;
  await Promise.all(fixture.senders.flatMap((sender, index) => Array.from({ length: messagesForSender(volume, stall.senders, index) }, async () => {
    const message: SendMessageRequest = { body, client_message_id: randomUUID() };
    const startedAt = now();
    const identity = { clientMessageId: message.client_message_id, sender: sender.id, startedAt };
    try {
      const response = await fixture.request('POST', `/api/v1/orgs/${fixture.org}/channels/${fixture.stallChannel}/messages`, sender.token, message);
      const record: StallSend = { ...identity, endedAt: now(), status: response.status };
      if (response.status !== 201) failures++;
      try {
        if (response.status === 201) {
          const id = (response.json() as Message)?.id;
          if (typeof id === 'string') record.messageId = id;
        } else {
          const error = (response.json() as ErrorBody)?.error;
          if (typeof error === 'string') record.error = error;
        }
      } catch { /* Preserve the response status when its body cannot be decoded. */ }
      sends.push(record);
    } catch (error) {
      failures++;
      const name = (error as Error)?.name;
      sends.push({ ...identity, endedAt: now(), status: 0, error: name === 'TimeoutError' ? 'timeout' : 'network' });
    }
  })));
  return failures;
}

/** Finds P: the next expected fallback pass that leaves a quiet baseline before the stall. */
async function findPass(relay: Relay) {
  const quiet = now();
  let observed: number | undefined;
  for (let i = 0; observed === undefined; i++) {
    observed = relay.statements.find(st => st.fallback && st.at >= quiet)?.at;
    if (i > 400) throw new Error('no fallback pass observed');
    await sleep(100);
  }
  let pass = observed;
  while (pass + TIMELINE.stall < now() + TIMELINE.baselineMs + 500) pass += FALLBACK_INTERVAL_MS;
  return pass;
}

async function prepare(ctx: Context, run: PlannedRun, dir: string, expected: ReturnType<typeof requirePreflight>, check: CheckPlacement) {
  const sendBuffer = ctx.setup.kind === 'measured' ? ctx.setup.identity.sendBuffer : ctx.setup.sendBuffer;
  const started = await startServer(ctx, dir, check, sendBuffer);
  const { db, relay, log, base } = started;
  const fixture = await seedFixture(db, base, started.setupToken, run, ctx.stall);
  const count = targetSockets(run.cell);
  const helper = new NativeStall(ctx.helperBinary, started.appPort, count);
  ctx.active.helper = helper;
  const proxyPorts = await startStall(() => helper.listening());
  check('helper', () => helper.pid);
  // A target can reuse a closed fixture HTTP connection's loopback port.
  const sendBufferStart = sendBuffer === undefined ? 0 : await sendBufferLogPosition(base, log);
  const sockets = await openSockets(ctx.active, fixture, run, started.appPort, proxyPorts, subscriptions => {
    const diagnostics = subscriptions.map(row => ({ ...row, upstreamPort: helper.upstreamPort(row.socket) }));
    writeFileSync(resolve(dir, 'target-subscriptions.json'), JSON.stringify(diagnostics));
  });
  const stallReadbacks = await requireReadbacks(() => helper.readbacks(), count, expected?.receiveBuffer);
  writeFileSync(resolve(dir, 'stall-readbacks.json'), JSON.stringify(stallReadbacks));
  for (let i = 0; sockets.state.bystandersReady < BYSTANDERS; i++) {
    if (i > 1200 || ctx.interrupted()) break; // floor 1 reports bystanders that never became ready
    await sleep(100);
  }
  const sendBufferEnd = sendBuffer === undefined ? log.sendBuffers.length : await sendBufferLogPosition(base, log);
  const sendBuffers = targetSendBuffers(stallReadbacks, log.sendBuffers.slice(sendBufferStart, sendBufferEnd));
  writeFileSync(resolve(dir, 'send-buffer-readbacks.json'), JSON.stringify({ requested: sendBuffer ?? null, targets: sendBuffers }));
  const effectiveSendBuffer = sendBuffer === undefined ? undefined : requireSendBuffers(sendBuffers, expected?.sendBuffer);
  const calibrationErrors: string[] = [];
  const calibrate = () => calibrateClock(base, log.clock, log.clockWall).catch(error => { calibrationErrors.push((error as Error).message); return undefined; });
  const clockStart = await calibrate();
  const helperStart = await startStall(() => helper.calibrate());
  sockets.requireTargetsOpen();
  ctx.m1?.markSampled();
  const rss: { at: number; kb: number }[] = [];
  const sampler = startRssSampler(started.server, async signal => Number((await exec('ps', ['-o', 'rss=', '-p', String(started.server.pid)], { signal })).stdout.trim()), rss);
  ctx.active.stopSampling = sampler.stop;
  const probes = startProbes(db, fixture.request, fixture.org, fixture.owner.token);
  const control = new Session(db);
  ctx.active.sessions = [probes.session, control];
  ctx.active.stopProbes = () => { void probes.stop(); };
  const pass = await findPass(relay);
  sockets.endSetup();
  return { started, fixture, helper, helperStart, stallReadbacks, effectiveSendBuffer, sockets, calibrationErrors, calibrate, clockStart, probes, control, pass, rss, sampler };
}

export async function measure(ctx: Context, run: PlannedRun, attemptId = runId(run)): Promise<HoldsRun> {
  const dir = resolve(ctx.output, attemptId); mkdirSync(dir);
  const expected = requirePreflight(ctx.setup);
  const check = recordPlacement(dir, ctx.linuxPlacement);
  check('client', () => process.pid);
  const prepared = await prepare(ctx, run, dir, expected, check);
  const { started, fixture, helper, helperStart, stallReadbacks, effectiveSendBuffer, sockets, calibrationErrors, calibrate, clockStart, probes, control, pass, rss, sampler } = prepared;
  const { relay, log } = started;
  const restoreIndex = restoreAccount(run.cell);
  const accounts: AccountMutations[] = fixture.targets.map(({ id }) => ({ memberId: id }));
  const gateErrors: string[] = [];
  const stallErrors: string[] = [];
  const stallSends: StallSend[] = [];
  const observeMs = ctx.e6ObserveMs ?? 0;
  const cancel = ctx.m1 ? new AbortController() : undefined;
  if (cancel) {
    if (ctx.interrupted()) throw new Error('Measurement interrupted');
    ctx.active.interruptExtension = () => cancel.abort(new Error('Measurement interrupted'));
  }
  const monitor = cancel && poolStopMonitor(clockStart?.wall, stop => cancel.abort(new M1PoolStopped(stop)));
  if (monitor) started.poolEvents.sample = monitor.sample;
  let pauseAck: ClockSample | undefined, resumeAck: ClockSample | undefined;
  const schedule: typeof at = cancel
    ? async (time, work) => {
      await delay(Math.max(0, time - now()), undefined, { signal: cancel.signal });
      cancel.signal.throwIfAborted();
      return work();
    }
    : at;
  const timedFixture = cancel ? { ...fixture, request: requester(started.base, cancel.signal) } : fixture;
  let snapshot: StallSnapshot = { error: 'server did not stop before the persistence snapshot' };
  const snapshotBeforeRemoval = (db: Database) => { snapshot = snapshotStallRows(db, fixture.org, fixture.stallChannel); };
  const reconcile = (e6Observation: NonNullable<HoldsRun['e6Observation']>) => reconcileStall({
    stall: ctx.stall, preflightVolume: ctx.preflightVolume, cell: run.cell, sends: stallSends,
    snapshot, targets: sockets.targets, observation: e6Observation,
  });

  const stallStep = <T>(step: string, work: Promise<T>) => work.catch(error => {
    stallErrors.push(`${step}: ${(error as Error).message}`);
    return undefined;
  });
  // [statement sent, ack]; a control has no gate, so both bounds are the nominal time.
  const gate = async (failing: boolean): Promise<[number, number]> => {
    const before = now();
    if (run.kind === 'fault' && !await control.run(`UPDATE public.fk592_control SET failing = ${failing};`)) gateErrors.push(`gate did not ${failing ? 'engage' : 'release'}`);
    const after = run.kind === 'fault' ? now() : before;
    if (!gateErrors.length && failing) monitor?.open(after);
    if (!failing) monitor?.closeAt(after + TIMELINE.holdsEndAfterRecovery);
    return [before, after];
  };
  const recoveryAt = pass + (run.kind === 'fault' ? DURATIONS[run.duration] : DURATIONS.long);
  const actions = [
    schedule(pass + TIMELINE.stall, async () => {
      const time = now();
      const targetsReady = sockets.targets.filter(t => t.subscribed).length, bystandersReady = sockets.state.bystandersReady;
      const pause = await stallStep('pause', helper.command('pause'));
      pauseAck = pause;
      const failures = pause ? await postStall(timedFixture, ctx.stall, stallSends, ctx.preflightVolume) : 0;
      return { time, pause, targetsReady, bystandersReady, failures };
    }),
    schedule(pass + TIMELINE.revoke, async () => { const time = now(); await pool([...fixture.targets.keys()], MUTATION_CONCURRENCY, async a => {
      const r = await changeRole(timedFixture, fixture.targets[a], 'guest'); Object.assign(accounts[a], { revokeStartedAt: r.startedAt, revokeStatus: r.status, revokedAt: r.doneAt });
    }); return time; }),
    (async () => { const gateOn = await schedule(pass + TIMELINE.fault, () => gate(true)); const gateOff = await schedule(recoveryAt, () => gate(false)); return { gateOn, gateOff }; })(),
    schedule(pass + TIMELINE.resume, async () => {
      resumeAck = await stallStep('resume', helper.command('resume'));
      return resumeAck;
    }),
    restoreIndex === undefined ? undefined : schedule(pass + TIMELINE.restore, async () => {
      const r = await changeRole(timedFixture, fixture.targets[restoreIndex], 'member'); Object.assign(accounts[restoreIndex], { restoreStartedAt: r.startedAt, restoreStatus: r.status, restoredAt: r.doneAt }); return r.startedAt;
    }),
  ] as const;
  try {
    const steps = await (cancel ? Promise.race([
      Promise.all(actions),
      new Promise<never>((_, reject) => cancel.signal.addEventListener('abort', () => reject(cancel.signal.reason), { once: true })),
    ]) : Promise.all(actions));
    cancel?.signal.throwIfAborted();
    const [stalled, revokeTime, { gateOn, gateOff }, resume, restore] = steps;
    const recovery = gateOff[1];
    // Wait for a metrics event emitted after the drain limit (60 s cadence).
    for (let i = 0; !log.metrics.some(m => m.at >= recovery + THRESHOLDS.drainSeconds * 1000); i++) {
      if (i > 800 || ctx.interrupted()) break;
      if (cancel) await delay(100, undefined, { signal: cancel.signal });
      else await sleep(100);
    }
    if (cancel) await delay(1_500, undefined, { signal: cancel.signal });
    else await sleep(1_500);
    cancel?.signal.throwIfAborted();
    started.poolEvents.sample = undefined;
    const end = now();
    await probes.stop();
    sockets.endScoredCloses(observeMs);
    const extension = observeMs > 0 ? new AbortController() : undefined;
    if (extension) ctx.active.interruptExtension = () => extension.abort();
    sampler.stop(); await sampler.done;
    const clockEnd = await calibrate();
    const helperEnd = await stallStep('end clock calibration', helper.calibrate());
    const scoredStreams = (freeze: boolean) => {
      const values = <T>(rows: T[]) => freeze ? rows.slice() : rows;
      return {
        closes: values(log.closes), sends: values(log.sends), holds: values(log.holds), permits: values(log.permits),
        statements: values(relay.statements), refused: values(relay.refused), dbProbe: values(probes.dbProbe),
        httpProbe: values(probes.httpProbe), pool: values(log.pool), rss: values(rss),
        metrics: log.metrics.find(m => m.at >= recovery + THRESHOLDS.drainSeconds * 1000)?.fields,
      };
    };
    ctx.active.beforeRemoveDatabase = snapshotBeforeRemoval;
    const scoredCutoffAt = now();
    sockets.freezeScoredReceipts();
    const frozen = observeMs > 0 ? scoredStreams(true) : undefined;
    let completed = false;
    if (extension && !ctx.interrupted()) {
      try {
        const maxTimerMs = 2_147_483_647;
        for (let remaining = observeMs; remaining > 0; remaining -= maxTimerMs) {
          await delay(Math.min(remaining, maxTimerMs), undefined, { signal: extension.signal });
        }
        completed = !ctx.interrupted();
      } catch (error) {
        if (!extension.signal.aborted) throw error;
      }
    }
    sockets.stop();
    const graceful = await cleanup(ctx.active);
    const stall = helper.evidence(stalled.pause, resume, helperStart, helperEnd);
    sockets.targets.forEach((target, i) => { target.stall = stall.records[i]; });
    writeFileSync(resolve(dir, 'stall-clock.json'), JSON.stringify(stall.helperClock));
    if (started.server.exitCode !== null || started.server.signalCode !== null) await started.logsClosed;
    const streams = frozen ?? scoredStreams(false);
    writeFileSync(resolve(dir, 'stall-rows.json'), JSON.stringify(snapshot));
    const e6Observation = { requestedMs: observeMs, scoredCutoffAt, completed };
    const e6PerId = reconcile(e6Observation);
    const offsetBoundsMs = clockStart && clockEnd ? encloseClockBrackets(clockStart.server, clockEnd.server) : undefined;
    const wallOffsetBoundsMs = clockStart && clockEnd ? encloseClockBrackets(clockStart.wall, clockEnd.wall) : undefined;
    const nominalRecovery = run.kind === 'fault' ? { [run.duration]: gateOff[1] } : { short: pass + DURATIONS.short, long: gateOff[1] };
    const result: HoldsRun = {
      kind: run.kind, cell: run.cell, duration: run.kind === 'fault' ? run.duration : undefined, repeat: run.repeat,
      times: { pass, stall: stalled.time, revoke: revokeTime, gateOn, gateOff, resume: stall.resumeBounds?.[0] ?? pass + TIMELINE.resume,
        resumeBoundsMs: stall.resumeBounds, resumeUnobserved: !resume, restore, end, nominalRecovery },
      setup: { bystanders: BYSTANDERS, bystandersReadyAtStall: stalled.bystandersReady, targetsReadyAtStall: stalled.targetsReady,
        calibrationErrors, stallPostFailures: stalled.failures, gateErrors, stallErrors },
      serverCloses: streams.closes, wallOffsetBoundsMs,
      revokedChannels: fixture.revoked, accounts, targets: sockets.targets, stallReadbacks, effectiveSendBuffer, notices: sockets.notices,
      bystanderNotices: sockets.state.bystanderNotices, bystanderCloses: sockets.state.bystanderCloses,
      sendTiming: offsetBoundsMs && { offsetBoundsMs, uncertaintyMs: runUncertaintyMs(offsetBoundsMs, streams.sends), records: streams.sends },
      samples: streams.holds, statements: streams.statements, refused: streams.refused,
      dbProbe: streams.dbProbe, httpProbe: streams.httpProbe, pool: streams.pool, rss: streams.rss,
      metrics: streams.metrics, permits: streams.permits, stallSends, e6Observation, e6PerId,
      ...(ctx.m1 ? {
        m1Admission: sendAdmission(ctx.m1.slot.cell, log, stallSends, wallOffsetBoundsMs), m1MalformedPermitTimes: log.malformedPermitTimes,
      } : {}),
      ...(observeMs > 0 ? { lateBystanderCloses: sockets.state.lateBystanderCloses } : {}),
      trace: readTrace(started.server.tracePath, graceful, started.arrivals),
    };
    writeFileSync(resolve(dir, 'run.json'), JSON.stringify(result));
    return result;
  } catch (error) {
    const stopped = cancel?.signal.reason;
    if (!(stopped instanceof M1PoolStopped)) {
      if (cancel) {
        cancel.abort(error);
        await Promise.allSettled([cleanup(ctx.active), ...actions]);
      }
      throw error;
    }
    const scoredCutoffAt = now();
    started.poolEvents.sample = undefined;
    sockets.stop();
    const serverCloses = log.closes.slice();
    const helperEvidence = helper.evidence(pauseAck, resumeAck, helperStart, undefined);
    sockets.targets.forEach((target, i) => { target.stall = helperEvidence.records[i]; });
    ctx.active.beforeRemoveDatabase = snapshotBeforeRemoval;
    await Promise.allSettled([cleanup(ctx.active), ...actions]);
    if (started.server.exitCode !== null || started.server.signalCode !== null) await started.logsClosed;
    writeFileSync(resolve(dir, 'stall-rows.json'), JSON.stringify(snapshot));
    const e6PerId = reconcile({ requestedMs: observeMs, scoredCutoffAt, completed: false });
    const partial = {
      stallSends, e6PerId, targets: sockets.targets, bystanderCloses: sockets.state.bystanderCloses, serverCloses,
    };
    stopped.readouts = stallReadouts(partial);
    writeFileSync(resolve(dir, 'run.json'), JSON.stringify({
      ...ctx.m1?.slot, status: 'STOPPED', stop: stopped.stop, ...partial,
    }));
    throw stopped;
  }
}
