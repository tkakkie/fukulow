import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { generate, seed } from '../search-engines/seed.ts';
import { seconds } from './plan.ts';

export const bodyCount = 50 * seconds[50]; // #689 Phase A W1 prefix
export function decodeBody(line: string) {
  const body = line.split('\t')[6];
  assert.ok(body, 'missing #689 body');
  return body.replace(/\\([\\nt])/g, (_, escape: string) => ({'\\': '\\', n: '\n', t: '\t'}[escape]!));
}

export async function writeBodies(out: string, count = bodyCount) {
  const tsv = join(out, 'stage-w-bodies.tsv');
  const bodies: string[] = [];
  try {
    assert.equal(generate(tsv, count).seed, seed);
    for await (const line of createInterface({input: createReadStream(tsv), crlfDelay: Infinity})) bodies.push(decodeBody(line));
    assert.equal(bodies.length, count);
  } finally { rmSync(tsv, {force: true}); }
  const file = join(out, 'bodies.json');
  const json = JSON.stringify(bodies);
  writeFileSync(file, json, {flag: 'wx'});
  return {file, count, seed, sha256: createHash('sha256').update(json).digest('hex')};
}
