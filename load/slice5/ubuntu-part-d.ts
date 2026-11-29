import { accessSync, constants, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { partD } from './config.ts';
import type { RunChild } from './child.ts';
import { runPlacedClient, type VerifyPlacement } from './ubuntu-placement.ts';
import { docker } from './stack.ts';

const workspace = '/slice5-source';
const executableFile = (source: string) => join(source, 'slice5-part-d-executable');
const rustImage = (source: string) => {
  const image = /^FROM (rust:\S+@sha256:[a-f0-9]{64}) AS rust-base$/m.exec(readFileSync(join(source, 'Dockerfile'), 'utf8'))?.[1];
  if (!image) throw new Error('Missing pinned Rust build image for Part D');
  return image;
};
const user = () => ['--user', `${process.getuid!()}:${process.getgid!()}`];

export async function buildUbuntuPartD(source: string, run: RunChild) {
  const build = await run('docker', ['run', '--rm', ...user(), '-e', 'CARGO_HOME=/tmp/cargo', '-v', `${source}:${workspace}`, '-w', workspace,
    rustImage(source), 'cargo', 'test', '--locked', '--release', '-p', 'fukulow-server', '--lib', '--no-run', '--message-format=json'], { timeoutMs: 3600_000 });
  return build;
}

export function saveUbuntuPartDBinary(source: string, stdout: string) {
  const binaries = stdout.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    .filter(row => row.reason === 'compiler-artifact' && row.profile?.test === true && row.target?.name === 'fukulow_server' && typeof row.executable === 'string');
  if (binaries.length !== 1) throw new Error('Expected one Part D libtest binary');
  const path = relative(workspace, binaries[0].executable);
  if (!path.startsWith('target/') || isAbsolute(path)) throw new Error('Unexpected Part D executable path');
  writeFileSync(executableFile(source), path + '\n');
}

export function checkUbuntuPartDBinary(source: string) {
  const path = readFileSync(executableFile(source), 'utf8').trim();
  if (!/^target\/release\/deps\/fukulow_server-[a-f0-9]+$/.test(path)) throw new Error('Invalid Part D executable path');
  accessSync(join(source, path), constants.X_OK);
  const image = rustImage(source);
  docker('image', 'inspect', '--format', '{{.Id}}', image);
  return { path, image };
}

export function runUbuntuPartDBinary(o: { source: string; dir: string; name: string; env: NodeJS.ProcessEnv; run: RunChild; verify: VerifyPlacement; onOutput?: (s: string) => void }) {
  const { path, image } = checkUbuntuPartDBinary(o.source);
  const env = ['DATABASE_URL', 'MEASURE_TOPICS'].flatMap(k => o.env[k] === undefined ? [] : ['-e', `${k}=${o.env[k]}`]);
  return runPlacedClient({ ...o, image, timeoutMs: 30 * 60_000,
    options: [...user(), '--network', 'host', '-v', `${o.source}:${workspace}:ro`, '-w', workspace, ...env],
    argv: [`${workspace}/${path}`, partD.target, '--ignored', '--nocapture'] });
}
