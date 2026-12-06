import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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

function sidecar(dir: string, name: string) {
  try {
    const raw = readFileSync(join(dir, name));
    return { raw, identity: { name, sha256: createHash('sha256').update(raw).digest('hex') } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function rebuildFixtureMetadata(dump: FixtureDump) {
  const dir = dirname(dump.path);
  const meta = sidecar(dir, 'fixture-meta.json');
  const caseFile = sidecar(dir, 'case.json');
  if (!meta) return { caseFile: caseFile?.identity };
  const { rowCounts, sizesBytes } = JSON.parse(meta.raw.toString('utf8'));
  const messages = rowCounts?.messages, messageSearchTerms = rowCounts?.messageSearchTerms;
  if (![messages, messageSearchTerms].every(n => Number.isSafeInteger(n) && n > 0) ||
      sizesBytes?.dump !== statSync(dump.path).size)
    throw new Error('Invalid fixture-meta.json row counts or dump size');
  return { metaFile: meta.identity, caseFile: caseFile?.identity, expectedRows: { messages, messageSearchTerms } };
}

export async function walInputs({ w1Fixture, rebuildFixture }: ReturnType<typeof walOptions>) {
  const rebuild = rebuildFixture ? await fixtureDump(rebuildFixture) : undefined;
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
