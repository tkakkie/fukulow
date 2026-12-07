import execution from 'k6/execution';
import http from 'k6/http';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import type { Options } from 'k6/options';
import type { SendMessageRequest, SignInRequest } from '../web/src/api-schema.d.ts';
import { uuid } from './seed.ts';
import { continuousReaderComplete, plan, settings, scope, timeoutNote, type Counts } from './pool-before-after-summary.ts';
import { generatorConfig } from './pool-before-after-config.ts';
import { aMixedDiagnosticScope, diagnosticLabel, diagnosticScope, type DiagnosticWorkload } from './pool-before-after-diagnostic-plan.ts';
import { refusalLanes, refusalMetricName, refusalSecond, refusalThresholds, refusalsBySecond, type RefusalLane } from './pool-before-after-refusal-metrics.ts';
const fixture=JSON.parse(open('/fixture/data.json')) as {organization:string;otherOrganization:string;reader:string;password:string};
const channels=new SharedArray<string>('channels',()=>JSON.parse(open('/fixture/channels.json')));
const tokens=new SharedArray<string>('members',()=>JSON.parse(open('/fixture/tokens.json')));
const diagnostic=__ENV.POOL_DIAGNOSTIC as DiagnosticWorkload | undefined;
const aMixed=__ENV.POOL_A_MIXED==='1';
const steps=plan(__ENV.POOL_SMOKE==='1',!!diagnostic);
const mixed=__ENV.POOL_SCENARIO==='mixed';
const signinEnabled=mixed && diagnostic!=='nosignin';
const countNames=['attempted','accepted','rejected429','rejected503','otherErrors','clientTimeouts','transportErrors'] as const;
const counts=Object.fromEntries(countNames.map(n=>[n,new Counter(`pool_${n}`)]));
const latency=new Trend('pool_success_ms',true);
const {lanes,duration,scenarios,probe}=generatorConfig(__ENV.POOL_SMOKE==='1',mixed,diagnostic);
const lastRefusalSecond=duration+settings.timeoutSeconds+1; // Includes the continuous reader's graceful stop.
const refusals=aMixed ? new Map(refusalLanes.map(lane => [lane,new Counter(refusalMetricName(lane))])) : undefined;
export const options:Options={
  scenarios,discardResponseBodies:true,
  summaryTrendStats:diagnostic?['avg','med','p(95)','p(99)']:['p(95)','p(99)'],systemTags:['scenario','status','name'],
  thresholds:Object.fromEntries(lanes.flatMap(l=>[...countNames.map(n=>[`pool_${n}{scenario:${l.name}}`,['count>=0']]),
    [`dropped_iterations{scenario:${l.name}}`,['count>=0']], [`pool_success_ms{scenario:${l.name}}`,['max>=0']]])),
};
if (diagnostic) for (const lane of lanes) options.thresholds![`iteration_duration{scenario:${lane.name}}`]=['max>=0'];
// Only the options runtime needs the bucket definitions. Each VU only emits samples.
if (aMixed && __VU===0) Object.assign(options.thresholds!,refusalThresholds(lastRefusalSecond));
const runKinds=['send',...(mixed?['reads']:[]),...(signinEnabled?['signin']:[])];
for(const kind of (diagnostic?runKinds:['send','reads','signin'])) for(const [metric,threshold] of [...countNames.map(n=>[`pool_${n}`,'count>=0']),['pool_success_ms','max>=0']])
  options.thresholds![`${metric}{scenario:run_${kind}}`]=[threshold];
const base=__ENV.BASE_URL;
function request(kind:RefusalLane) {
  const index=execution.scenario.iterationInTest;
  const tick=kind==='reader' && probe==='reader' && index%2===0 ? probeTick(index/2) : undefined;
  if(kind==='reader' && index===0) console.log('POOL_START '+execution.scenario.startTime);
  const token=kind==='reader'?fixture.reader:tokens[index%tokens.length];
  const org=kind==='reader'?fixture.otherOrganization:fixture.organization;
  const headers:Record<string,string>={'Content-Type':'application/json',Authorization:`Bearer ${token}`};
  const ip=index%10000;
  headers['X-Load-Client-IP']=`10.${(ip>>>16)&255}.${(ip>>>8)&255}.${ip&255}`;
  const body:SendMessageRequest|SignInRequest|null=kind==='signin'?{email:`member-${index%4000}@example.invalid`,password:fixture.password}:
    kind==='send'?{client_message_id:uuid(),body:'Load test message'}:null;
  const start=Date.now();
  const path=kind==='signin'?'/api/v1/native/session':`/api/v1/orgs/${org}/channels`+(kind==='send'?`/${channels[index%channels.length]}/messages`:'');
  counts.attempted.add(1);
  const r=http.request(body?'POST':'GET',base+path,body?JSON.stringify(body):null,
    {headers,timeout:`${settings.timeoutSeconds}s`,redirects:0,tags:{name:kind}});
  const outcome=r.error_code===1050?'clientTimeouts':r.status>=200&&r.status<300?'accepted':r.status===429?'rejected429':r.status===503?'rejected503':
    r.status===0?(r.error_code===1050?'clientTimeouts':'transportErrors'):'otherErrors';
  if (refusals && outcome==='rejected503') {
    const second=refusalSecond(execution.instance.currentTestRunDuration,lastRefusalSecond);
    refusals.get(kind)!.add(1,{second:String(second)});
  }
  const rate=kind==='reader'?settings.otherOrganizationRate:kind==='reads'?settings.readRate:kind==='signin'?settings.signinRate:steps[0].rate;
  if (diagnostic && index%rate===0) {
    const {duration,blocked,connecting,sending,waiting,receiving}=r.timings;
    console.log('POOL_TIMING '+JSON.stringify({kind,index,at:start,status:r.status,errorCode:r.error_code ?? 0,
      duration,blocked,connecting,sending,waiting,receiving,wallMs:Date.now()-start}));
  }
  for(const name of countNames.filter(n=>n!=='attempted')) counts[name].add(Number(outcome===name));
  if(outcome==='accepted') latency.add(r.timings.duration);
  if(kind!=='reader') {
    const tags={scenario:`run_${kind}`};
    counts.attempted.add(1,tags);
    for(const name of countNames.filter(n=>n!=='attempted')) counts[name].add(Number(outcome===name),tags);
    if(outcome==='accepted') latency.add(r.timings.duration,tags);
  }
  // Split the continuous other-Organization reader by request start, including drain gaps.
  if(kind==='reader') {
    const elapsed=start-execution.scenario.startTime;
    const step=steps.find(s=>elapsed>=s.startSeconds*1000&&elapsed<(s.startSeconds+s.seconds)*1000);
    if(step) {
      const tags={scenario:`${step.name}_reader`};
      counts.attempted.add(1,tags);
      for(const name of countNames.filter(n=>n!=='attempted')) counts[name].add(Number(outcome===name),tags);
      if(outcome==='accepted') latency.add(r.timings.duration,tags);
    }
  }
  if(tick) console.log('POOL_PROBE '+JSON.stringify(tick));
}
export function send(){request('send');}
export function reads(){request('reads');}
export function signin(){request('signin');}
export function reader(){request('reader');}
function probeTick(second:number) {
  const at=Date.now();
  const scheduledAt=execution.scenario.startTime+second*1000;
  return {second,at,scheduledAt,dispatchLagMs:at-scheduledAt,activeVUs:execution.instance.vusActive};
}
export function diagnosticProbe() {
  console.log('POOL_PROBE '+JSON.stringify(probeTick(execution.scenario.iterationInTest)));
}
// Force per-step reader submetrics too; missing metric values remain missing evidence.
for(const step of steps) for(const [metric,threshold] of [...countNames.map(n=>[`pool_${n}`,'count>=0']),['pool_success_ms','max>=0']])
  options.thresholds![`${metric}{scenario:${step.name}_reader}`]=[threshold];
export function handleSummary(data:unknown) {
  if (diagnostic) {
    console.log('POOL_PLACEMENT_END');
    // The load is complete. Keep the init PID alive briefly for host readback.
    // k6's sleep() needs VU state, which handleSummary lacks, so wait on the clock.
    const until=Date.now()+2000;
    while(Date.now()<until) { /* end-placement readback window */ }
  }
  const metrics=(data as {metrics:Record<string,{values:Record<string,number>}>}).metrics;
  function row(name:string):Counts {
    const value=(metric:string,stat='count')=>metrics[`${metric}{scenario:${name}}`]?.values[stat];
    const attempted=value('pool_attempted')??-1,accepted=value('pool_accepted')??-1;
    const counters=Object.fromEntries(countNames.map(n=>[n,value(`pool_${n}`)??-1])) as Record<typeof countNames[number],number>;
    return {...counters,attempted,accepted,successRate:attempted>0?accepted/attempted:null,droppedIterations:value('dropped_iterations')??0,
      p95:value('pool_success_ms','p(95)')??null,p99:value('pool_success_ms','p(99)')??null} as Counts;
  }
  const readerTotals=row('reader');
  // Global counters include tagged reader duplicates; aggregate unique scenario rows instead.
  return {stdout:'POOL_RESULT '+JSON.stringify({...(diagnostic?{scope:aMixed?aMixedDiagnosticScope:diagnosticScope,label:diagnosticLabel,evidence:false}:{scope,timeoutNote}),steps:steps.map(s=>({...s,send:{...row(`${s.name}_send`),rate:s.rate,seconds:s.seconds},
    reader:{...row(`${s.name}_reader`),droppedIterations:readerTotals.droppedIterations,rate:2,seconds:s.seconds},
    ...(mixed?{reads:{...row(`${s.name}_reads`),rate:500,seconds:s.seconds}}:{}),
    ...(signinEnabled?{signin:{...row(`${s.name}_signin`),rate:20,seconds:s.seconds}}:{})})),
    continuousReaderComplete:continuousReaderComplete(readerTotals,duration),
    ...(aMixed ? {refusalsPerSecond:refusalsBySecond(metrics,lastRefusalSecond)} : {}),
    runMetrics:Object.fromEntries([...runKinds,'reader'].map(kind=>[kind,kind==='reader'?readerTotals:{...row(`run_${kind}`),
      droppedIterations:steps.reduce((sum,s)=>sum+row(`${s.name}_${kind}`).droppedIterations,0)}])),
    lanes:lanes.map(l=>({...l,...row(l.name),...(diagnostic?{
      successP50Ms:metrics[`pool_success_ms{scenario:${l.name}}`]?.values.med??null,
      meanCompletedIterationMs:metrics[`iteration_duration{scenario:${l.name}}`]?.values.avg??null,
    }:{})})),...(diagnostic?{}:{poolAcquireTimeouts:'NOT EVALUATED'})})+'\n'};
}
