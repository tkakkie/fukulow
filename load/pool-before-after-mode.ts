import { diagnosticPlacement, type PlacementPlan } from './pool-before-after-diagnostic-placement.ts';
import { diagnosticSequence, type DiagnosticCell } from './pool-before-after-diagnostic-plan.ts';
import { fixedScope, fixedSequence } from './pool-before-after-fixed-limits.ts';
import { plan, scope, sequence, type Arm, type Mode, type Scenario } from './pool-before-after-summary.ts';

type Cell = {scenario:Scenario;pair:number;arm:Arm};
export type RehearsalMarks = {readonly rehearsal:true;readonly evidence:false};
export type BatchSpec = {
  readonly scope:string;
  readonly platform:'darwin'|'linux';
  readonly placement?:PlacementPlan;
  readonly cells:readonly Cell[];
} & ({readonly mode:'formal'|'fixed-limits';readonly marks?:undefined} |
  {readonly mode:'rehearsal'|'fixed-limits-rehearsal';readonly marks:RehearsalMarks});
export type RehearsalSpec = Extract<BatchSpec,{marks:RehearsalMarks}>;

const ubuntu = {scope:fixedScope,platform:'linux',placement:diagnosticPlacement()} as const;
const mac = {scope,platform:'darwin'} as const;
const rehearsalMarks = {rehearsal:true,evidence:false} as const;
export const batchSpecs = {
  formal:{...mac,mode:'formal',cells:sequence('formal')},
  'fixed-limits':{...ubuntu,mode:'fixed-limits',cells:fixedSequence()},
  rehearsal:{...mac,mode:'rehearsal',cells:sequence('rehearsal'),marks:rehearsalMarks},
  'fixed-limits-rehearsal':{...ubuntu,mode:'fixed-limits-rehearsal',cells:fixedSequence().filter(cell=>cell.pair===1),marks:rehearsalMarks},
} as const satisfies Record<BatchSpec['mode'],BatchSpec>;
export function modePlan(mode:Mode, diagnosticCells:readonly DiagnosticCell[]=diagnosticSequence, diagnosticPlacement?:PlacementPlan) {
  const smoke=mode==='smoke';
  const diagnostic=mode==='diagnostic';
  const batchSpec:BatchSpec|undefined=smoke||diagnostic?undefined:batchSpecs[mode];
  const cells:readonly (Cell|DiagnosticCell)[]=diagnostic?diagnosticCells:batchSpec?.cells??sequence('smoke');
  // Preserve build order even when the first diagnostic cell runs A.
  const arms=(['B','A'] as const).filter(arm=>cells.some(cell=>cell.arm===arm));
  const fixedPlacement=batchSpec?.placement;
  return {smoke,diagnostic,batchSpec,cells,arms,fixedPlacement,placement:fixedPlacement??(diagnostic?diagnosticPlacement:undefined),
    steps:plan(smoke,diagnostic),
    recordFixedMetrics:batchSpec!==undefined,
    k6Dockerfile:batchSpec?'load/pool-before-after-k6.Dockerfile':'load/move/k6-diagnostic.Dockerfile',
    k6BuildContext:batchSpec?'load':'load/move'};
}
