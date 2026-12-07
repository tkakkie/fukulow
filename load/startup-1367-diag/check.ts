import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { arms, config, endpoints, plan, rehearsalCell, requestPath, routes } from './plan.ts';
import { c7Bound } from './aggregate.ts';

export const kit = fileURLToPath(new URL('.', import.meta.url));
export const root = resolve(kit, '../..');
export const runs = resolve(root, '../../..', 'runs');
export const foreignGuard = resolve(runs, 'chain-955-mac/ab955.ts');
export const proxyFiles = ['fault', 'tls', 'upstream'].map((name) => `first-paint-startup-${name}.ts`);
export const gitFile = (path: string) => execFileSync('git', ['show', `${config.rehearsal}:${path}`], { cwd: root });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function check() {
  assert.equal(process.versions.node, config.node);
  assert.equal(hash(readFileSync(resolve(root, 'load/hot-plans/seed.sql'))), config.seedHash);
  assert.equal(hash(gitFile('load/hot-plans/seed.sql')), config.seedHash);
  const compose = gitFile('compose.yml').toString();
  for (const image of [config.postgres, config.caddy]) assert.ok(compose.includes(`image: ${image}`));
  for (const file of ['compose.yml', 'deploy/Caddyfile', 'deploy/init-db-roles.sh', 'deploy/db-role-settings.sql',
    'deploy/db-roles.sql', 'deploy/db-grants.sql']) {
    assert.deepEqual(readFileSync(resolve(root, file)), gitFile(file), `Rehearsal input changed: ${file}`);
  }
  for (const file of proxyFiles) assert.ok(gitFile(`web/scripts/${file}`).length > 0);
  const override = readFileSync(resolve(kit, 'compose.yml'), 'utf8');
  assert.equal(override.match(/^    image: \$\{DIAG_IMAGE:\?\}$/gm)?.length, 2);
  for (const port of [8080, 443]) assert.ok(override.includes(`"127.0.0.1::${port}"`));
  const aPrimeBuild = readFileSync(resolve(runs, 'chain-1367-mac-reh/wait.log'), 'utf8');
  assert.ok(aPrimeBuild.includes(`Aprime ${config.images.Aprime.digest} ${config.images.Aprime.source}`));
  const directory = resolve(runs, 'chain-1367-mac-reh/rehearsal');
  const summary = JSON.parse(readFileSync(resolve(directory, 'summary.json'), 'utf8')) as Array<{
    id: string; proxyUpstreamMs: { combinedP50: number; stagedP50: number; bound: number } | null;
  }>;
  for (const arm of arms) {
    const pin = config.images[arm];
    assert.match(pin.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(execFileSync('git', ['cat-file', '-t', pin.source], { cwd: root, encoding: 'utf8' }).trim(), 'commit');
    for (const route of routes) {
      for (const profile of ['unthrottled', 'throttled']) {
        const dir = `${arm === 'A' ? arm : 'A′'}-F0-${route}-${profile}`;
        const report = JSON.parse(readFileSync(resolve(directory, dir, 'results.json'), 'utf8'));
        assert.equal(report.imageDigest, pin.digest);
        assert.equal(report.sourceSha, pin.source);
        if (arm === 'Aprime') {
          const recorded = summary.find((row) => row.id === dir)?.proxyUpstreamMs;
          const planned = rehearsalCell(route, profile === 'throttled' ? 'paced' : 'fast');
          assert.equal(recorded?.combinedP50, planned.a, dir);
          assert.equal(recorded?.stagedP50, planned.aprime, dir);
          assert.equal(recorded?.bound, c7Bound(planned.a), dir);
        }
        const [cell] = Object.values(report.rawCells) as Array<Array<{ requests: Array<{ url: string }> }>>;
        assert.equal(cell.length, 5);
        const expected = endpoints(arm).map((endpoint) => requestPath(route, endpoint)).sort();
        for (const sample of cell) {
          assert.deepEqual(sample.requests.map(({ url }) => {
            const parsed = new URL(url);
            return parsed.pathname + parsed.search;
          }).sort(), expected, dir);
        }
      }
    }
  }
  assert.ok(Number.isInteger(config.seed) && config.seed >= 0 && config.seed <= 0xffffffff);
  for (const count of [config.warmups, config.samples, config.dbSamples, config.bytesPerSecond]) {
    assert.ok(Number.isInteger(count) && count > 0);
  }
  for (const [drain, count] of [['fast', 36], ['paced', 28]] as const) {
    const cases = plan(drain);
    assert.equal(cases.length, count);
    assert.equal(new Set(cases.map((row) => JSON.stringify(row))).size, count);
  }
  assert.equal(hash(readFileSync(foreignGuard)), config.foreignHash);
  const { findForeign } = await import(foreignGuard) as { findForeign: (comm: string, args: string, pid: number) => string[] };
  assert.deepEqual(findForeign('42 1 /bin/cargo', '42 1 cargo build', 43), ['cargo (pid 42)']);
  return findForeign;
}
