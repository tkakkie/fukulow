import { scenarios, settings, type Arm, type Scenario } from './pool-before-after-summary.ts';
import type { Operation, WholeRequest } from './pool-before-after-whole-request.ts';

export const fixedScope = '#519 fixed limits (Ubuntu A-only)';
export const fixedVersion = 2;
export const fixedPass = 'PASS (fixed limits); comparison NOT EVALUATED';
export function fixedSequence() {
  return [1,2,3].flatMap(pair=>scenarios.map(scenario=>({scenario,pair,arm:'A' as const})));
}

export const cellName = ({scenario,pair,arm}:{scenario:Scenario;pair:number;arm:Arm}) => `${scenario}-${pair}-${arm}`;

export function operationRates(scenario: Scenario, rate: number): Partial<Record<Operation,number>> {
  return {send:rate,reader:settings.otherOrganizationRate,
    ...(scenario==='mixed'?{reads:settings.readRate,signin:settings.signinRate}:{})};
}

const limits: Record<Operation,{success:number;p95:number;p99:number}> = {
  send:{success:99,p95:100,p99:250},
  reads:{success:99,p95:100,p99:250},
  signin:{success:99,p95:250,p99:500},
  reader:{success:100,p95:100,p99:250},
};

export function aboveP95Limit(operation: Operation, p95: number) {
  return p95 > limits[operation].p95;
}

export function fixedLimitFailures(operation: Operation, started: number, accepted: number, latency: WholeRequest) {
  const limit = limits[operation];
  const failures = [];
  // Validation bounds the counts by the registered plan before multiplying.
  if (100*accepted < limit.success*started) failures.push('success');
  if (latency.p95!==null && latency.p95 > limit.p95) failures.push('p95');
  if (latency.p99!==null && latency.p99 > limit.p99) failures.push('p99');
  return failures;
}
