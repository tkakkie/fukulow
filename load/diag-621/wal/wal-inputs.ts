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
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Setup failure: cannot read ${name}`);
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sidecarObject({ raw, identity }: NonNullable<ReturnType<typeof sidecar>>) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error(`Setup failure: malformed JSON in ${identity.name}`);
  }
  if (!isJsonObject(parsed)) throw new Error(`Setup failure: ${identity.name} must contain a JSON object`);
  return parsed;
}

type RebuildFixtureMetadata = {
  metaFile?: FixtureDump['identity'];
  caseFile?: FixtureDump['identity'];
  expectedRows?: { messages: number; messageSearchTerms: number };
  scale?: 'full';
};

function rebuildFixtureMetadata(dump: FixtureDump, requireW1: boolean): RebuildFixtureMetadata {
  const dir = dirname(dump.path);
  const meta = sidecar(dir, 'fixture-meta.json');
  const caseFile = sidecar(dir, 'case.json');
  if (requireW1) {
    if (!meta) throw new Error('Setup failure: --rebuild-only requires fixture-meta.json');
    if (!caseFile) throw new Error('Setup failure: --rebuild-only requires case.json');
    sidecarObject(caseFile);
  }
  if (!meta) return { caseFile: caseFile?.identity };
  const { rowCounts, sizesBytes, scale } = sidecarObject(meta);
  if (requireW1 && scale !== 'full') throw new Error('Setup failure: fixture-meta.json scale must be "full"');
  const { messages, messageSearchTerms } = isJsonObject(rowCounts) ? rowCounts : {};
  if (typeof messages !== 'number' || typeof messageSearchTerms !== 'number' ||
      ![messages, messageSearchTerms].every(n => Number.isSafeInteger(n) && n > 0) ||
      !isJsonObject(sizesBytes) || sizesBytes.dump !== statSync(dump.path).size)
    throw new Error('Setup failure: invalid fixture-meta.json row counts or dump size');
  return { metaFile: meta.identity, caseFile: caseFile?.identity, expectedRows: { messages, messageSearchTerms },
    ...(requireW1 && { scale: 'full' }) };
}

async function readRebuildFixture(path: string, requireW1: boolean) {
  if (requireW1 && basename(path) !== 'fixture.dump')
    throw new Error('Setup failure: --rebuild-only requires a W1 dump named fixture.dump');
  const dump = await fixtureDump(path);
  return { ...dump, metadata: rebuildFixtureMetadata(dump, requireW1) };
}

export type RebuildFixture = Awaited<ReturnType<typeof readRebuildFixture>>;

export async function walInputs({ w1Fixture, rebuildFixture, rebuildOnly }: ReturnType<typeof walOptions>) {
  const rebuild = rebuildFixture ? await readRebuildFixture(rebuildFixture, rebuildOnly) : undefined;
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
