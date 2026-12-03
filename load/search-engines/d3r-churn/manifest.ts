import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../bench.ts';
import { manifestFile as leakManifest } from '../d3r-leak/manifest.ts';
import { manifestFile as d3rManifest } from '../d3r/manifest.ts';
import { readSource, sources } from '../d3r/path.ts';
import { hash } from '../manifest.ts';
import { appSettings, base, full, k6Reference, queries, sampleSeconds, sessionOverrides, sourceCommit } from './design.ts';
import { fixtureSourceFiles, roleFiles } from './fixture-inputs.ts';
import { editTermsPath } from './model.ts';
import { postgres } from './postgres-settings.ts';

// Rehearsal 10 changes only MODEL Edit term maintenance.
export const manifestFile = 'load/search-engines/manifest-d3r-churn-v31.json';
const editTermsBlob = 'f51a9780b316117bd5d3c6253a1500243895b29b';
const directory = 'load/search-engines/d3r-churn';
const buildInputs = ['Dockerfile', '.dockerignore', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml',
  'about.toml', 'deny.toml', 'LICENSE-MIT', 'LICENSE-APACHE', 'scripts/third-party-notices.ts',
  ...roleFiles];
// Resolve the checkout from this file so `npm --prefix load test` and the repository root agree.
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
export const git = (...args: string[]) => command('git', ['-C', checkout, ...args]);

function sourceFiles() {
  const files = new Set([...buildInputs, d3rManifest, leakManifest, ...base.sourceHashes.map(source => source.path),
    ...fixtureSourceFiles, ...Object.values(sources), editTermsPath,
    'server/tests/auth.rs', 'server/src/main.rs', 'server/src/database.rs', 'Makefile',
    'load/search-m1.ts', 'load/dms-storage.ts', 'load/throughput.ts',
    ...readdirSync(resolve(checkout, directory)).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts')).map(file => `${directory}/${file}`)]);
  // Include the direct and transitive local imports of the reused helpers and k6 script.
  for (const file of files) {
    if (!file.startsWith('load/') || !file.endsWith('.ts')) continue;
    for (const [, path] of readSource(file).matchAll(/^\s*(?:import|export)\b[\s\S]*?\bfrom ['"](\.[^'"]+\.ts)['"]/gm)) {
      files.add(relative(checkout, resolve(checkout, dirname(file), path)));
    }
  }
  return [...files].sort();
}

export function snapshot() {
  return {version: 31, experiment: '#689 item 4c Phase A', sourceCommit, node: base.node,
    postgres: {image: base.image, ...postgres}, sessionOverrides, appSettings, k6: k6Reference,
    generator: base.generator, phases: full, sampleSeconds, queries,
    migrations: base.migrations, sourceHashes: sourceFiles().map(path => ({path, sha256: hash(readSource(path))}))};
}

export function loadManifest(text = readSource(manifestFile)) {
  const doc = JSON.parse(text) as {sha256: string; frozen: ReturnType<typeof snapshot>};
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)), 'Phase A manifest content hash mismatch');
  assert.deepEqual(doc.frozen, snapshot(), 'Phase A manifest or source hashes differ from checkout');
  assert.equal(process.version, `v${doc.frozen.node}`, 'Use frozen Node version');
  assert.equal(queries.length, 23, 'Accepted 1M query set changed');
  const generator = 'load/search-engines/seed.ts';
  assert.equal(hash(readSource(generator)), base.sourceHashes.find(source => source.path === generator)?.sha256,
    'Phase A must use the exact d3r v31 generator');
  return {...doc, fileHash: hash(text)};
}

export function verifyProduct() {
  // The app image is built separately at sourceCommit. The shared Search inputs
  // and manifests used by this checkout must match that tree.
  const paths = [...roleFiles, ...base.migrations, ...Object.values(sources), d3rManifest, leakManifest];
  assert.equal(git('diff', '--name-only', sourceCommit, '--', ...paths), '', 'Live product inputs or Search manifests differ from the pinned commit');
  // The MODEL Edit uses the separately pinned product SQL added after the app image's commit.
  assert.equal(git('hash-object', '--no-filters', '--', editTermsPath), editTermsBlob,
    'MODEL Edit term SQL differs from the pinned product blob');
  const migrations = git('ls-tree', '-r', '--name-only', sourceCommit, 'server/migrations').split('\n').filter(path => path.endsWith('.sql'));
  assert.deepEqual(migrations, base.migrations, 'Pinned product migration list differs from d3r v31');
  assert.ok(readSource('Makefile').includes(`K6_IMAGE := ${k6Reference}\n`), 'W1 k6 image pin differs from M1/S1');
}
