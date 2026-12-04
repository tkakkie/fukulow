import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { walOptions } from './wal-options.ts';

async function fixtureDump(path: string) {
  const name = basename(path);
  try {
    const resolved = realpathSync(path);
    if (!statSync(resolved).isFile()) throw new Error('Expected a regular file');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(resolved)) hash.update(chunk);
    return { path: resolved, identity: { name, sha256: hash.digest('hex') } };
  } catch {
    throw new Error(`Cannot fingerprint synthetic fixture dump ${name}`);
  }
}

export type FixtureDump = Awaited<ReturnType<typeof fixtureDump>>;

export async function walInputs({ w1Fixture, rebuildFixture }: ReturnType<typeof walOptions>) {
  const rebuild = rebuildFixture && await fixtureDump(rebuildFixture);
  if (!w1Fixture) return { rebuild, w1: undefined };
  const name = 'case.json';
  let raw: Buffer;
  try {
    raw = readFileSync(join(w1Fixture, name));
  } catch {
    throw new Error(`Cannot read W1 fixture ${name}`);
  }
  const w1 = {
    dump: await fixtureDump(join(w1Fixture, 'fixture.dump')),
    caseFile: { name, sha256: createHash('sha256').update(raw).digest('hex') },
    caseJson: raw.toString('utf8'),
  };
  return { rebuild, w1 };
}
