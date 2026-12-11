import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { correctnessBlocks, judgeCorrectness, judgeTraffic, type Round } from './judge.ts';
import { operations, writeArms } from './plan.ts';
import { blockSlots, impactLanes, impactSlots, scale, steadySlots } from './workload.ts';

export function verifySmoke(out: string) {
  const row = JSON.parse(readFileSync(join(out, 'raw.jsonl'), 'utf8').trim()) as Round;
  const provenance = readFileSync(join(out, 'provenance.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const profile = scale(true);
  const measuredRestores = provenance.flatMap(entry => entry.restore?.diagnostic === false ? [entry.restore.generation] : []);
  assert.equal(measuredRestores.length, 17);
  assert.equal(new Set(measuredRestores).size, measuredRestores.length);
  assert.ok(provenance.some(entry => entry.interruption?.resources === 'removed' && entry.interruption?.scratch === 'removed'));
  for (const size of ['typical', 'maximum'] as const) for (const operation of operations) {
    const traffic = judgeTraffic(row[size]?.[operation]?.requests, blockSlots(profile, size, operation),
      {[operation]: profile.writes[size].rate});
    assert.equal(traffic.status, 'PASS', `${size} ${operation} traffic`);
  }
  assert.deepEqual(Object.keys(row.checks ?? {}).sort(), [...correctnessBlocks].sort());
  assert.deepEqual(provenance.flatMap(entry => {
    if (!/^(G1|G2)-(send|edit|delete)$/.test(entry.block)) return [];
    return entry.correctness ? [`check ${entry.block}`] : typeof entry.restoreMs === 'number' ? [`restore ${entry.block}`] : [];
  }), writeArms(operations).flatMap(({block}) => [`restore ${block}`, `check ${block}`]));
  assert.equal(judgeCorrectness(row.checks), 'PASS', JSON.stringify(row.checks));
  for (const mixed of [false, true]) {
    const arm = mixed ? row.impact?.mixed : row.impact?.baseline;
    assert.equal(judgeTraffic(arm?.requests, impactSlots(profile, mixed),
      Object.fromEntries(impactLanes(profile, mixed).map(lane => [lane.operation, lane.rate])),
      (profile.impact.warmupSeconds + profile.impact.measuredSeconds) * 1000).status, 'PASS');
    assert.ok(arm?.oom === false && arm.restarted === false);
    assert.ok(arm?.watcherError === false && arm.deliveryMs?.length && arm.appCpu?.length && arm.dbCpu?.length
      && arm.rss?.length && arm.poolCuts?.length, JSON.stringify({watcherError: arm?.watcherError, appCpu: arm?.appCpu,
      dbCpu: arm?.dbCpu, poolCuts: arm?.poolCuts?.length, raw: arm?.requests}));
  }
  assert.equal(judgeTraffic(row.steady?.requests, steadySlots(profile),
    Object.fromEntries(profile.steady.lanes.map(lane => [lane.operation, lane.rate]))).status, 'PASS');
  assert.ok(row.steady?.rss?.length && row.steady.oom === false && row.steady.restarted === false);
  for (const arms of [row.peak?.maximum, row.peak?.expansion]) {
    assert.equal(Object.keys(arms ?? {}).length, 3);
    for (const [operation, arm] of Object.entries(arms ?? {})) {
      assert.ok(arm.errorCount === 0 && typeof arm.idleAnon === 'number' && arm.oom === false && arm.restarted === false &&
        arm.ticks?.some(tick => tick.values?.length === 1),
        JSON.stringify({operation, ...arm}));
    }
  }
  for (const arm of ['mixed', 'send-only'] as const) {
    assert.equal(row.replay?.[arm]?.errors, 0);
    assert.equal(row.replay?.[arm]?.latencyMs.length, profile.replay.reads);
  }
  const diagnostic = provenance.filter(entry => entry.label === 'DIAGNOSTIC');
  assert.equal(diagnostic.length, 4);
  for (const entry of diagnostic) {
    if (entry.fullPageImages === null) assert.ok(entry.fullPageImagesReason);
    if (entry.complete) assert.ok(Array.isArray(entry.transactions.times) &&
      typeof entry.fullPageImages?.count === 'number' && Array.isArray(entry.database.autovacuum));
    else assert.ok(entry.error || entry.fullPageImagesReason);
  }
  const windows = provenance.filter(entry => entry.database);
  assert.equal(windows.filter(entry => entry.label !== 'DIAGNOSTIC').length, 6);
  for (const {database} of windows) for (const cut of [database.before, database.after]) {
    const names = cut.relations.map((relation: {name: string}) => relation.name);
    for (const relation of ['messages', 'channel_log', 'message_search_terms']) {
      assert.ok(names.includes(`public.${relation}`), `Missing diagnostic relation ${relation}`);
    }
  }
}
