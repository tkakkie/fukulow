import { bCommit } from './pool-before-after-args.ts';
import type { Arm, Scenario } from './pool-before-after-summary.ts';

export const diagnosticACommit = 'cac02bdadce60c319e6bd461b7b5a420baa3706f';
export const diagnosticScope = `#519 diagnostic batch on Ubuntu host (B ${bCommit}, A ${diagnosticACommit})`;
export const diagnosticLabel = 'DIAGNOSTIC / NOT EVIDENCE';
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
