import { bCommit, diagnosticACommit } from './pool-before-after-args.ts';
import type { Arm, Scenario } from './pool-before-after-summary.ts';

export { diagnosticACommit };
export const diagnosticScope = `#519 diagnostic batch on Ubuntu host (B ${bCommit}, A ${diagnosticACommit})`;
export const aMixedDiagnosticScope = `#519 A mixed diagnostic batch on Ubuntu host (A ${diagnosticACommit})`;
export const diagnosticLabel = 'DIAGNOSTIC / NOT EVIDENCE';
export const diagnosticWorkloadLabel = 'io.fukulow.load=519-pool';
export const diagnosticNotes = {
  attemptsPerCell: 1,
  automaticRerun: false,
  fourthCell: 'Scheduled unconditionally. Tail reproduction cannot be determined reliably during the batch.',
};
export const diagnosticTimeoutNotes = {
  A: 'Structured database_failure with kind=pool_timeout. Pool stats separately count acquire timeouts per pool.',
  B: 'Legacy stderr SQLx PoolTimedOut text. SQLx 30 s acquire timeout maps to HTTP 500 on the API error path; the client times out at 10 s.',
};

export type DiagnosticWorkload = 'signin' | 'nosignin' | 'send';
export type DiagnosticCell = {
  id: string;
  arm: Arm;
  scenario: Scenario;
  pair: number;
  workload: DiagnosticWorkload;
  description: string;
  stageHooks?: boolean;
  poolSplit?: readonly [number, number, number];
  globalSendPermits?: number;
  appEnvironment?: Readonly<Record<string, string>>;
};

const mixed = '250 sends/s + 500 Channel-list reads/s + 2 control reads/s';
const send = '250 sends/s + 2 control reads/s';
export const diagnosticSequence: readonly DiagnosticCell[] = [
  {id:'mixed-B-signin',arm:'B',scenario:'mixed',pair:1,workload:'signin',description:`${mixed} + 20 sign-ins/s`},
  {id:'mixed-B-nosignin',arm:'B',scenario:'mixed',pair:2,workload:'nosignin',description:`${mixed}; sign-in disabled`},
  {id:'send-A-14-2-4',arm:'A',scenario:'send',pair:1,workload:'send',description:send,poolSplit:[14,2,4],globalSendPermits:4},
  {id:'send-A-10-2-8',arm:'A',scenario:'send',pair:2,workload:'send',description:send,poolSplit:[10,2,8],globalSendPermits:8,
    appEnvironment:{RUST_LOG:'fukulow=info',FUKULOW_DB_MAX_CONNECTIONS:'20',
      FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS:'2',FUKULOW_DB_SEND_CONNECTIONS:'8'}},
];

const aAllocations = [
  [14,2,4], [10,2,8], [8,4,8], [12,4,4],
] as const;
const [bSignin,bNoSignin] = diagnosticSequence;

export const comparisonSequence: readonly DiagnosticCell[] = [
  ...[bSignin,bNoSignin,bNoSignin,bSignin].map((cell,index) => ({...cell,
    id:`${cell.id}-${index+1}`,pair:index+1})),
  ...[...aAllocations,...[...aAllocations].reverse()].map((poolSplit,index) => ({
    id:`send-A-${poolSplit.join('-')}-${index+1}`,arm:'A' as const,scenario:'send' as const,workload:'send' as const,
    pair:index+1,description:send,poolSplit,globalSendPermits:poolSplit[2],
    appEnvironment:{RUST_LOG:'fukulow=info',FUKULOW_DB_MAX_CONNECTIONS:'20',
      FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS:String(poolSplit[1]),FUKULOW_DB_SEND_CONNECTIONS:String(poolSplit[2])},
  })),
];

// A send-only gives the overhead control a full window; the B contrasts retain the early stop.
export const serverStageSequence: readonly DiagnosticCell[] = [
  ...[false,true,true,false].map((stageHooks,index) => ({...diagnosticSequence[2],stageHooks,
    id:`stage-send-A-${stageHooks?'on':'off'}-${index+1}`,pair:index+1})),
  ...[bSignin,bNoSignin,bNoSignin,bSignin].map((cell,index) => ({...cell,stageHooks:true,
    id:`stage-${cell.id}-${index+1}`,pair:index+1})),
];

export const serverStageAMixedSequence: readonly DiagnosticCell[] = serverStageSequence.filter(cell => cell.arm==='B')
  .map(cell => ({...cell,id:`stage-mixed-A-${cell.workload}-${cell.pair}`,arm:'A',
    poolSplit:diagnosticSequence[2].poolSplit,globalSendPermits:diagnosticSequence[2].globalSendPermits}));

export const generatorReadbackSeconds = 2;
export const ubuntuBudget = {prepSeconds:45*60,cooldownSeconds:20*60,
  setupPerCellSeconds:150,cleanupPerCellSeconds:60,limitSeconds:130*60};

export function validateDiagnosticMatrix(cells: readonly DiagnosticCell[], durations: readonly number[],
  matrix: 'original' | 'comparison' | 'server-stages' | 'server-stages-a-mixed') {
  const comparison = matrix==='comparison', serverStages = matrix==='server-stages', aMixed = matrix==='server-stages-a-mixed';
  if (cells.length !== (serverStages ? 8 : comparison ? 12 : 4) || new Set(cells.map(cell => cell.id)).size !== cells.length ||
      durations.length !== cells.length || durations.some(seconds => seconds !== 71)) {
    throw new Error('Invalid diagnostic cell count, identity or workload duration');
  }
  for (const cell of cells) {
    if ((cell.workload === 'send') !== (cell.scenario === 'send') ||
        (aMixed ? cell.arm !== 'A' || cell.workload === 'send' : (cell.arm === 'A') !== (cell.workload === 'send'))) {
      throw new Error(`Unexpected diagnostic workload for ${cell.id}`);
    }
    if (cell.arm === 'A' && cell.poolSplit) {
      const [general,preflight,admitted] = cell.poolSplit;
      const env = cell.appEnvironment;
      if (general < 1 || preflight < 1 || preflight > 8 || admitted < 1 || admitted > 8 ||
          general+preflight+admitted !== 20 || cell.globalSendPermits !== admitted ||
          (env ? env.FUKULOW_DB_MAX_CONNECTIONS !== '20' || env.FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS !== String(preflight) ||
            env.FUKULOW_DB_SEND_CONNECTIONS !== String(admitted) : comparison || cell.poolSplit.join('/') !== '14/2/4')) {
        throw new Error(`Invalid pool allocation for ${cell.id}`);
      }
    } else if (cell.arm === 'A') throw new Error(`Missing pool allocation for ${cell.id}`);
  }
  if (comparison && (cells.slice(0,4).map(cell => cell.workload).join(',') !== 'signin,nosignin,nosignin,signin' ||
      cells.slice(4).map(cell => cell.poolSplit?.join('/')).join(',') !==
        [...aAllocations,...[...aAllocations].reverse()].map(split => split.join('/')).join(','))) {
    throw new Error('Comparison order differs from the counterbalanced matrix');
  }
  if (serverStages && cells.some((cell,index) => {
    const expected = serverStageSequence[index];
    return cell.id !== expected.id || cell.arm !== expected.arm || cell.workload !== expected.workload ||
      cell.stageHooks !== expected.stageHooks || cell.poolSplit?.join('/') !== expected.poolSplit?.join('/') ||
      cell.appEnvironment !== undefined;
  })) throw new Error('Server-stage matrix differs from the mirrored default-pool design');
  if (aMixed && cells.some((cell,index) => {
    const expected = serverStageAMixedSequence[index];
    return cell.id !== expected.id || cell.pair !== expected.pair || cell.workload !== expected.workload ||
      cell.stageHooks !== true || cell.poolSplit?.join('/') !== '14/2/4' || cell.appEnvironment !== undefined;
  })) throw new Error('A mixed matrix differs from the mirrored default-pool design');
  const totalSeconds = ubuntuBudget.prepSeconds+ubuntuBudget.cooldownSeconds+durations.reduce((total,seconds) =>
    total+seconds+generatorReadbackSeconds+ubuntuBudget.setupPerCellSeconds+ubuntuBudget.cleanupPerCellSeconds,0);
  if (totalSeconds > ubuntuBudget.limitSeconds) throw new Error('Diagnostic estimate exceeds the Ubuntu time budget');
  return {...ubuntuBudget,totalSeconds};
}
