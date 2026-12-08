import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { harnessSha, imageId, ubuntuDocker } from '../first-paint-1487/image-environment.ts';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { docker, root } from '../first-paint-1487/docker.ts';
import { withLocalLock } from './local.ts';
import { isUbuntuHostBusy } from '../reactions-629/ubuntu-claim.ts';
import { isDeepStrictEqual } from 'node:util';

export const revision = 'a9b947b8a29a61cb66d3108cbc978451c090cd30';
export const patchHash = '7dbbd02e870844f12b37b548f33954de62b78ee14819efbd4193d9c8e0454432';
export const measurementLabel = 'io.fukulow.measurement-only=edit-delete-287';
export const ubuntuPostgres = 'postgres:18.7@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328';
const revisionLabel = `org.opencontainers.image.revision=${revision}`;
const patchLabel = `io.fukulow.patch-sha256=${patchHash}`;
const patchPath = new URL('./enable-writes.patch', import.meta.url);
const git = (...args: string[]) => execFileSync('git', ['--no-lazy-fetch', ...args], {cwd: root});
const exec = promisify(execFile);

export function checkPatch(bytes: Buffer) {
  if (sha256(bytes) !== patchHash) throw new Error('Edit/Delete measurement patch SHA-256 mismatch');
}

export type Pins = {
  harness: string; revision: string; patchHash: string; app: string; platform: string; smoke: boolean;
};

export function verifyImage(pins: Pins) {
  if (!imageId.test(pins.app) || pins.revision !== revision || pins.patchHash !== patchHash) throw new Error('Invalid image pins');
  const format = '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "io.fukulow.measurement-only"}} ' +
    '{{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "io.fukulow.patch-sha256"}}';
  if (docker(['image', 'inspect', '--format', format, pins.app]) !==
      `${pins.app} ${pins.platform} edit-delete-287 ${revision} ${patchHash}`) throw new Error('Measurement image identity mismatch');
}

export type MeasurementPins = Pins & {db: string; ubuntuPostgres: string};

export function readMeasurementPins(file: string, prior?: MeasurementPins) {
  const pins = JSON.parse(readFileSync(file, 'utf8')) as MeasurementPins;
  if (!pins || pins.smoke !== false || pins.platform !== 'linux/amd64' || pins.harness !== harnessSha() ||
    pins.ubuntuPostgres !== ubuntuPostgres || !imageId.test(pins.db) || (prior && !isDeepStrictEqual(prior, pins))) {
    throw new Error('Measurement pins mismatch');
  }
  verifyImage(pins);
  if (docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', ubuntuPostgres]) !==
    `${pins.db} linux/amd64`) throw new Error('PostgreSQL image identity mismatch');
  return pins;
}

export async function buildImage(scratch: string, smoke: boolean, signal: AbortSignal): Promise<Pins> {
  const patch = readFileSync(patchPath);
  checkPatch(patch);
  const source = join(scratch, 'source'), archive = join(scratch, 'source.tar');
  if (!outsideCheckout(source, root)) throw new Error('Expected scratch work outside checkout');
  mkdirSync(source);
  const harness = harnessSha(!smoke);
  const platform = smoke && process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  const patchCopy = join(scratch, 'enable-writes.patch');
  writeFileSync(patchCopy, patch, {flag: 'wx'});
  signal.throwIfAborted();
  git('archive', '--output', archive, revision);
  await exec('tar', ['-xf', archive, '-C', source], {signal});
  await exec('git', ['apply', '--check', patchCopy], {cwd: source, signal});
  await exec('git', ['apply', patchCopy], {cwd: source, signal});
  const iid = join(scratch, 'image-id');
  await exec('docker', ['build', '--platform', platform, '--target', 'release', '--iidfile', iid,
    '--label', measurementLabel, '--label', revisionLabel, '--label', patchLabel, source],
  {signal, maxBuffer: 16 * 1024 ** 2, env: {...process.env, DOCKER_BUILDKIT: '1'}});
  const pins = {harness, revision, patchHash, app: readFileSync(iid, 'utf8').trim(), platform, smoke};
  verifyImage(pins);
  return pins;
}

if (import.meta.main) {
  const [command, output, hostBusy, ...extra] = process.argv.slice(2);
  if (command !== '--build' || !output || !hostBusy || extra.length) {
    throw new Error('Usage: pins.ts --build <new pins.json> <HOST-BUSY>');
  }
  if (!outsideCheckout(resolve(output), root)) throw new Error('Image pins must be stored outside the checkout');
  if (lstatSync(output, {throwIfNoEntry: false})) throw new Error('Image pins already exist');
  ubuntuDocker();
  if (!isUbuntuHostBusy(resolve(hostBusy))) throw new Error('Expected the Ubuntu runs/HOST-BUSY');
  await withLocalLock(resolve(hostBusy), async (scratch, signal) => {
    const app = await buildImage(scratch, false, signal);
    await exec('docker', ['pull', '--platform', app.platform, ubuntuPostgres], {signal});
    const db = docker(['image', 'inspect', '--format', '{{.Id}}', ubuntuPostgres]);
    if (!imageId.test(db)) throw new Error('Invalid PostgreSQL image identity');
    writeFileSync(output, JSON.stringify({...app, db, ubuntuPostgres}, null, 2) + '\n', {flag: 'wx'});
  });
}
