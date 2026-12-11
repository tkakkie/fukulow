import { createWriteStream, renameSync } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { requireAnalyzedPlan } from './c-plan-review.ts';
import type { Plan } from './plans.ts';

export type LoggedPlan = Plan & { 'Query Text': string };
const header = /\bduration: ([\d.]+) ms\s+plan:\s*$/;

export function planNotices(keep: (query: string) => boolean) {
  const plans: LoggedPlan[] = [];
  let pending = '';
  let json: string[] | undefined;
  let duration = 0;
  let parsed = 0;
  const line = (text: string) => {
    const start = header.exec(text);
    if (start) {
      if (json) throw new Error('truncated nested plan notice');
      json = [];
      duration = Number(start[1]);
    } else if (json) {
      json.push(text);
      if (text === '}') {
        const queryText = /^\s*"Query Text": ("(?:[^"\\]|\\.)*"),?\s*$/.exec(json.find(row => row.includes('"Query Text":')) ?? '');
        if (!queryText) throw new Error('nested plan notice has no query text');
        const query = JSON.parse(queryText[1]) as string;
        if (keep(query.trim())) {
          const plan: LoggedPlan = { ...JSON.parse(json.join('\n')), 'Execution Time': duration };
          requireAnalyzedPlan(plan, 'nested writer statement');
          plans.push(plan);
        }
        parsed++;
        json = undefined;
      }
    }
  };
  return {
    push(chunk: string) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const value of lines) line(value.replace(/\r$/, ''));
    },
    finish() {
      if (pending) line(pending);
      if (json) throw new Error('truncated nested plan notice');
      return { plans, parsed };
    },
  };
}

export async function archivePlanNotices(stderr: Readable, file: string, keep: (query: string) => boolean) {
  const log = planNotices(keep);
  const partial = file + '.partial';
  await pipeline(stderr, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try { log.push(String(chunk)); done(null, chunk); }
      catch (error) { done(error as Error); }
    },
  }), createGzip(), createWriteStream(partial));
  const evidence = log.finish();
  renameSync(partial, file);
  return evidence;
}
