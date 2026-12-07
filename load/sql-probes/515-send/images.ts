import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunChild } from '../../slice5/child.ts';
import { postgresImage } from '../../slice5/part-d.ts';
import { command, docker } from '../../slice5/stack.ts';
import { arms, classification, probeRevisions, rustArms, u2Harness, type ProbeArm } from './config.ts';

const patches = {
  A: fileURLToPath(new URL('./patch-A.diff', import.meta.url)),
  B: fileURLToPath(new URL('./patch-B.diff', import.meta.url)),
  S: fileURLToPath(new URL('./patch-S.diff', import.meta.url)),
  R: fileURLToPath(new URL('./patch-R.diff', import.meta.url)),
};
const checkout = fileURLToPath(new URL('../../../', import.meta.url));

export function patchFor(revision: string) {
  const arm = (['A', ...rustArms] as const).find(arm => probeRevisions[arm] === revision);
  if (!arm) throw new Error(`Unknown #515 send probe revision ${revision}`);
  return patches[arm];
}

function archive(source: string, revision: string, paths: string[]) {
  const tar = join(source, 'source.tar');
  command('git', ['-C', checkout, 'archive', `--output=${tar}`, revision, ...paths]);
  try { command('tar', ['-xf', tar, '-C', source]); }
  finally { rmSync(tar); }
}

export function applyPatch(source: string, revision: string, checkOnly: boolean) {
  const patch = patchFor(revision);
  const apply = (args: string[]) => execFileSync('git', ['apply', ...args, patch], { cwd: source, stdio: 'pipe' });
  apply(['--check', ...(patch === patches.S || patch === patches.R ? ['--whitespace=error'] : [])]);
  if (!checkOnly) apply([]);
}

export async function withArchive<T>(revision: string, paths: string[], action: (source: string) => T | Promise<T>) {
  const source = mkdtempSync(join(tmpdir(), '515-send-'));
  try {
    archive(source, revision, paths);
    return await action(source);
  } finally { rmSync(source, { recursive: true, force: true }); }
}

async function checkArmPatches(selected: readonly ProbeArm[]) {
  for (const arm of selected) {
    const revision = probeRevisions[arm];
    await withArchive(revision, ['server/src/messages.rs', 'server/src/messages'],
      source => applyPatch(source, revision, true));
  }
}

export const checkPatches = () => checkArmPatches(arms);
export const checkRustPatches = () => checkArmPatches(rustArms);
export const checkWalPatch = () => checkArmPatches(['R']);

export function imageSpec(arm: ProbeArm) {
  const revision = probeRevisions[arm];
  const patchHash = createHash('sha256').update(readFileSync(patchFor(revision))).digest('hex');
  const labels = { 'org.opencontainers.image.revision': revision, 'io.fukulow.515-send.patch-sha256': patchHash,
    'io.fukulow.515-send.classification': classification };
  return { revision, patchHash, labels, tag: `fukulow-515-send:${revision.slice(0, 12)}-${patchHash.slice(0, 12)}` };
}

export function inspectProbeImage(spec: ReturnType<typeof imageSpec>) {
  let inspection: string;
  try { inspection = docker('image', 'inspect', '--format', '{{json .}}', spec.tag); }
  catch { throw new Error(`Missing probe image ${spec.tag}. Run --build before launching the probes.`); }
  const { Id: id, Config: { Labels: labels } } = JSON.parse(inspection);
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || Object.entries(spec.labels).some(([key, value]) => labels?.[key] !== value))
    throw new Error(`Probe image labels differ for ${spec.tag}`);
  return id as string;
}

export function pinnedK6() {
  const makefile = command('git', ['-C', checkout, 'show', `${u2Harness}:Makefile`]);
  const image = /^K6_IMAGE := (grafana\/k6:\S+@sha256:[a-f0-9]{64})$/m.exec(makefile)?.[1];
  if (!image) throw new Error('Pinned U2 k6 image is unavailable');
  return image;
}

export async function buildImages(run: RunChild, selected: readonly ProbeArm[] = arms) {
  await checkArmPatches(selected);
  const databases = new Set<string>();
  for (const arm of selected) {
    const spec = imageSpec(arm);
    await withArchive(spec.revision, [], async source => {
      applyPatch(source, spec.revision, false);
      console.log(`${classification} building ${arm} ${spec.revision}`);
      const result = await run('docker', ['build', ...Object.entries(spec.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
        '-t', spec.tag, source], { timeoutMs: 3_600_000 });
      if (result.code !== 0 || result.timedOut) throw new Error(`Probe image build failed for ${arm}\n${result.stderr}`);
      inspectProbeImage(spec);
      databases.add(postgresImage(source));
    });
  }
  for (const image of [...databases, pinnedK6()]) docker('pull', image);
}

export async function withPinnedStacks<T>(selected: readonly ProbeArm[],
  action: (sourceFor: (arm: ProbeArm) => string) => T | Promise<T>) {
  const paths = ['load/compose.yml', 'deploy'];
  const sources = new Map<ProbeArm, string>();
  const collect = (index: number): T | Promise<T> => {
    const arm = selected[index];
    if (!arm) return action(arm => {
      const source = sources.get(arm);
      if (!source) throw new Error(`Missing pinned stack source for ${arm}`);
      return source;
    });
    return withArchive(probeRevisions[arm], paths, source => {
      sources.set(arm, source);
      return collect(index + 1);
    });
  };
  return collect(0);
}
