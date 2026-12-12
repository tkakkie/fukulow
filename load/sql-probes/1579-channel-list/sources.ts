import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, cpSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { command, docker } from '../../slice5/stack.ts';
import type { Options } from './options.ts';

export const repo = realpathSync(fileURLToPath(new URL('../../..', import.meta.url)));
const git = (...args: string[]) => command('git', ['-C', repo, ...args]);
const revisionLabel = 'org.opencontainers.image.revision';
const defaultProbe = '1579';
const loadLabel = (probe: string) => 'io.fukulow.' + probe + '.load-sha256';
const requiredCandidate = 'c73f143117dc706d40aa7dc6f8ac048543ae2455';
export const nodeImage = 'node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5';

export function checkRunsDir(dir: string) {
  if (!outsideCheckout(dir, repo)) throw new Error('--runs-dir must be outside the checkout');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function archive(target: string, sha: string, ...paths: string[]) {
  mkdirSync(target);
  const tar = target + '.tar';
  const fd = openSync(tar, 'wx', 0o600);
  try {
    execFileSync('git', ['-C', repo, 'archive', sha, ...paths], { stdio: ['ignore', fd, 'pipe'] });
    command('tar', ['-xf', tar, '-C', target]);
  } finally {
    closeSync(fd);
    rmSync(tar);
  }
}

export function archiveRuntime(target: string, sha: string) {
  archive(target, sha, 'deploy');
  // The PostgreSQL image reads these bind mounts as its own UID on native Docker.
  chmodSync(join(target, 'deploy/init-db-roles.sh'), 0o755);
  for (const name of ['db-roles.sql', 'db-role-settings.sql', 'db-grants.sql'])
    chmodSync(join(target, 'deploy', name), 0o644);
}

function entries(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? entries(root, path) : [relative(root, path)];
  });
}

function digest(root: string, paths = entries(root)) {
  const hash = createHash('sha256');
  for (const path of paths.sort()) {
    const entry = join(root, path), stat = lstatSync(entry);
    const bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(entry)) : readFileSync(entry);
    hash.update(JSON.stringify([path, stat.isSymbolicLink(), Boolean(stat.mode & 0o111), bytes.length]));
    hash.update(bytes);
  }
  return hash.digest('hex');
}

function localLoad(target: string) {
  const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'load').split('\0').filter(Boolean);
  for (const path of new Set(paths)) {
    const source = join(repo, path), dest = join(target, path);
    let stat;
    try { stat = lstatSync(source); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    mkdirSync(dirname(dest), { recursive: true });
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), dest);
    else copyFileSync(source, dest);
  }
}

export type SourceOptions = Pick<Options, 'base' | 'candidate' | 'harness'>;
export function prepareSources(o: SourceOptions, scratch: string, build: boolean, probe = defaultProbe) {
  if (git('merge-base', o.candidate, 'origin/main') !== o.base) throw new Error('Base is not the current merge-base of candidate and origin/main');
  if (probe === defaultProbe && git('merge-base', o.candidate, requiredCandidate) !== requiredCandidate) throw new Error('Candidate must contain c73f1431');
  const harness = join(scratch, 'harness');
  if (o.harness) {
    if (git('rev-parse', 'HEAD') !== o.harness || git('status', '--porcelain', '--untracked-files=all', '--', 'load'))
      throw new Error('Run from a checkout with the pinned harness SHA and clean load/');
    archive(harness, o.harness, 'load');
  } else localLoad(harness);
  const load = join(harness, 'load'), loadSha256 = digest(load);
  if (o.harness && digest(join(repo, 'load'), entries(load)) !== loadSha256)
    throw new Error('Checkout load/ bytes differ from the pinned archive');
  const stage = (sha: string, arm: string) => {
    const source = join(scratch, arm);
    if (build) {
      archive(source, sha);
      renameSync(join(source, 'load'), join(scratch, arm + '-original-load'));
    } else archiveRuntime(source, sha);
    cpSync(load, join(source, 'load'), { recursive: true, verbatimSymlinks: true });
    const armLoadSha256 = digest(join(source, 'load'));
    if (armLoadSha256 !== loadSha256) throw new Error(arm + ' load/ differs from the harness snapshot');
    const tag = 'fukulow-' + probe + ':' + sha + '-' + loadSha256.slice(0, 16);
    return { sha, source, tag, loadSha256: armLoadSha256,
      serverTree: git('rev-parse', sha + ':server'), migrationTree: git('rev-parse', sha + ':server/migrations') };
  };
  const arms = { base: stage(o.base, 'base'), candidate: stage(o.candidate, 'candidate') };
  const pgImage = /^  db:\n    image: (\S+)/m.exec(readFileSync(join(load, 'compose.yml'), 'utf8'))?.[1];
  if (!pgImage || !pgImage.includes('@sha256:')) throw new Error('Pinned PostgreSQL image missing in load/compose.yml');
  return { arms, pgImage, loadSha256, harness: o.harness ?? git('rev-parse', 'HEAD'), workingTree: !o.harness };
}

export function imageId(tag: string) {
  try { return docker('image', 'inspect', '--format', '{{.Id}}', tag); }
  catch { throw new Error('Local image unavailable: ' + tag); }
}

export function appImage(arm: ReturnType<typeof prepareSources>['arms']['base'], probe = defaultProbe) {
  let inspect: string;
  try { inspect = docker('image', 'inspect', '--format', '[{{json .Id}},{{json .Config.Labels}}]', arm.tag); }
  catch { throw new Error('Build the local image first: ' + arm.tag); }
  const [id, labels] = JSON.parse(inspect);
  if (labels?.[revisionLabel] !== arm.sha || labels?.[loadLabel(probe)] !== arm.loadSha256)
    throw new Error('Image ' + arm.tag + ' revision or load label differs from its source');
  return { id: id as string, revision: labels[revisionLabel] as string };
}

export function buildImages(sources: ReturnType<typeof prepareSources>, smoke: boolean, probe = defaultProbe) {
  for (const arm of Object.values(sources.arms)) {
    execFileSync('docker', ['build', '--target', 'release', '--tag', arm.tag,
      '--label', revisionLabel + '=' + arm.sha, '--label', loadLabel(probe) + '=' + arm.loadSha256, arm.source], { stdio: 'inherit' });
    console.log(arm.sha + ' ' + appImage(arm, probe).id);
  }
  for (const image of [sources.pgImage, ...(smoke ? [] : [nodeImage])]) {
    try { imageId(image); } catch { execFileSync('docker', ['pull', image], { stdio: 'inherit' }); }
  }
}
