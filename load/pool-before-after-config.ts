import { plan, settings } from './pool-before-after-summary.ts';
import type { DiagnosticWorkload } from './pool-before-after-diagnostic-plan.ts';

export const vuMarginSeconds = 1;
export const generatorSocketOptions = ['--ulimit', 'nofile=65536:65536',
  '--sysctl', 'net.ipv4.ip_local_port_range=1024 65535'];

export function deriveVuCap(budgetMiB: number, fixedMiB: number, miBPerVu: number) {
  return Math.floor((budgetMiB - fixedMiB) / miBPerVu);
}

const budgetMiB = 4096;
// Mac diagnostic fit of peak k6 RSS at 500, 2,000 and 5,000 busy VUs.
const measuredFixedMiB = 77.846;
const measuredMiBPerVu = 0.801198;
// Allow for container charges beyond k6 RSS and variance on the Ubuntu host.
const headroomMiB = 512;
const generatorMemory = {
  budgetMiB,measuredFixedMiB,measuredMiBPerVu,headroomMiB,
  vuCap:deriveVuCap(budgetMiB - headroomMiB,measuredFixedMiB,measuredMiBPerVu),
};

// A memory target for k6's Go runtime. Without it, garbage grows past the container limit (#519).
export const generatorMemoryOptions = ['--memory', `${budgetMiB}m`, '--memory-swap', `${budgetMiB}m`,
  '-e', `GOMEMLIMIT=${budgetMiB - headroomMiB}MiB`];

const vuDemand = (rate: number) => Math.ceil(rate * (settings.timeoutSeconds + vuMarginSeconds));

function allocateStepVUs(demands: number[], available: number) {
  const total = demands.reduce((sum, demand) => sum + demand, 0);
  if (total <= available) return demands;

  const shares = demands.map((demand, index) => {
    const numerator = available * demand;
    return {index, vus:Math.floor(numerator / total), remainder:numerator % total};
  });
  // Assign whole VUs by largest remainder, favoring lane order on ties.
  const remaining = available - shares.reduce((sum, share) => sum + share.vus, 0);
  const ranked = [...shares].sort((a,b) => b.remainder - a.remainder || a.index - b.index);
  for (const share of ranked.slice(0, remaining)) share.vus++;
  return shares.map(share => share.vus);
}

export function generatorConfig(smoke = false, mixed = false, diagnostic?: DiagnosticWorkload) {
  const steps = plan(smoke, !!diagnostic);
  const signin = mixed && diagnostic !== 'nosignin';
  const stepLanes = steps.map(step => [
    {name:`${step.name}_send`,rate:step.rate,seconds:step.seconds,start:step.startSeconds,exec:'send'},
    ...(mixed ? [
      {name:`${step.name}_reads`,rate:settings.readRate,seconds:step.seconds,start:step.startSeconds,exec:'reads'},
    ] : []),
    ...(mixed ? [
      {name:`${step.name}_signin`,rate:settings.signinRate,seconds:step.seconds,start:step.startSeconds,exec:'signin'},
    ] : []),
  ]);
  const drainSeconds = settings.timeoutSeconds + 1;
  const duration = steps.at(-1)!.startSeconds + steps.at(-1)!.seconds + drainSeconds;
  const reader = {name:'reader',rate:settings.otherOrganizationRate,seconds:duration,start:0,exec:'reader'};
  const readerVUs = vuDemand(reader.rate);
  const shares = Object.fromEntries(stepLanes.flatMap(group => {
    const caps = allocateStepVUs(group.map(l => vuDemand(l.rate)), generatorMemory.vuCap - readerVUs);
    return group.map((l,i) => [l.name, caps[i]] as const);
  }));
  // Allocate against the original mixed workload before removing its sign-in lane.
  const lanes = [...stepLanes.flat().filter(l => signin || l.exec !== 'signin'), reader];
  const scenarios = Object.fromEntries(lanes.map(l => {
    const maxVUs = l.name === reader.name ? readerVUs : shares[l.name];
    // k6 grows VUs only after a drop, which invalidates the step. Its scheduler
    // initializes the execution plan's peak concurrent planned VUs, including
    // graceful stop. assertGeneratorVuCap bounds that peak with these reservations.
    return [l.name, {executor:'constant-arrival-rate' as const,rate:l.rate,timeUnit:'1s',duration:`${l.seconds}s`,
      startTime:`${l.start}s`,exec:l.exec,preAllocatedVUs:maxVUs,maxVUs,gracefulStop:`${drainSeconds}s`}];
  }));
  // Full mixed load already reserves all 4,376 VUs. Sample its 2/s reader
  // every other iteration to preserve the workload reservation and memory cap.
  const probe: 'reader' | 'dedicated' | undefined = diagnostic === 'signin' ? 'reader' : diagnostic ? 'dedicated' : undefined;
  if (probe === 'dedicated') {
    scenarios.diagnostic_probe = {executor:'constant-arrival-rate',rate:1,timeUnit:'1s',duration:`${duration}s`,
      startTime:'0s',exec:'diagnosticProbe',preAllocatedVUs:1,maxVUs:1,gracefulStop:'0s'};
  }
  return {lanes,duration,scenarios,probe};
}

type GeneratorScenarios = ReturnType<typeof generatorConfig>['scenarios'];

export function assertGeneratorVuCap(scenarios: GeneratorScenarios, planName: string) {
  const scheduled = Object.values(scenarios).map(scenario => {
    const start = parseFloat(scenario.startTime);
    return {start,end:start + parseFloat(scenario.duration) + parseFloat(scenario.gracefulStop),maxVUs:scenario.maxVUs};
  });
  // The total can increase only when a scenario starts. A scenario occupies
  // its reservation through graceful stop, with the end instant excluded.
  for (const {start} of scheduled) {
    const active = scheduled.filter(s => s.start <= start && start < s.end);
    const total = active.reduce((sum, s) => sum + s.maxVUs, 0);
    if (total > generatorMemory.vuCap) {
      throw new Error(`Generator ${planName} plan exceeds VU cap at ${start}s: concurrent maxVUs ${total} > ${generatorMemory.vuCap}`);
    }
  }
}

export function generatorMetadata(smoke: boolean) {
  return {
    ...generatorMemory,vuMarginSeconds,socketOptions:generatorSocketOptions,memoryOptions:generatorMemoryOptions,
    note:'The other-Organization reader reserves its full timeout demand. Step lanes share the remaining VUs in proportion to their timeout demand. Each lane preallocates its full share. k6 initializes the peak concurrent planned VUs, including graceful stop, within the VU cap. The exact-arrivals build bounds scheduled ticks to each lane duration. Any drops invalidate; offered fraction >=95% (existing delivery tolerance).',
    send:generatorConfig(smoke,false).scenarios,mixed:generatorConfig(smoke,true).scenarios,
  };
}
