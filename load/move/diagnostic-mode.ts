import { plan, rehearsalPlan, steps } from './plan.ts';

export const diagnosticMode = 'DIAGNOSTIC';
export const diagnosticLabel = 'io.fukulow.move.diagnostic';
export const diagnosticCommit = '3d86c8945e316fc4ef993fc9e5db6736e9e7c067';
// Each pinned app commit has exactly one instrumentation patch.
const readLaneTarget = { patch: 'load/move/diagnostic-d655a3a.patch', readTimingSampleEvery: 8, sendBreakdown: true } as const;
export const f2PairBaseline = 'c9eb42a7997632f707bd7a127bcdc5d1ec12eafe';
export const f2PairArm = '9c61a2daee19f00c9ab79f432b3714a42a645a3c';
const f2PairTarget = { ...readLaneTarget, patch: 'load/move/diagnostic-c9eb42a7.patch' } as const;
export const splitPoolBaseline = '59eb6c8e284838edc342c5bd1c2578d94d08875d';
export const splitPoolCandidate = '2c92fb79304abd1ac966d071299fbc483cfe3f95';
export const splitPoolConfirmation = '9ac7dc22c482ff7971c095d0f624fe8a05690244';
type DiagnosticTarget = { patch: string; readTimingSampleEvery: number | null; sendBreakdown?: true; splitPools?: boolean };
export const diagnosticTargets: Record<string, DiagnosticTarget> = {
  [diagnosticCommit]: { patch: 'load/move/diagnostic.patch', readTimingSampleEvery: null },
  d655a3ad2795530c4a18587b7c589e58180d6ffb: readLaneTarget,
  // #758 D0 pair around #783 (Topic page candidates before counts): main just before it and its merge.
  // The d655a3a patch applies to both unchanged, so both arms carry the same hooks.
  '9cb1f78c938b72657fe91177f43ca34f65015857': readLaneTarget,
  '4e4b4b8b4d6c65446231c9e439950d2dde7d604e': readLaneTarget,
  [f2PairBaseline]: f2PairTarget,
  [f2PairArm]: f2PairTarget,
  [splitPoolBaseline]: { ...readLaneTarget, patch: 'load/move/diagnostic-59eb6c8e.patch', splitPools: false },
  [splitPoolCandidate]: { ...readLaneTarget, patch: 'load/move/diagnostic-2c92fb79.patch', splitPools: true },
  [splitPoolConfirmation]: { ...readLaneTarget, patch: 'load/move/diagnostic-9ac7dc22.patch', splitPools: true },
};
export const readLaneChoices = ['all', 'channels', 'topics'] as const;
export type ReadLanes = typeof readLaneChoices[number];

// The read-hook patch samples Part D reads 1 in FUKULOW_MOVE_DIAG_READ_EVERY (#758): every read in smoke,
// where both Channel-list workloads run at 2/s on one counter, 1 in 8 at full size.
export function readSampleEnvironment(every: number | null) {
  if (every === null) return undefined;
  if (!Number.isSafeInteger(every) || every < 1 || every > 1024) throw new Error('Invalid DIAGNOSTIC read sample interval');
  return { FUKULOW_MOVE_DIAG_READ_EVERY: String(every) };
}

// #769 fail fast: one arm with missing evidence already makes the capture incomplete,
// so the remaining arms (each a full stack, fixture and load window) are skipped.
export function remainingArmsSkipped(diagnostic: boolean, problem: string | undefined) {
  return diagnostic && Boolean(problem);
}

// #758 plan v3.2: the Part D send rate stays 250/s (the performance target). A DIAGNOSTIC run may lower it
// to a host-calibrated rate; such a run is labelled and never stands in for the 250/s target.
export const targetSendRate = 250;
export const minimumSendRate = 50;

export function parseSendRate(value: string | undefined) {
  if (value === undefined) return undefined;
  const rate = /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  if (!(rate >= minimumSendRate && rate <= targetSendRate))
    throw new Error(`Use --send-rate ${minimumSendRate}..${targetSendRate}`);
  return rate;
}

type SendPlan = { smoke: boolean; sendRate: number };

export function isCalibratedSendRate(p: SendPlan) {
  return !p.smoke && p.sendRate !== targetSendRate;
}

export function attributionLabel(readLanes: ReadLanes, p?: SendPlan) {
  const parts = [
    ...(readLanes === 'all' ? [] : [`ATTRIBUTION RUN (Part D read lanes: ${readLanes} only)`]),
    ...(p && isCalibratedSendRate(p) ? [`CALIBRATED SEND RATE (${p.sendRate}/s, target ${targetSendRate}/s)`] : []),
  ];
  return parts.length === 0 ? undefined : `${parts.join('; ')}; not the Part D Done-when load`;
}

// k6 rebuilds the plan from the environment, so a lowered rate travels with the step.
export function sendRateEnvironment(p: SendPlan) {
  return isCalibratedSendRate(p) ? ['-e', `MOVE_SEND_RATE=${p.sendRate}`] : [];
}

export function diagnosticSelection(values: { diagnostic?: boolean; smoke?: boolean; rehearsal?: boolean; sizes?: string; round?: string;
  image?: string; commit?: string; 'read-lanes'?: string; 'send-rate'?: string; 'arm-ref'?: string }) {
  const armRef = values['arm-ref'];
  if (!values.diagnostic) {
    if (armRef !== undefined) throw new Error('--arm-ref requires --diagnostic');
    if (values.sizes !== undefined || values.round !== undefined || values['read-lanes'] !== undefined || values['send-rate'] !== undefined)
      throw new Error('--sizes, --round, --read-lanes and --send-rate require --diagnostic');
    return undefined;
  }
  if (armRef !== undefined && !values.commit) throw new Error('--arm-ref requires an explicit --commit');
  if (values.image !== undefined) throw new Error('--diagnostic builds its own instrumented image');
  const commit = values.commit ?? diagnosticCommit;
  if (!Object.hasOwn(diagnosticTargets, commit)) throw new Error('DIAGNOSTIC requires a pinned Part D commit');
  const readLanes = values['read-lanes'] ?? 'all';
  if (!(readLaneChoices as readonly string[]).includes(readLanes)) throw new Error('Use --read-lanes all, channels or topics');
  if (values.smoke && (values.sizes !== undefined || values.round !== undefined || values['send-rate'] !== undefined))
    throw new Error('Diagnostic smoke uses the fixed small fixture');
  const sizes = values.sizes ?? '100';
  const round = values.round ?? '1';
  if (!['100', '1000', '100,1000'].includes(sizes) || !['1', '2', '3'].includes(round))
    throw new Error('Use --sizes 100, 1000 or 100,1000 and --round 1, 2 or 3');
  if (values.smoke && values.rehearsal) throw new Error('Pass at most one of --smoke and --rehearsal');
  // A rehearsal keeps the job's commit, read lanes and round, and runs its first selected size only, in a short window.
  const sendRate = parseSendRate(values['send-rate']);
  const base = values.rehearsal ? rehearsalPlan() : plan(values.smoke ?? false);
  const p = { ...base, ...(sendRate !== undefined && { sendRate }), mode: diagnosticMode };
  const selected: readonly number[] = p.smoke ? p.sizes : sizes.split(',').map(Number).slice(0, values.rehearsal ? 1 : undefined);
  const target = diagnosticTargets[commit];
  return { plan: p, commit, ...(armRef !== undefined && { armRef }), breakdown: undefined, patch: target.patch, readLanes: readLanes as ReadLanes, sendRate: p.sendRate,
    readTimingSampleEvery: target.readTimingSampleEvery && (p.smoke ? 1 : target.readTimingSampleEvery),
    sendBreakdown: target.sendBreakdown,
    ...(target.splitPools !== undefined && { splitPools: target.splitPools }),
    steps: steps(p).filter(step => step.part === 'D' && selected.includes(step.size) && step.round === Number(round)) };
}

export function rejectDiagnosticImage(label: string | null) {
  if (label !== null) throw new Error('DIAGNOSTIC images require --diagnostic');
}

export function rejectDiagnosticEvidence(...inputs: object[]) {
  if (inputs.some(input => 'mode' in input && input.mode === diagnosticMode))
    throw new Error('The formal judge refuses DIAGNOSTIC evidence');
}
