import type { Config } from './dms-formal-config.ts';
import { localLimits } from './dms-formal-local.ts';
import { rehearsalCoreSeconds } from './dms-formal-timing.ts';

export const rehearsalLabel = 'REHEARSAL / NOT EVIDENCE';
export const rehearsalMark = { label: rehearsalLabel, acceptance: false, formalRehearsal: true } as const;
export const rehearsalVerdict = { status: 'NOT EVALUATED', reason: 'rehearsal' } as const;
export const rehearsalScale = '1/25';
export const rehearsalSha = 'ca0225cee3f00865a36c97ebde59319644acd1cc';
export const rehearsalPatch = 'dc883c69a70099c9f5382fa37e5fe7a61edbcc1fbd44e1a1a3797a98fb64dac9';

export function requireFormalRehearsal(config: Config) {
  if (config.target !== 'local' || config.scenario !== 'pool-overhead' || config.mode !== 'formal' ||
      config.attempts !== 1 || config.pilot || config.seedDiagnostic || config.seedBaseline || config.seedRehearsal) {
    throw new Error('Formal rehearsal requires local pool-overhead in formal mode with one pair');
  }
  if (config.loadScale !== rehearsalScale || config.pilotSeconds !== rehearsalCoreSeconds ||
      Object.entries(localLimits).some(([key, value]) => config.limits?.[key as keyof typeof localLimits] !== value)) {
    throw new Error('Formal rehearsal requires the passing pilot scale, timing and resource limits');
  }
  if (config.sha !== rehearsalSha || config.reviewedPatchSha256 !== rehearsalPatch ||
      (config.baselineSha !== undefined && config.baselineSha !== config.sha)) {
    throw new Error('Formal rehearsal requires the passing pilot revision and its reviewed baseline patch');
  }
}
