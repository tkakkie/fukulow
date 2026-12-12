import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './dms-formal-config.ts';
import { checked, execute, type Executor } from './dms-formal-exec.ts';
import { baselinePatchLabel, imageIdPattern, localImageTargets, revisionLabel, ubuntuHostLabel, verifyImage, type ImagePin, type ImageTarget, type LocalImages } from './dms-formal-images.ts';
import { applyBaselinePatch, checkoutSource, reviewedPoolPatch, toolchainBases } from './dms-formal-source.ts';
import { requireStartHeadroom, type StartSpaceProbe } from './dms-formal-storage.ts';
import { localPlatform, localRunParent, ubuntuMachine } from './dms-formal-platform.ts';
import { claimUbuntuHost, requireNativeDocker } from './dms-formal-ubuntu.ts';

export function prepareBuildArgs(source: string, tag: string, target: ImageTarget) {
  return ['build', '--load', '--quiet', '--network=default', '--pull=true', '--label', `${revisionLabel}=${target.revision}`,
    ...(target.patchSha256 ? ['--label', `${baselinePatchLabel}=${target.patchSha256}`] : []),
    ...(target.ubuntuMachine ? ['--platform', 'linux/amd64', '--label', `${ubuntuHostLabel}=${target.ubuntuMachine}`] : []), '-t', tag, source];
}

export async function prepareImages(config: Config, checkout: string, exec: Executor = execute, signal?: AbortSignal, startSpace?: StartSpaceProbe, readMachine = ubuntuMachine): Promise<LocalImages> {
  if (config.target !== 'local' || !config.prepareImage) throw new Error('Image preparation requires --prepare-image with the local target');
  const patch = localImageTargets(config).baseline?.revision === config.sha ? reviewedPoolPatch(config, checkout).patch : undefined;
  requireStartHeadroom(config, startSpace);
  const platform = localPlatform(startSpace?.platform);
  const ubuntu = platform === 'linux';
  const machine = ubuntu ? readMachine() : undefined;
  const release = ubuntu ? await claimUbuntuHost(exec, checkout, 'dm-formal-prepare-' + randomUUID(), signal) : undefined;
  let scratch: string | undefined;
  const docker = (args: string[]) => checked(exec, { program: 'docker', args, timeout: 7_200_000, signal, captureStderr: true });
  const targets = localImageTargets(config, machine);
  const build = async (directory: string, role: 'candidate' | 'baseline', target: ImageTarget): Promise<ImagePin> => {
    const source = join(directory, role);
    await checkoutSource(exec, checkout, source, target.revision, true, signal);
    if (role === 'baseline' && patch !== undefined) await applyBaselinePatch(exec, source, patch, target.patchSha256, signal);
    const tag = `dm-formal-prebuilt:${randomUUID()}`;
    await docker(prepareBuildArgs(source, tag, target));
    const imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', tag]);
    if (!imageIdPattern.test(imageId)) throw new Error('Built image has no full local image ID');
    const pin = { ...target, imageId };
    await verifyImage(exec, pin, signal);
    return pin;
  };
  try {
    if (ubuntu) {
      const probe = (args: string[]) => checked(exec, { program: 'docker', args, timeout: 120_000, signal });
      requireNativeDocker(JSON.parse(await probe(['info', '--format', '{{json .}}'])));
      if (await probe(['ps', '-aq'])) throw new Error('Ubuntu requires an empty Docker container list');
    }
    scratch = mkdtempSync(join(ubuntu ? localRunParent(platform, config.output) : tmpdir(), 'dm-formal-prepare-'));
    const candidate = await build(scratch, 'candidate', targets.candidate);
    const baseline = targets.baseline ? await build(scratch, 'baseline', targets.baseline) : undefined;
    if (config.scenario === 'pool-overhead') {
      // BuildKit's cache does not make these images available to the offline toolchain probes.
      for (const { pin } of toolchainBases(readFileSync(join(scratch, 'candidate/Dockerfile'), 'utf8'))) await docker(['pull', pin.replace(/:[^/:@]+@/, '@')]);
    }
    return { candidate, ...(baseline ? { baseline } : {}) };
  } finally {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
    finally { release?.(); }
  }
}
