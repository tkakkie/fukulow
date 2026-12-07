import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './dms-formal-config.ts';
import { checked, execute, type Executor } from './dms-formal-exec.ts';
import { baselinePatchLabel, imageIdPattern, localImageTargets, revisionLabel, verifyImage, type ImagePin, type ImageTarget, type LocalImages } from './dms-formal-images.ts';
import { applyBaselinePatch, checkoutSource, toolchainBases } from './dms-formal-source.ts';
import { requireStartHeadroom, type StartSpaceProbe } from './dms-formal-storage.ts';

export function prepareBuildArgs(source: string, tag: string, target: ImageTarget) {
  return ['build', '--load', '--quiet', '--network=default', '--pull=true', '--label', `${revisionLabel}=${target.revision}`,
    ...(target.patchSha256 ? ['--label', `${baselinePatchLabel}=${target.patchSha256}`] : []), '-t', tag, source];
}

export async function prepareImages(config: Config, checkout: string, exec: Executor = execute, signal?: AbortSignal, startSpace?: StartSpaceProbe): Promise<LocalImages> {
  if (config.target !== 'local' || !config.prepareImage) throw new Error('Image preparation requires --prepare-image with the local target');
  requireStartHeadroom(config, startSpace);
  const scratch = mkdtempSync(join(tmpdir(), 'dm-formal-prepare-'));
  const docker = (args: string[]) => checked(exec, { program: 'docker', args, timeout: 7_200_000, signal, captureStderr: true });
  const targets = localImageTargets(config);
  const build = async (role: 'candidate' | 'baseline', target: ImageTarget): Promise<ImagePin> => {
    const source = join(scratch, role);
    await checkoutSource(exec, checkout, source, target.revision, true, signal);
    if (target.patchSha256) await applyBaselinePatch(exec, source, join(checkout, 'load/pool-overhead-baseline.patch'), target.patchSha256, signal);
    const tag = `dm-formal-prebuilt:${randomUUID()}`;
    await docker(prepareBuildArgs(source, tag, target));
    const imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', tag]);
    if (!imageIdPattern.test(imageId)) throw new Error('Built image has no full local image ID');
    const pin = { ...target, imageId };
    await verifyImage(exec, pin, signal);
    return pin;
  };
  try {
    const candidate = await build('candidate', targets.candidate);
    const baseline = targets.baseline ? await build('baseline', targets.baseline) : undefined;
    if (config.scenario === 'pool-overhead') {
      // BuildKit's cache does not make these images available to the offline toolchain probes.
      for (const { pin } of toolchainBases(readFileSync(join(scratch, 'candidate/Dockerfile'), 'utf8'))) await docker(['pull', pin.replace(/:[^/:@]+@/, '@')]);
    }
    return { candidate, ...(baseline ? { baseline } : {}) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
