import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { literal } from '../search-engines/seed.ts';
import { docker } from '../slice5/stack.ts';
import { writeBodies } from './bodies.ts';
import { anchorFingerprints, checkSearchEvidence, lookupDefinition, termProfile } from './comparability.ts';
import { type fixtureInput } from './fixture.ts';
import type { Geometry } from './geometry.ts';
import { zones } from './prepare.ts';
import { onClone } from './window.ts';

export async function qualify(stack: Parameters<typeof onClone>[0]['stack'], dir: string, signal: AbortSignal,
  fixture: Awaited<ReturnType<typeof fixtureInput>>, geometry: Geometry, save: (evidence: unknown) => void) {
  const {organization, small, size, commit} = fixture;
  return onClone({stack, dir, arm: 'D0', organization, geometry, small, walBudget: 0, signal,
    reserve: small ? 0 : undefined, settle: false}, async (app, sql, _database, token, channels) => {
    const index = lookupDefinition(sql);
    const lookupBytes = Number(sql(`SELECT pg_relation_size(to_regclass('public.message_search_terms_lookup'));`));
    save({index, lookupBytes});
    const anchors = small ? {} : anchorFingerprints(sql, fixture, commit);
    const {churnLast} = zones(size);
    save({index, lookupBytes, anchors});
    const stageSTail = termProfile(sql, `SELECT i AS message_id, term
      FROM generate_series(${churnLast + 1}, ${churnLast + size.churnBatchSize}) i
      CROSS JOIN LATERAL fukulow_search_terms(repro_body(5000000 + i)) term`);
    // Preparation verified that the clone's nonvisible pages start at geometry.visible.
    const tail = termProfile(sql, `SELECT t.message_id, t.term FROM message_search_terms t
      WHERE t.ctid >= '(${geometry.visible},0)'::tid`);
    save({index, lookupBytes, anchors, tail, stageSTail});
    const {file} = await writeBodies(dir, small ? 1 : 1_000);
    const bodies: string[] = JSON.parse(readFileSync(file, 'utf8'));
    const address = docker('port', app, '8080/tcp');
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const ids: string[] = [];
    for (const [i, body] of bodies.entries()) {
      const id = randomUUID();
      ids.push(id);
      const response = await fetch(`http://${address}/api/v1/orgs/${organization}/channels/${channels[i % channels.length]}/messages`, {
        method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
        body: JSON.stringify({client_message_id: id, body}), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      assert.equal(response.status, 201, 'app-path Send failed');
      await response.body?.cancel();
    }
    const sent = `SELECT id, body FROM messages WHERE organization_id='${organization}' AND client_message_id IN (${ids.map(literal).join(',')})`;
    const visibility = "NOT (pg_visibility_map('public.message_search_terms'::regclass, (t.ctid::text::point)[0]::bigint)).all_visible";
    const appTerms = termProfile(sql, `SELECT t.message_id, t.term FROM message_search_terms t JOIN (${sent}) m ON m.id=t.message_id
      WHERE t.organization_id='${organization}' AND t.ctid >= '(${geometry.heapPages - 1},0)'::tid AND ${visibility}`);
    const oracle = termProfile(sql, `SELECT m.id AS message_id, term FROM (${sent}) m CROSS JOIN LATERAL fukulow_search_terms(m.body) term`);
    const evidence = {index, anchors, tail, stageSTail, app: appTerms};
    save({...evidence, lookupBytes, oracle});
    assert.equal(oracle.messages, bodies.length, 'app Send population drift');
    assert.deepEqual(appTerms, oracle, 'app term writer, nonvisible pages and SQL oracle differ');
    checkSearchEvidence(evidence, small);
    return evidence;
  });
}
