import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, cpSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { assertPinned } from '../harness-core/host.ts';
import { harnessHashes } from '../harness-core/provenance.ts';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { imageId } from '../first-paint-1487/image-environment.ts';
import { appCommit, plan, seed } from './plan.ts';
import { archive, command, git, root } from './process.ts';
import { instrument, prepareBot } from './instrument.ts';

const appTag = 'fukulow-notify-413:0527dbf2';
const observerTag = 'fukulow-notify-413:observer-0527dbf2';
const revisionLabel = 'org.opencontainers.image.revision';
const file = (name: string) => readFileSync(join(import.meta.dirname, name), 'utf8');
const hashes = (dir: string) => harnessHashes(readdirSync(dir, { recursive: true, encoding: 'utf8' })
  .filter(path => statSync(join(dir, path)).isFile()).sort(), dir);
const docker = (...args: string[]) => command('docker', args, { timeout: 90 * 60_000 }).trim();

export function verifyImage(id: string) {
  if (!imageId.test(id) || docker('image', 'inspect', '--format', `{{.Id}} {{index .Config.Labels "${revisionLabel}"}}`, id) !== `${id} ${appCommit}`) {
    throw new Error('Pinned app image identity or revision does not match #413');
  }
}

export function readKit(dir: string) {
  const pin = JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as {
    harness: string; commit: string; image: string; writer: string; fixtureSeed: string; formalPlan: unknown; observer: Record<string, string>; runtime: Record<string, string>;
  };
  assertPinned(args => git(...args), pin.harness);
  if (pin.commit !== appCommit || pin.fixtureSeed !== seed || JSON.stringify(pin.formalPlan) !== JSON.stringify(plan('formal')) ||
      pin.writer !== sha256(readFileSync(join(dir, 'writer'))) ||
      JSON.stringify(pin.observer) !== JSON.stringify(hashes(join(dir, 'observer'))) ||
      JSON.stringify(pin.runtime) !== JSON.stringify(hashes(join(dir, 'runtime')))) throw new Error('Kit pin mismatch');
  verifyImage(pin.image);
  return pin;
}

export function prepare(dir: string) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !dir || !isAbsolute(dir) || !relative(root, dir).startsWith('..')) {
    throw new Error('Prepare on the approved Ubuntu build host with a new absolute directory outside the checkout');
  }
  const harness = git('rev-parse', 'HEAD');
  assertPinned(args => git(...args), harness);
  mkdirSync(dir, { mode: 0o700 });
  const source = join(dir, 'source');
  mkdirSync(source);
  archive(appCommit, source);
  const runtime = join(dir, 'runtime');
  mkdirSync(runtime);
  cpSync(join(source, 'compose.yml'), join(runtime, 'compose.yml'));
  cpSync(join(source, 'deploy'), join(runtime, 'deploy'), { recursive: true });
  const compose = readFileSync(join(runtime, 'compose.yml'), 'utf8');
  for (const service of ['postgres', 'caddy']) {
    const reference = new RegExp(`^    image: (${service}:[^\\s]+@sha256:[a-f0-9]{64})$`, 'm').exec(compose)?.[1];
    if (!reference) throw new Error(`Missing production image pin for ${service}`);
    docker('pull', reference);
  }
  docker('build', '--target', 'release', '--label', `${revisionLabel}=${appCommit}`, '-t', appTag, source);
  const image = docker('image', 'inspect', '--format', '{{.Id}}', appTag);
  verifyImage(image);

  // Export an observed SPA and the native writer separately. Neither is baked into the release image.
  instrument(source);
  prepareBot(source, file('writer-main.rs'), file('writer-workload.rs'));
  command('cargo', ['build', '--release', '--locked', '-p', 'fukulow-load-bot'], { cwd: source, timeout: 30 * 60_000 });
  cpSync(join(source, 'target/release/fukulow-load-bot'), join(dir, 'writer'));
  const buildFile = join(source, 'Dockerfile.notify413');
  writeFileSync(buildFile, readFileSync(join(source, 'Dockerfile'), 'utf8') + `
FROM scratch AS notification-kit
COPY --from=web /app/web/dist /observer
`);
  docker('build', '--target', 'notification-kit', '--output', `type=local,dest=${dir}`, '-f', buildFile, '-t', observerTag, source);
  writeFileSync(join(dir, 'pins.json'), JSON.stringify({ harness, commit: appCommit, image, fixtureSeed: seed, formalPlan: plan('formal'), writer: sha256(readFileSync(join(dir, 'writer'))),
    observer: hashes(join(dir, 'observer')), runtime: hashes(runtime) }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

if (import.meta.main) {
  const [dir, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Usage: kit.ts <absolute-new-kit>');
  prepare(dir);
}
