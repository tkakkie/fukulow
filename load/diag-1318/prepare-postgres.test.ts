import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readW1Case } from '../diag-621/w1-fixture/case.ts';
import { buildSteps, fixtureSize } from '../diag-621/w1-fixture/build.ts';
import { anchorFingerprints } from './comparability.ts';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { launcherClaim } from '../slice5/ubuntu-options.ts';
import { snapshotFile, snapshotIdentity, stageSnapshot } from '../search-engines/d3r/snapshot.ts';
import { sendChannels } from './fixture.ts';
import { startingState } from './fixture-state.ts';
import { checkZonePlacement, geometrySql } from './geometry.ts';
import { capture, readGeometry, restoreData, verifyRestored } from './physical-fixture.ts';
import { churnId, prepareData, zones } from './prepare.ts';
import { qualify } from './qualify.ts';
import { ownership } from './ownership.ts';
import { assertRestoredCluster, createStack, template } from './stack.ts';
import { measure, onClone } from './window.ts';

const image = process.env.STAGE_W_LOCAL_APP;
test('small PG18 W1 restores through real migrations, sends, and preserves three zones through a backup and clone', {skip: !image}, async t => {
  const out = mkdtempSync(join(tmpdir(), 'stage-w-sql-'));
  const job = 'small-' + randomUUID();
  const marker = join(out, 'HOST-BUSY');
  writeFileSync(marker, formatHostBusy('test', [job], new Date(), job), {flag: 'wx'});
  Object.assign(process.env, {FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: job});
  const claim = () => { launcherClaim(process.env); };
  const signal = AbortSignal.timeout(240_000);
  let owner = ownership(claim);
  try {
    const source = await createStack(owner, undefined, image!, () => {}, 0, signal, true, []);
    await source.migrate();
    const sql = (query: string) => source.sql(template, query);
    const size = fixtureSize('small');
    const sourcePg: Parameters<(ReturnType<typeof buildSteps>)[number][1]>[0] = {
      psql: async (query, options) => sql(Object.entries(options?.variables ?? {})
        .map(([k, v]) => `\\set ${k} ${v}\n`).join('') + query),
      createAppRole: async () => assert.fail(), dump: async () => assert.fail(),
    };
    for (const [, run] of buildSteps(size).slice(1)) await run(sourcePg);
    const dump = join(out, 'fixture.dump');
    const rawDump = execFileSync('docker', ['exec', source.db, 'pg_dump', '-U', 'fukulow', '-d', template, '-Fc'],
      {maxBuffer: 64 * 1024 * 1024});
    writeFileSync(dump, rawDump);
    const organization = '00000000-0000-4000-8000-000000000001';
    const commit = execFileSync('docker', ['image', 'inspect', '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}', image!], {encoding: 'utf8'}).trim();
    const fixture = {organization, dump, commit, sha256: (await snapshotIdentity(dump)).sha256,
      bytes: source.bytes, size, messages: Number(sql('SELECT count(*) FROM messages')),
      terms: Number(sql('SELECT count(*) FROM message_search_terms')), small: true, channels: (await readW1Case(sourcePg)).channels};
    const searchIdentity = (run: (q: string) => string) => run(`SELECT md5(string_agg(
      (organization_id, channel_id, id, created_at, body, deleted)::text, '' ORDER BY created_at DESC, id DESC)) FROM messages;`);
    const identity = searchIdentity(sql);
    const deletedTerms = (run: (q: string) => string) => run(`SELECT jsonb_build_array(
      (SELECT count(*) FROM messages WHERE deleted AND id < '${churnId(1)}' AND body NOT LIKE 'tie%'),
      (SELECT count(*) FROM message_search_terms t JOIN messages m ON (m.organization_id, m.id) = (t.organization_id, t.message_id)
        WHERE m.deleted AND m.body NOT LIKE 'tie%'),
      (SELECT count(*) FROM message_search_terms t JOIN messages m ON (m.organization_id, m.id) = (t.organization_id, t.message_id)
        WHERE m.deleted AND m.body LIKE 'tie%'));`);
    const deleted = JSON.parse(deletedTerms(sql));
    assert.deepEqual(deleted.slice(0, 2), [20, 0]);
    assert.ok(deleted[2] > 0);
    const ties = sql("SELECT string_agg(quote_literal(id), ',') FROM messages WHERE seq > 100000;");
    await owner.close();

    owner = ownership(claim);
    const prepared = await createStack(owner, undefined, image!, () => {}, 0, signal, true, []);
    await prepared.migrate();
    await restoreData(prepared.db, dump, owner, signal);
    const prep = (query: string) => prepared.sql(template, query);
    assert.throws(() => sendChannels(prep, organization), /Channel history/);
    prepareData(prep, fixture, () => {});
    assert.equal(searchIdentity(prep), identity);
    assert.deepEqual(JSON.parse(deletedTerms(prep)), deleted);
    assert.equal(prep(`SELECT count(*) FROM message_counts_check('${organization}')`), '0');
    const channels = sendChannels(prep, organization);
    const anchors = anchorFingerprints(prep, fixture, commit);
    assert.deepEqual(Object.keys(anchors), ['T1-224-V1', 'T4a-224-V1', 'L1-224-V1']);
    assert.ok(Object.values(anchors).every(counter => counter.selection > 0));
    const geometry = readGeometry(prepared, template, true, () => {});
    checkZonePlacement(prep, geometry, () => {});
    const {middleFirst, tailFirst, churnLast} = zones(size);
    assert.equal(prep(`SELECT count(*) FROM (
      SELECT t.ctid, lag(t.ctid) OVER (ORDER BY CASE
        WHEN m.id IN (${ties}) THEN 3
        WHEN m.id >= '${churnId(tailFirst)}' AND m.id <= '${churnId(churnLast)}' THEN 3
        WHEN m.id >= '${churnId(middleFirst)}' AND m.id < '${churnId(tailFirst)}' THEN 2
        ELSE 1 END,
        t.created_at, t.message_id, t.organization_id, t.term COLLATE pg_catalog."C") AS previous
      FROM message_search_terms t JOIN messages m
        ON (m.organization_id, m.id) = (t.organization_id, t.message_id)
    ) ordered WHERE ctid <= previous;`), '0');
    const {fingerprint: state} = startingState(prep, organization);
    prepared.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;`);
    const probe = join(out, 'probe');
    mkdirSync(probe);
    const search = await qualify(prepared, probe, signal, fixture, geometry, state, () => {});
    const manifest = await capture(out, prepared, owner, fixture, image!, fixture.commit, geometry, search, state, signal);
    await owner.close();

    owner = ownership(claim);
    const staging = join(out, 'staging');
    mkdirSync(staging);
    await stageSnapshot(join(out, snapshotFile), manifest.snapshot, staging);
    const restored = await createStack(owner, staging, image!, () => {}, 0, signal, false, []);
    rmSync(join(staging, snapshotFile));
    verifyRestored(restored, manifest, () => {});
    const first = channels[0];
    await t.test('trial restore rejects Message, Channel, Unread and Search index drift', () => {
      const corruptions = [
        [`SET session_replication_role=replica; UPDATE messages SET body=body || 'x' WHERE channel_id='${first}';`, /starting state/],
        [`UPDATE channels SET name=name || 'x' WHERE id='${first}';`, /starting state/],
        [`DELETE FROM channel_read_positions WHERE channel_id='${first}';`, /starting state/],
        [`UPDATE message_append_counts SET appended=appended+1 WHERE channel_id='${first}';`, /Unread totals/],
        [`ALTER INDEX message_search_terms_lookup RENAME TO moved_lookup;`, /Search lookup/],
        [`DELETE FROM message_search_terms WHERE ctid='(${geometry.visible},1)';`, /Search tail/],
      ] as const;
      for (const [corrupt, error] of corruptions) {
        assert.throws(() => verifyRestored({...restored, sql: (db, query) => {
          // Each connection sees only the injected change, leaving the next case pristine.
          return restored.sql(db, `BEGIN; ${corrupt} ${query};\nROLLBACK;`);
        }}, manifest, () => {}), error);
        assert.equal(restored.admin(`SELECT datallowconn FROM pg_database WHERE datname='${template}';`), 'f');
      }
    });
    const cloneOptions = {signal, walBudget: 0};
    for (const [dimension, corrupt, error] of [
      ['Message', `SET session_replication_role=replica; UPDATE messages SET body=body || 'x' WHERE channel_id='${first}';`, /starting state/],
      ['Channel', `UPDATE channels SET name=name || 'x' WHERE id='${first}';`, /starting state/],
      ['Unread', `UPDATE message_append_counts SET appended=appended+1 WHERE channel_id='${first}';`, /Unread totals/],
      ['Search', `DELETE FROM message_search_terms WHERE ctid='(${geometry.visible},1)';`, /Search tail/],
    ] as const) {
      await t.test(`measurement drops a clone with ${dimension} drift before setup or app start`, async () => {
        const dir = join(out, dimension);
        mkdirSync(dir);
        let database = '';
        const setup: string[] = [];
        const stack = {...restored,
          clone(name: string) {
            restored.clone(name, 0, 0);
            database = name;
            restored.sql(name, corrupt);
          },
          sql(db: string, query: string) {
            if (/INSERT INTO accounts|ALTER TABLE .*message_search_terms/i.test(query)) setup.push('setup SQL');
            return restored.sql(db, query);
          },
          async startApp() {
            setup.push('app start');
            throw new Error('unexpected app start');
          },
        };
        const opt = {...cloneOptions, stack, dir, manifest, resources: owner, verify: () => {}, requireIdle: () => {},
          bodies: '', window: {arm: 'D0', rate: 50, repeat: 1} as const, duration: 1};
        try { await assert.rejects(measure(opt), error); }
        finally {
          assert.match(database, /^stage_w_[a-f0-9]{32}$/);
          assert.equal(restored.admin(`SELECT EXISTS (SELECT FROM pg_database WHERE datname='${database}');`), 'f');
        }
        assert.deepEqual(setup, []);
      });
    }
    await t.test('a matching measurement clone keeps inserts, reltuples and VM geometry through verification', async () => {
      const dir = join(out, 'matching');
      mkdirSync(dir);
      const vm = `SELECT md5(string_agg(concat(blkno, ':', all_visible, ':', all_frozen), ',' ORDER BY blkno))
        FROM pg_visibility_map('message_search_terms');`;
      let before: string[] = [];
      let checkpointed = false;
      const stack = {...restored,
        clone(db: string) {
          restored.clone(db, 0, 0);
          before = [restored.sql(db, geometrySql), restored.sql(db, vm)];
        },
        admin(query: string) {
          const result = restored.admin(query);
          if (/^CHECKPOINT;$/i.test(query)) checkpointed = true;
          return result;
        },
      };
      const database = await onClone({...cloneOptions, stack, dir, arm: 'D0', fixture: {...manifest, kind: 'measurement'}}, async (_app, sql, db) => {
        const baseline = JSON.parse(before[0]);
        assert.deepEqual({...JSON.parse(sql(geometrySql)), freezeAge: baseline.freezeAge}, baseline);
        assert.equal(sql(vm), before[1]);
        assert.ok(checkpointed, 'the clone must checkpoint before exposure');
        return db;
      });
      assert.equal(restored.admin(`SELECT EXISTS (SELECT FROM pg_database WHERE datname='${database}');`), 'f');
    });
    restored.retainWal();
    assert.throws(() => assertRestoredCluster(restored.admin), /slots or stale settings/);
    restored.releaseWal();
    restored.admin("ALTER ROLE fukulow_app SET statement_timeout='3s';");
    assert.throws(() => assertRestoredCluster(restored.admin), /slots or stale settings/);
    restored.admin("ALTER ROLE fukulow_app RESET statement_timeout;");
    assertRestoredCluster(restored.admin);
    const clone = 'stage_w_' + randomUUID().replaceAll('-', '');
    restored.clone(clone, 0, 0);
    readGeometry(restored, clone, true, () => {}, geometry);
    const run = (query: string) => restored.sql(clone, query);
    const channel = channels[0];
    await t.test('a W1 Member with no reads sees the next Send as Unread', () => {
      const reader = '00000000-0000-4000-8000-00000000044d';
      const sender = '00000000-0000-4000-8000-00000000044e';
      const counts = readFileSync(new URL('../../server/src/messages/unread/counts.rs', import.meta.url), 'utf8')
        .split('const LIST_COUNTS_SQL: &str = r#"')[1].split('"#;')[0];
      const unread = `PREPARE list_counts(uuid, uuid, bigint, uuid[]) AS ${counts};
        EXECUTE list_counts('${organization}', '${reader}', 0, ARRAY['${channel}']::uuid[]);`;
      const read = (result: string) => result.split('|')[5];
      assert.equal(read(run(unread)), '0');
      assert.equal(read(run(`BEGIN;
        WITH next AS (UPDATE channel_message_sequences SET seq=seq+1 WHERE organization_id='${organization}' AND channel_id='${channel}' RETURNING seq)
        INSERT INTO messages(organization_id,id,channel_id,seq,sender,client_message_id,body,version,send_digest)
          SELECT '${organization}',gen_random_uuid(),'${channel}',seq,'${sender}',gen_random_uuid(),'test',seq,sha256('test'::bytea) FROM next;
        ${unread}
        ROLLBACK;`)), '1');
    });
    await t.test('the clone gate rejects a noncontiguous VM with matching aggregate geometry', () => {
      run(`UPDATE message_search_terms SET term=term WHERE ctid='(0,1)';
        ANALYZE message_search_terms;`);
      const drifted = JSON.parse(run(geometrySql));
      assert.ok(Number(run(`SELECT count(*) FROM pg_visibility_map('message_search_terms')
        WHERE all_visible <> (blkno < ${drifted.visible}) OR all_frozen <> (blkno < ${drifted.frozen});`)) > 0);
      assert.throws(() => readGeometry(restored, clone, true, () => {}, drifted), /outside the registered/);
    });
    run(`UPDATE channel_message_sequences SET seq=seq+1 WHERE organization_id='${organization}' AND channel_id='${channel}';`);
    assert.throws(() => sendChannels(run, organization), /Channel history/);
    run(`INSERT INTO channel_log (organization_id, channel_id, event_seq, kind, message_id, sender, operation_id, destination_topic_id)
      SELECT m.organization_id, m.channel_id, a.seq, 'move', m.id, m.sender, gen_random_uuid(), gen_random_uuid()
      FROM messages m JOIN channel_message_sequences a USING (organization_id, channel_id)
      WHERE m.organization_id='${organization}' AND m.channel_id='${channel}' LIMIT 1;`);
    assert.equal(sendChannels(run, organization).length, 200);
    run(`UPDATE channel_log SET event_seq=event_seq-1 WHERE organization_id='${organization}' AND channel_id='${channel}';`);
    assert.throws(() => sendChannels(run, organization), /Channel history/);
    run(`UPDATE message_append_counts SET appended=appended+1 WHERE organization_id='${organization}' AND channel_id='${channel}';`);
    assert.notEqual(run(`SELECT count(*) FROM message_counts_check('${organization}')`), '0');
    restored.drop(clone);
  } finally {
    await owner.close();
    rmSync(out, {recursive: true, force: true});
  }
});
