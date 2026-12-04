import { scaledLoad, type LoadScale } from './dms-formal-local.ts';
import { retainedAssignment } from './dms-formal-mix.ts';
import { scaledSocketMember, type MixedScenario } from './dms-formal-scenarios.ts';
import type { OfferedRound } from './dms-o5-evidence.ts';

export const offeredBucketMs = 60000;
export const o5MaxGapMs = 33000;
export type OfferedBucket = { from: number; to: number; offered: Record<string, number>; rounds: OfferedRound[] };
type Summary = { offeredWork?: { bucketMs: number; buckets: OfferedBucket[] }; fullIntervals: {start:number;end:number}[] };

function adoptedLanes(round: OfferedRound, retained: number) {
  if (round.retained !== retained || !Array.isArray(round.lanes)) return false;
  const lanes = round.lanes;
  if (!['delta','coverage','browse','recovery'].every(lane => lanes.includes(lane))) return false;
  if (retained) return lanes.length === 5 && lanes.includes('held') && !round.recoveryExhausted;
  // P-D5 gives the spare held-id slot to recovery while it has a next page.
  // B2.5 exhaustion on its first response is the only four-attempt case.
  return round.recoveryExhausted === true ? lanes.length === 4 :
    lanes.length === 5 && lanes.filter(lane => lane === 'recovery').length === 2;
}

export function o5Reasons(
  core: { from: number; to: number }, evidence: Iterable<OfferedRound>, scenario: MixedScenario,
  load: LoadScale, label: string, evidenceFrom = core.from,
): string[] {
  const reasons: string[] = [];
  const members = Array.from({ length: load.socketsPerOrganization }, (_, i) =>
    scaledSocketMember(i, load.socketsPerOrganization, load.sendersPerOrganization));
  const byMember = new Map<number, OfferedRound[]>(members.map(member => [member, []]));
  for (const round of evidence) {
    const rounds = byMember.get(round?.member);
    if (!rounds || !Number.isSafeInteger(round.at) || round.at < evidenceFrom || round.at >= core.to) {
      reasons.push(label+': malformed O5 Member/start evidence');
      continue;
    }
    rounds.push(round);
  }
  for (const [member, rounds] of byMember) {
    const prefix = label+': Member '+member;
    const held = retainedAssignment(member, scenario);
    rounds.sort((a,b) => a.at-b.at);
    const inCore = rounds.filter(round => round.at >= core.from);
    // A short pilot can fall between scheduled rounds. In that case its
    // last pre-core round must still cover the end at the same 33 s cadence.
    const measured = inCore.length ? inCore : rounds.slice(-1);
    if (!measured.length || measured[0]!.at-core.from > o5MaxGapMs ||
        core.to-measured.at(-1)!.at > o5MaxGapMs || measured.some(round => !adoptedLanes(round, held))) {
      reasons.push(prefix+' missing O5 cadence or adopted lanes');
    }
    // Judge actual jittered starts across bucket edges.
    if (measured.some((round,i) => i > 0 && round.at-measured[i-1]!.at > o5MaxGapMs)) {
      reasons.push(prefix+' O5 gap exceeds 33 seconds');
    }
  }
  return reasons;
}

// Missing historical evidence never establishes a concurrent-load PASS.
export function concurrentBrowsingReasons(core:{from:number;to:number}, organizations:Summary[], browser:Summary, scenario:MixedScenario, load:LoadScale=scaledLoad()):string[] {
  const reasons:string[]=[];
  const buckets=(summary:Summary,label:string)=>{
    const work=summary.offeredWork;
    const count=Math.ceil((core.to-core.from)/offeredBucketMs);
    if(!work || !Array.isArray(work.buckets) || work.bucketMs!==offeredBucketMs || work.buckets.length!==count || work.buckets.some((b,i)=>!b || !b.offered || b.from!==core.from+i*offeredBucketMs || b.to!==Math.min(core.to,b.from+offeredBucketMs))) {
      reasons.push(label+': missing/malformed time-resolved offered-work and O5 cadence evidence');return [];
    }
    return work.buckets;
  };
  // constant-arrival-rate spaces arrivals uniformly; opens repeat resolve,
  // resolve, create, renew and browsing alternates first/deep (dms.ts).
  // A half-open bucket can cut a cycle at either edge: each component's
  // count differs from rate * duration by at most one offer. This is only
  // a boundary allowance: every whole-core component must reach its full target.
  const rates=(work:OfferedBucket[],label:string,components:Record<string,number>)=>{
    const totals:Record<string,number>={};
    for(const [kind,rate] of Object.entries(components)) {
      const denominator=BigInt(load.denominator)*2000n;
      const target=(ms:number)=>BigInt(rate*2)*BigInt(load.numerator)*BigInt(ms);
      let total=0;
      for(const b of work) {
        const actual=b.offered[kind];
        const delta=Number.isSafeInteger(actual)?BigInt(actual!)*denominator-target(b.to-b.from):undefined;
        if(delta===undefined || actual!<0 || delta>denominator || delta< -denominator)reasons.push(label+' bucket '+b.from+': offered '+kind+' outside one-offer scheduler boundary allowance');
        total+=actual ?? NaN;
      }
      totals[kind]=total;
      const fullTarget=(target(core.to-core.from)+denominator-1n)/denominator;
      if(!Number.isSafeInteger(total) || BigInt(total)<fullTarget)reasons.push(label+': whole-core offered '+kind+' below full adopted target');
    }
    return totals;
  };
  if(organizations.length!==10)reasons.push('Missing ten mixed-load Organizations');
  organizations.forEach((org,index)=>{
    const label='Organization '+index, work=buckets(org,label);
    rates(work,label,{send:200,resolve:1,create:.5,renew:.5});
    const rounds:OfferedRound[]=[];
    for(const b of work) {
      const prefix=label+' bucket '+b.from;
      if(!org.fullIntervals?.some(i=>i.start<=b.from && i.end>=b.to))reasons.push(prefix+': missing '+load.socketsPerOrganization+' concurrent connections');
      if(!Array.isArray(b.rounds)) {reasons.push(prefix+': missing O5 cadence evidence');continue;}
      for(const r of b.rounds) {
        if(!r || r.at<b.from || r.at>=b.to)reasons.push(prefix+': malformed O5 Member/start evidence');
        else rounds.push(r);
      }
    }
    reasons.push(...o5Reasons(core,rounds,scenario,load,label));
  });
  const browsing=rates(buckets(browser,'Browsing Organization'),'Browsing Organization',{first:50,deep:50});
  if(Math.abs(browsing.first!-browsing.deep!)>1)reasons.push('Browsing Organization: whole-core first/deep offers differ beyond alternation remainder');
  return reasons;
}
