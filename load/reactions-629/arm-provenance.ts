import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command, docker } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';

const sha = /^[a-f0-9]{40}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const executable = '/usr/local/bin/fukulow-server';

type Build = Readonly<{ commit: string; image: string; binarySha256: string }>;
type Running = Readonly<{ id: string; image: string; startedAt: string; running: boolean }>;
const builds = new WeakSet<Build>();

function expectedCommit(arm: Arm, candidate: string) {
  if (!sha.test(candidate) || candidate === config.replay.arms.B) throw new Error('Record a full candidate SHA distinct from B');
  return arm === 'B' ? config.replay.arms.B : candidate;
}

// The build receipt binds a Git object to the image ID returned by Docker and the shipped executable.
export function buildReplayArm(arm: Arm, candidate: string, repository = process.cwd(), ubuntu = false): Build {
  const commit = expectedCommit(arm, candidate);
  const local = [...(ubuntu ? ['--no-lazy-fetch'] : []), '-C', repository];
  if (command('git', [...local, 'rev-parse', '--verify', commit + '^{commit}']) !== commit) {
    throw new Error('Replay build commit did not resolve exactly');
  }
  const directory = mkdtempSync(join(tmpdir(), 'reactions-629-build-'));
  try {
    const archive = join(directory, 'source.tar');
    const source = join(directory, 'source');
    const iid = join(directory, 'iid');
    const binary = join(directory, 'server');
    mkdirSync(source);
    command('git', [...local, 'archive', '--format=tar', '--output=' + archive, commit]);
    command('tar', ['-xf', archive, '-C', source]);
    docker('build', ...(ubuntu ? ['--platform', 'linux/amd64'] : []), '--iidfile', iid, source);
    const image = readFileSync(iid, 'utf8').trim();
    if (!imageId.test(image)) throw new Error('Replay build did not yield an immutable image ID');

    const container = docker('create', image);
    try {
      docker('cp', container + ':' + executable, binary);
      const build = Object.freeze({ commit, image, binarySha256: createHash('sha256').update(readFileSync(binary)).digest('hex') });
      builds.add(build);
      return build;
    } finally {
      docker('rm', container);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const inspect = (container: string): Running => JSON.parse(docker(
  'container', 'inspect', '--format',
  '{"id":{{json .Id}},"image":{{json .Image}},"startedAt":{{json .State.StartedAt}},"running":{{json .State.Running}}}', container,
));

export function verifyReplayArm(
  arm: Arm, candidate: string, build: Build, container: string,
  runtime = { inspect, executableHash: (id: string) => docker('exec', id, 'sha256sum', '/proc/1/exe').split(/\s+/)[0] },
) {
  const commit = expectedCommit(arm, candidate);
  if (!builds.has(build) || build.commit !== commit) {
    throw new Error(`Invalid build provenance for arm ${arm}: expected ${commit}`);
  }
  const before = runtime.inspect(container);
  if (!before.running || before.image !== build.image || !/^[a-f0-9]{64}$/.test(before.id) || !before.startedAt) {
    throw new Error(`Running image does not match arm ${arm} build`);
  }
  const binarySha256 = runtime.executableHash(before.id);
  const after = runtime.inspect(container);
  if (!after.running || after.id !== before.id || after.image !== before.image ||
      after.startedAt !== before.startedAt || binarySha256 !== build.binarySha256) {
    throw new Error(`Running executable does not match arm ${arm} build`);
  }
  return { arm, commit, ...(arm === 'B' && { base: config.replay.base }),
    image: before.image, container: before.id, startedAt: before.startedAt, binarySha256 };
}
