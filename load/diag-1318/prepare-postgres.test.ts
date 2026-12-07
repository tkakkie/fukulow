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
import { snapshotIdentity } from '../search-engines/d3r/snapshot.ts';
import { sendChannels } from './fixture.ts';
import { checkZonePlacement } from './geometry.ts';
import { capture, readGeometry, restoreData, verifyRestored } from './physical-fixture.ts';
import { churnId, prepareData, zones } from './prepare.ts';
import { qualify } from './qualify.ts';
import { ownership } from './ownership.ts';
import { assertRestoredCluster, createStack, template } from './stack.ts';

const image = process.env.STAGE_W_LOCAL_APP;
test('small PG18 W1 restores through real migrations, sends, and preserves three zones through a backup and clone', {skip: !image}, async () => {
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
    prepared.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;`);
    const probe = join(out, 'probe');
    mkdirSync(probe);
    const search = await qualify(prepared, probe, signal, fixture, geometry, () => {});
    const manifest = await capture(out, prepared, owner, fixture, image!, fixture.commit, geometry, search, signal);
    await owner.close();

    owner = ownership(claim);
    const restored = await createStack(owner, out, image!, () => {}, 0, signal, false, []);
    verifyRestored(restored, manifest, () => {});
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
