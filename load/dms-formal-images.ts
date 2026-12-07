import type { Executor } from './dms-formal-exec.ts';
import type { Config } from './dms-formal-config.ts';

export const imageIdPattern = /^sha256:[a-f0-9]{64}$/;
export const revisionLabel = 'org.opencontainers.image.revision';
export const baselinePatchLabel = 'org.fukulow.dms-formal.baseline-patch-sha256';
export const ubuntuHostLabel = 'org.fukulow.dms-formal.ubuntu-host';

export type ImageTarget = { revision: string; patchSha256?: string; ubuntuMachine?: string };
export type ImagePin = ImageTarget & { imageId: string };
export type LocalImages = { candidate: ImagePin; baseline?: ImagePin };
export class ImageSetupError extends Error {}

export function localImageTargets(config: Config, ubuntuMachine?: string) {
  const host = ubuntuMachine ? { ubuntuMachine } : {};
  const candidate: ImageTarget = { revision: config.sha, ...host };
  if (config.scenario !== 'pool-overhead' || config.pilot || config.seedDiagnostic) return { candidate };
  const revision = config.baselineSha ?? config.sha;
  return { candidate, baseline: { revision, ...host, ...(revision === config.sha ? { patchSha256: config.reviewedPatchSha256 } : {}) } };
}

export function localImagePins(config: Config, ubuntuMachine?: string): LocalImages {
  const targets = localImageTargets(config, ubuntuMachine);
  const pin = (target: ImageTarget, imageId: string | undefined, setting: string): ImagePin => {
    if (!imageId || !imageIdPattern.test(imageId)) throw new ImageSetupError(`${setting} requires a prepared image ID`);
    return { ...target, imageId };
  };
  const candidate = pin(targets.candidate, config.imageId ?? config.pilotImage, 'DM_FORMAL_IMAGE_ID');
  if (!targets.baseline) return { candidate };
  const baseline = pin(targets.baseline, config.baselineImageId, 'DM_FORMAL_BASELINE_IMAGE_ID');
  if (baseline.imageId === candidate.imageId) throw new ImageSetupError('Pool-overhead baseline and candidate require distinct image IDs');
  return { candidate, baseline };
}

export async function verifyImage(exec: Executor, pin: ImagePin, signal?: AbortSignal, timeout=120_000) {
  const result = await exec({ program: 'docker', args: ['image', 'inspect', pin.imageId], timeout, signal });
  if (result.code !== 0) throw new ImageSetupError(`Prepared image is missing or cannot be inspected: ${pin.imageId}`);
  const [image] = JSON.parse(result.stdout);
  if (!image) throw new ImageSetupError(`Prepared image is missing: ${pin.imageId}`);
  if (image.Id !== pin.imageId) throw new ImageSetupError(`Prepared image ID mismatch: ${pin.imageId}`);
  if (image.Config?.Labels?.[revisionLabel] !== pin.revision) throw new ImageSetupError(`Prepared image revision mismatch: ${pin.imageId}`);
  if (image.Config?.Labels?.[baselinePatchLabel] !== pin.patchSha256) throw new ImageSetupError(`Prepared image baseline patch mismatch: ${pin.imageId}`);
  if (image.Config?.Labels?.[ubuntuHostLabel] !== pin.ubuntuMachine) throw new ImageSetupError(`Prepared image host mismatch: ${pin.imageId}`);
  if (pin.ubuntuMachine && (image.Os !== 'linux' || image.Architecture !== 'amd64')) throw new ImageSetupError(`Prepared image platform mismatch: ${pin.imageId}`);
}

export async function verifyLocalImages(exec: Executor, config: Config, signal?: AbortSignal, timeout?: number, ubuntuMachine?: string) {
  const pins = localImagePins(config, ubuntuMachine);
  await verifyImage(exec, pins.candidate, signal, timeout);
  if (pins.baseline) await verifyImage(exec, pins.baseline, signal, timeout);
  return pins;
}

export function localDockerArgs(args: string[]): string[] {
  if (['build', 'buildx', 'pull'].includes(args[0]!)) throw new Error('Local measurement uses prepared images only');
  const normalized = args.map(arg => arg.includes('@sha256:') ? arg.replace(/:[^/:@]+@/, '@') : arg);
  if (normalized[0] === 'run' && !normalized.includes('--pull=never')) normalized.splice(1, 0, '--pull=never');
  return normalized;
}
