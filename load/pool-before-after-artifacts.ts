import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fixedVersion } from './pool-before-after-fixed-limits.ts';
import type { BatchSpec } from './pool-before-after-mode.ts';
import { judgeAll, overall, rehearsalChecks, rehearsalForecast, timeoutNote, type Run } from './pool-before-after-summary.ts';
import type { FixedMetrics } from './pool-before-after-whole-request.ts';

export function writeJson(path:string,data:object) {
  writeFileSync(path,JSON.stringify(data,null,2));
}

export function poolArtifacts(spec:BatchSpec|undefined,batchId:string|undefined=spec?randomUUID():undefined) {
  const tag=spec?{version:fixedVersion,mode:spec.mode,batchId}:undefined;
  const fields=spec?.marks?{...spec.marks,fixedLimits:tag}:{};
  const mark=<T extends object>(data:T)=>({...data,...fields});
  const save=(path:string,data:object)=>writeJson(path,mark(data));
  const saveMetrics=(path:string,cell:string,commit:string|undefined,metrics:FixedMetrics)=>
    writeJson(path,{...tag,cell,commit,metrics,...spec?.marks});
  const summary=(scope:string,smoke:boolean,runs:Run[],cleanupErrors:string[],complete:boolean,final:boolean)=>{
    const rehearsal=!!spec?.marks;
    if (spec?.placement) return {scope,mode:spec.mode,smoke,rehearsal,runs,cleanupErrors,complete};
    const judgement=judgeAll(runs,complete&&spec?.mode==='formal');
    return {scope,timeoutNote,poolAcquireTimeouts:'NOT EVALUATED',smoke,rehearsal,
      ...(rehearsal?{evidence:false,checks:rehearsalChecks(runs),forecast:rehearsalForecast(runs)}:{}),runs,
      judgement,overall:overall(judgement),cleanupErrors,...(final?{complete}:{})};
  };
  return {tag,mark,save,saveMetrics,summary};
}
