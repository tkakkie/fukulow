import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readSealed, sha256 } from '../harness-core/sealed-jsonl.ts';
import type { Session } from '../launcher/launcher.ts';
import { readBlockEvidence, type BlockEvidence } from './evidence.ts';
import { appCommit, label, seed, type Mode } from './plan.ts';
import { artifactHashes } from './seal.ts';
import { verdict } from './verdict.ts';

const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8');
const json = (dir: string, name: string) => JSON.parse(read(dir, name));

export function finalReport(mode: Mode, out: string, chain: string) {
  const problems: string[] = [];
  let blocks: BlockEvidence[] = [];
  const job = `notify413-${mode}`;
  const designation = mode === 'formal' ? 'FORMAL' : label;
  let session: Session | undefined;
  try {
    session = json(chain, 'session.json');
    if (!session || session.queue !== job || session.hostBusy !== 'released' || session.workloadProblems.length ||
        session.jobs.length !== 1 || session.jobs[0].name !== job || session.jobs[0].out !== out) {
      problems.push(`Launcher did not confirm the matching job and claim release (${session?.reason ?? 'no matching session'})`);
    }
    const clock = json(chain, `${job}-clock-events.json`);
    if (clock.launchSession !== session?.id || clock.ok !== true || clock.events.length) problems.push('Launcher clock evidence failed');
  } catch {
    problems.push(`Incomplete launcher evidence (${session?.reason ?? 'run missing or never started'})`);
  }
  try {
    const seal = json(out, 'seal.json');
    const raw = read(out, 'raw.jsonl');
    const provenance = readSealed(read(out, 'provenance.jsonl'), seal.provenanceSha256);
    const first = provenance[0];
    const last = provenance.at(-1);
    if (seal.mode !== mode || seal.designation !== designation || !session || session.id !== seal.session ||
        first.appCommit !== appCommit || first.seed !== seed || first.mode !== mode ||
        sha256(raw) !== seal.rawSha256 || !isDeepStrictEqual(artifactHashes(out), seal.artifacts)) {
      throw new Error('Provenance mismatch');
    }
    blocks = readBlockEvidence(raw, seal.rawSha256);
    problems.push(...last.problems);
  } catch { problems.push('Missing or mismatched harness evidence'); }
  const result = verdict(mode, blocks, problems);
  const expectedExit = result.status === 'PASS' ? 0 : 1;
  if (session?.jobs[0]?.exit !== expectedExit && result.status !== 'INVALID') {
    return { designation, ...verdict(mode, blocks, [...problems, 'Launcher exit differs from the sealed result']) };
  }
  return { designation, ...result };
}

if (import.meta.main) {
  const [mode, out, chain, ...extra] = process.argv.slice(2);
  if ((mode !== 'smoke' && mode !== 'rehearsal' && mode !== 'formal') || !out || !chain || extra.length) {
    throw new Error('report.ts smoke|rehearsal|formal <output> <chain-directory>');
  }
  const result = finalReport(mode, out, chain);
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'PASS') process.exitCode = 1;
}
