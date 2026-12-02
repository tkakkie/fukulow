import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionLayout } from './session-layout.ts';
import { accountChannelPairs, concentratedSockets, placements, subscriptionConfig } from './subscriptions-plan.ts';

test('defaults are the proposal: 512 sockets, 32 Channels, 4 popular, half concentrated, the 32-socket Account cap', () => {
  assert.deepEqual(subscriptionConfig({}), { sockets: 512, channels: 32, popularChannels: 4, concentratedPercent: 50,
    handshakeConcurrency: 32, outcomeTimeoutSeconds: 30, barrierHoldSeconds: 65, socketsPerAccount: 32 });
});

test('settings are validated, and 0% concentration is allowed', () => {
  assert.equal(subscriptionConfig({ CONCENTRATED_PERCENT: '0' }).concentratedPercent, 0);
  assert.throws(() => subscriptionConfig({ CONCENTRATED_PERCENT: '101' }), /CONCENTRATED_PERCENT/);
  assert.throws(() => subscriptionConfig({ CHANNELS: '8', POPULAR_CHANNELS: '9' }), /POPULAR_CHANNELS/);
  assert.throws(() => subscriptionConfig({ SOCKETS_PER_ACCOUNT: '33' }), /SOCKETS_PER_ACCOUNT/);
  assert.throws(() => subscriptionConfig({ SUBSCRIPTION_SOCKETS: '0' }), /SUBSCRIPTION_SOCKETS/);
  assert.throws(() => subscriptionConfig({ HANDSHAKE_CONCURRENCY: '1.5' }), /HANDSHAKE_CONCURRENCY/);
});

test('half the default sockets go round-robin to the popular Channels, interleaved with the spread half', () => {
  const plan = placements(subscriptionConfig({}));
  const concentrated = plan.filter(p => p.group === 'concentrated');
  assert.equal(concentrated.length, 256);
  assert.equal(concentratedSockets({ sockets: 512, concentratedPercent: 50 }), 256);
  for (let channel = 0; channel < 4; channel++) assert.equal(concentrated.filter(p => p.channel === channel).length, 64);
  const spread = plan.filter(p => p.group === 'spread');
  for (let channel = 0; channel < 32; channel++) assert.equal(spread.filter(p => p.channel === channel).length, 8);
  // Every 32-socket Account range holds both groups.
  for (let account = 0; account < 16; account++) {
    assert.equal(plan.slice(account * 32, account * 32 + 32).filter(p => p.group === 'concentrated').length, 16);
  }
});

test('extreme concentrations place every socket in one group', () => {
  assert.ok(placements(subscriptionConfig({ CONCENTRATED_PERCENT: '0' })).every(p => p.group === 'spread'));
  assert.ok(placements(subscriptionConfig({ CONCENTRATED_PERCENT: '100' })).every(p => p.group === 'concentrated' && p.channel < 4));
});

test('the seeded layout gives each Account at most the socket cap and the plan names each Account/Channel pair once', () => {
  const config = subscriptionConfig({});
  const layout = sessionLayout(config.channels * Math.ceil(config.sockets / config.channels), 32, 32, 1);
  assert.equal(layout.accounts, 16);
  const perToken = new Map<number, number>();
  for (let socket = 0; socket < config.sockets; socket++) {
    const token = layout.socketTokenIndex(socket);
    perToken.set(token, (perToken.get(token) ?? 0) + 1);
  }
  assert.ok([...perToken.values()].every(n => n === 32));
  const pairs = accountChannelPairs(placements(config), 32);
  assert.equal(new Set(pairs.map(p => p.join(':'))).size, pairs.length);
  assert.ok(pairs.every(([account]) => account < 16));
});

test('the default popular Channel count never exceeds the configured Channels', () => {
  assert.equal(subscriptionConfig({ CHANNELS: '2' }).popularChannels, 2);
  assert.equal(subscriptionConfig({}).popularChannels, 4);
});
