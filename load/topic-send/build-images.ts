import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPinned } from '../harness-core/host.ts';
import { command, docker } from '../slice5/stack.ts';
import { k6Base, k6Label, sourceDigests, timingLabel, verifyPins, type Pins } from './pins.ts';

function build(includes758: boolean) {
  const root = command('git', ['rev-parse', '--show-toplevel']);
  const git = (args: string[]) => command('git', ['-C', root, ...args]);
  const commit = git(['rev-parse', 'HEAD']);
  assertPinned(git, commit);
  const digests = sourceDigests(root), temporary = mkdtempSync(resolve(tmpdir(), 'topic-send-build-'));
  try {
    const base = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const anchor = 'COPY server/ server/\n';
    if (base.split(anchor).length !== 2) throw new Error('Server build stage changed; review the timing patch application');
    const recipe = resolve(temporary, 'Dockerfile');
    const patchStage = `FROM golang:1.27.3-bookworm@sha256:dc0963f32053e4bc451d24d87e3892d42d01021b61f093e98eb95c0352bb84b0 AS topic-send-source
WORKDIR /patched
COPY server/ server/
COPY load/topic-send/timing.patch /tmp/topic-send.patch
RUN git apply --whitespace=error /tmp/topic-send.patch
`;
    writeFileSync(recipe, patchStage + base.replace(anchor, 'COPY --from=topic-send-source /patched/server/ server/\n'));
    const rev = `org.opencontainers.image.revision=${commit}`;
    const image = (name: string, options: string[], context: string) => {
      const idFile = resolve(temporary, name);
      docker('build', '--iidfile', idFile, ...options, context);
      return readFileSync(idFile, 'utf8').trim();
    };
    const plain = image('plain', ['--label', rev], root);
    const timed = image('timed', ['-f', recipe, '--label', rev, '--label', `${timingLabel}=${digests.patch}`], root);
    const k6 = image('k6', ['-f', resolve(root, 'load/topic-send/k6.Dockerfile'), '--build-arg', `K6_IMAGE=${k6Base}`,
      '--build-arg', `REVISION=${commit}`, '--build-arg', `K6_PATCH_DIGEST=${digests.k6Patch}`,
      '--label', `${k6Label}=${digests.k6Patch}`], resolve(root, 'load'));
    const pins: Pins = { commit, includes758, ...digests, timed, plain, k6 };
    verifyPins(pins, root, git, args => docker(...args));
    return pins;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...rest] = process.argv.slice(2);
  if (rest.length || !['--includes-758', '--before-758'].includes(flag))
    throw new Error('Usage: build-images.ts (--includes-758 | --before-758)');
  console.log(JSON.stringify(build(flag === '--includes-758'), null, 2));
}
