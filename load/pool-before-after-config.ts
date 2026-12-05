import { plan, settings } from './pool-before-after-summary.ts';

export const vuMarginSeconds = 1;
export const generatorSocketOptions = ['--ulimit', 'nofile=65536:65536',
  '--sysctl', 'net.ipv4.ip_local_port_range=1024 65535'];

export function generatorConfig(smoke = false, mixed = false) {
  const steps = plan(smoke);
  const lanes = steps.flatMap(step => [
    {name:`${step.name}_send`,rate:step.rate,seconds:step.seconds,start:step.startSeconds,exec:'send'},
    ...(mixed ? [
      {name:`${step.name}_reads`,rate:settings.readRate,seconds:step.seconds,start:step.startSeconds,exec:'reads'},
      {name:`${step.name}_signin`,rate:settings.signinRate,seconds:step.seconds,start:step.startSeconds,exec:'signin'},
    ] : []),
  ]);
  const drainSeconds = settings.timeoutSeconds + 1;
  const duration = steps.at(-1)!.startSeconds + steps.at(-1)!.seconds + drainSeconds;
  lanes.push({name:'reader',rate:settings.otherOrganizationRate,seconds:duration,start:0,exec:'reader'});
  const scenarios = Object.fromEntries(lanes.map(l => {
    // k6 starts allocating new VUs only after an arrival drops. Reserve the full
    // timeout budget before starting, including for the reader's separate pool.
    const maxVUs = Math.ceil(l.rate * (settings.timeoutSeconds + vuMarginSeconds));
    return [l.name, {executor:'constant-arrival-rate' as const,rate:l.rate,timeUnit:'1s',duration:`${l.seconds}s`,
      startTime:`${l.start}s`,exec:l.exec,preAllocatedVUs:maxVUs,maxVUs,gracefulStop:`${drainSeconds}s`}];
  }));
  return {lanes,duration,scenarios};
}
