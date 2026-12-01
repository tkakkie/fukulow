// #530: manual 512-subscription watermark admission burst. Opens every socket first (bounded handshake
// concurrency), waits at a barrier long enough for one server aggregate, then sends every subscribe frame at
// once and records each socket's first outcome. Never retries; no capacity threshold or pass/fail claim.
// Run through load/record.ts (`make load-subscriptions`); attribution of 1011 Closes happens there.
import { fail } from 'k6';
import http from 'k6/http';
import type { Options } from 'k6/options';
import { setTimeout } from 'k6/timers';
import { WebSocket } from 'k6/websockets';
import type { ClientMessage, ServerEvent } from '../web/src/api-schema.d.ts';
import { organizationPath } from './compat.ts';
import { isActivityNotice } from './events.ts';
import { baseUrl, params, requireStatus, revoke, seed, type Setup } from './seed.ts';
import { sessionLayout } from './session-layout.ts';
import { summaryForReport } from './summary.ts';
import { accountChannelPairs, placements, subscriptionConfig } from './subscriptions-plan.ts';
import type { SocketRecord } from './subscriptions-outcomes.ts';

const config = subscriptionConfig(__ENV);
const plan = placements(config);
// seed() provisions channels * subscribers socket slots; the plan uses the first config.sockets of them.
const subscribers = Math.ceil(config.sockets / config.channels);
const layout = sessionLayout(config.channels * subscribers, config.socketsPerAccount, config.socketsPerAccount, 1);
const pairs = accountChannelPairs(plan, config.socketsPerAccount);
// Room for record.ts to snapshot SQL and cgroup CPU at each measurement marker.
const markerPauseMs = 2500;
const handshakeWorstSeconds = Math.ceil(config.sockets / config.handshakeConcurrency) * config.outcomeTimeoutSeconds;

export const options: Options = {
  scenarios: {
    burst: { executor: 'shared-iterations', vus: 1, iterations: 1, gracefulStop: '0s',
      maxDuration: `${handshakeWorstSeconds + config.barrierHoldSeconds + config.outcomeTimeoutSeconds + 2 * markerPauseMs / 1000 + 30}s` },
  },
  setupTimeout: `${layout.sessionsToProvision * 10 + config.channels * 5 + pairs.length + 25}s`,
  teardownTimeout: `${layout.sessionsToProvision * 5 + 10}s`,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  // Harness integrity only: the iteration ran. Capacity outcomes never fail the run.
  thresholds: { iterations: ['count==1'] },
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function setup(): Setup {
  const data = seed({ channels: config.channels, subscribers, socketsPerSession: config.socketsPerAccount,
    socketsPerAccount: config.socketsPerAccount, publishMembers: 1, visibility: 'public', legacy: false });
  // seed() proves access for its own contiguous layout; prove it for this plan's Account/Channel pairs.
  for (const [account, channel] of pairs) {
    requireStatus(http.get(`${baseUrl}${organizationPath(data.organizationId, false)}/channels/${data.channelIds[channel]}/messages?limit=1`,
      params('channel_access', data.tokens[layout.socketTokenIndex(account * config.socketsPerAccount)])), 200, 'channel_access');
  }
  console.log('LOAD_SETUP_COMPLETE ' + JSON.stringify({ sessions: data.tokens.length, accounts: layout.accounts, pairs: pairs.length }));
  return data;
}

export default async function (data: Setup): Promise<void> {
  const url = `${baseUrl.replace(/^http/, 'ws')}${organizationPath(data.organizationId, false)}/ws`;
  const records: SocketRecord[] = plan.map(({ channel, group }) => ({ channel, group, upgrade: 'timeout', handshakeMs: null,
    upgradeCode: null, sentAt: null, outcome: 'not_sent', code: null, latencyMs: null, closedAfterSubscribed: null }));
  const sockets: (WebSocket | undefined)[] = [];
  let inFlight = 0;
  let resolved = 0;
  let unexpectedEvents = 0;
  let burstStarted = false;
  let windowOpen = true;

  const settle = (record: SocketRecord, outcome: SocketRecord['outcome'], code: SocketRecord['code']) => {
    if (record.outcome !== 'incomplete' || !windowOpen) return;
    record.outcome = outcome;
    record.code = code;
    record.latencyMs = Date.now() - record.sentAt!;
    resolved++;
  };

  function open(index: number): void {
    const record = records[index];
    const started = Date.now();
    let opened = false;
    let handshakeDone = false;
    const finishHandshake = () => { if (!handshakeDone) { handshakeDone = true; inFlight--; } };
    inFlight++;
    const socket = new WebSocket(url, null, { headers: { Authorization: `Bearer ${data.tokens[layout.socketTokenIndex(index)]}` },
      tags: { name: 'subscribe' } });
    sockets[index] = socket;
    // Never retried: a slow upgrade is recorded as a timeout and closed.
    setTimeout(() => { if (!handshakeDone) { finishHandshake(); socket.close(); } }, config.outcomeTimeoutSeconds * 1000);
    socket.onopen = () => {
      if (handshakeDone) return;
      opened = true;
      record.upgrade = 'opened';
      record.handshakeMs = Date.now() - started;
      finishHandshake();
    };
    socket.onmessage = (frame) => {
      let event: ServerEvent;
      try { event = JSON.parse(String(frame?.data)) as ServerEvent; } catch { unexpectedEvents++; return; }
      if (isActivityNotice(event)) return;
      if (event.type === 'subscribed' && event.channel_id === data.channelIds[record.channel]) settle(record, 'subscribed', null);
      else if (event.type === 'error') settle(record, 'error', event.code);
      else unexpectedEvents++;
    };
    // k6 supplies CloseEvent.code; @types/k6 currently declares a zero-argument handler.
    socket.onclose = (event?: { code: number }) => {
      const code = event?.code ?? 1006;
      if (!opened) {
        if (!handshakeDone) { record.upgrade = 'failed'; record.upgradeCode = code; finishHandshake(); }
        return;
      }
      if (!burstStarted) { record.code = code; return; } // closed at the barrier: stays not_sent
      if (record.outcome === 'subscribed' && windowOpen) record.closedAfterSubscribed ??= code;
      else settle(record, 'close', code);
    };
  }

  try {
    for (let index = 0; index < plan.length; index++) {
      while (inFlight >= config.handshakeConcurrency) await pause(5);
      open(index);
    }
    while (inFlight > 0) await pause(5);
    const barrierAt = Date.now();
    const opened = records.filter(r => r.upgrade === 'opened' && r.code === null).length;
    console.log('LOAD_SUBSCRIPTION_BARRIER ' + JSON.stringify({ barrierAt, opened, sockets: plan.length }));
    await pause(config.barrierHoldSeconds * 1000);
    console.log('LOAD_MEASUREMENT_START');
    await pause(markerPauseMs);
    const burst = records.flatMap((record, index) => record.upgrade === 'opened' && record.code === null ? [index] : []);
    burstStarted = true;
    for (const index of burst) records[index].outcome = 'incomplete';
    const burstStartAt = Date.now();
    for (const index of burst) {
      const body: ClientMessage = { type: 'subscribe', channel_id: data.channelIds[records[index].channel], after_seq: 0 };
      records[index].sentAt = Date.now();
      sockets[index]!.send(JSON.stringify(body));
    }
    const deadline = burstStartAt + config.outcomeTimeoutSeconds * 1000;
    while (resolved < burst.length && Date.now() < deadline) await pause(5);
    windowOpen = false;
    const settledAt = Date.now();
    console.log('LOAD_MEASUREMENT_END');
    await pause(markerPauseMs);
    console.log('LOAD_SUBSCRIPTIONS ' + JSON.stringify({ config, barrierAt, burstStartAt, settledAt,
      timedOut: resolved < burst.length, unexpectedEvents, records }));
  } catch (error) {
    fail(`Subscription burst harness error: ${String(error)}`);
  } finally {
    // record.ts reads this as the end of the client evidence window.
    console.log('LOAD_PROGRESS ' + JSON.stringify({ resolved, sockets: plan.length }));
    for (const socket of sockets) socket?.close();
  }
}

export const teardown = revoke;

export function handleSummary(data: unknown): Record<string, string> {
  return { stdout: 'LOAD_SUMMARY ' + JSON.stringify(summaryForReport(data)) + '\n' };
}
