import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { docker } from '../../slice5/stack.ts';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { measureArm, type ArmOptions } from './arm.ts';
import { claimHost, cleanup, idleContainers, idleWorkers, ubuntuHost, unmeasured } from './host.ts';
import { inspectPair, judge, type Arm, type Evidence } from './judge.ts';
import { options, order, usage, workload, type Options } from './options.ts';
import { files, summary } from './report.ts';
import { appImage, checkRunsDir, imageId, nodeImage, prepareSources } from './sources.ts';

export type RunEvidence<A> = Omit<Evidence, 'pairs'> & { pairs: A[][] };

type PairedOptions = Omit<Options, 'base' | 'candidate'>;
type RunConfig<A, R extends { verdict: string; invalid: string[] }> = {
  probe: string; hostLabel: string; hostProbe: string;
  resolveArms: () => Pick<Options, 'base' | 'candidate'>;
  order: typeof order; workload: typeof workload;
  measureArm: (options: ArmOptions) => Promise<A>;
  inspectPair: (pair: A[], sequence: readonly string[], evidence: RunEvidence<A>) => { invalid: string[] };
  judge: (evidence: RunEvidence<A>) => R;
  summary: (evidence: RunEvidence<A>, result: R) => string;
  provenance?: (evidence: RunEvidence<A>) => object;
  verifyProvenance?: () => void;
};

export async function runPaired<A, R extends { verdict: string; invalid: string[] }>(o: PairedOptions, config: RunConfig<A, R>) {
  checkRunsDir(o.runsDir);
  const id = randomUUID(), dir = join(o.runsDir, config.probe + '-' + o.mode + '-' + id);
  mkdirSync(dir, { mode: 0o700 });
  const artifacts = files(dir), smoke = o.mode === 'smoke', scope = o.mode === 'formal' ? 'FORMAL' : 'NOT EVIDENCE';
  const evidence: RunEvidence<A> = { mode: o.mode, base: '', candidate: '', pairs: [], errors: [],
    claimed: false, released: false, placement: false, frequency: false, cleaned: false };
  const plan = config.workload(o.mode);
  console.log(scope + ' · ' + dir);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  let scratch: string | undefined, host: Awaited<ReturnType<typeof ubuntuHost>> | undefined, claim: ReturnType<typeof claimHost> | undefined;
  let startedArms = false, clean = true;
  let sourceRecord: object | undefined;
  const guard = (project?: string) => {
    abort.signal.throwIfAborted();
    if (smoke) return;
    claim!.verify();
    idleWorkers();
    const rows = docker('ps', '--format', '{{.ID}} {{.Label "com.docker.compose.project"}}').split('\n').filter(Boolean);
    if (rows.some(row => !project || row.split(' ')[1] !== project)) throw new Error('Other Docker containers are running');
  };
  try {
    Object.assign(evidence, config.resolveArms());
    if (platform() !== (smoke ? 'darwin' : 'linux')) throw new Error(smoke ? 'Smoke requires macOS' : 'Measurement requires Ubuntu');
    if (!smoke) {
      claim = claimHost(o.runsDir, id, config.hostLabel, config.hostProbe);
      evidence.claimed = true;
      idleContainers();
      guard();
      host = await ubuntuHost(dir, id, o.helper!, artifacts, abort.signal);
    }
    scratch = mkdtempSync(join(smoke ? '/private/tmp' : realpathSync(tmpdir()), 'fk' + config.probe + '-'));
    const sources = prepareSources({ ...o, base: evidence.base, candidate: evidence.candidate }, scratch, false, config.probe);
    evidence.loadSha256 = sources.loadSha256;
    const image = { base: appImage(sources.arms.base, config.probe), candidate: appImage(sources.arms.candidate, config.probe) };
    const postgresId = imageId(sources.pgImage), httpClientId = smoke ? undefined : imageId(nodeImage);
    // PostgreSQL is referenced by its digest in compose. Clients may use the immutable image ID directly.
    sourceRecord = { ...sources, image, postgresId, httpClientId, node: process.version, ...config.provenance?.(evidence) };
    artifacts.json('sources.json', sourceRecord);
    for (const [index, sequence] of config.order(o.mode).entries()) {
      const pair: A[] = [];
      evidence.pairs.push(pair);
      for (const kind of sequence) {
        guard();
        const armName = 'pair-' + (index + 1) + '-' + kind;
        const armDir = join(dir, armName), armScratch = join(scratch, armName), project = 'fk' + config.probe + '-' + id + '-' + armName;
        mkdirSync(armDir, { mode: 0o700 });
        mkdirSync(armScratch, { mode: 0o700 });
        console.log(scope + ' · ' + armName);
        startedArms = true;
        try {
          const arm = await config.measureArm({ kind, source: sources.arms[kind], image: image[kind],
            pgImage: postgresId, pgId: postgresId, nodeId: httpClientId, dir: armDir, scratch: armScratch, project,
            scope, smoke, workload: plan, signal: abort.signal, guard,
            measure: path => host?.measure(files(path)) ?? unmeasured });
          pair.push(arm);
        } finally {
          try { cleanup(project + '-db'); }
          catch (error) {
            clean = false;
            evidence.errors.push(armName + ' cleanup · ' + captureErrorDetail(error));
          }
        }
        if (!clean) throw new Error('Arm teardown failed');
      }
      const checked = config.inspectPair(pair, sequence, evidence);
      if (checked.invalid.length) break;
    }
    guard();
    config.verifyProvenance?.();
    evidence.placement = !smoke;
  } catch (error) {
    evidence.errors.push(captureErrorDetail(error));
  } finally {
    if (!smoke && startedArms) {
      try { idleContainers(); } catch (error) { clean = false; evidence.errors.push(captureErrorDetail(error)); }
    }
    evidence.cleaned = clean;
    try {
      evidence.frequency = host?.finish() ?? false;
    } catch (error) { evidence.errors.push(captureErrorDetail(error)); }
    if (claim && clean) {
      try { claim.release(); evidence.released = true; }
      catch (error) { evidence.errors.push('HOST-BUSY release · ' + captureErrorDetail(error)); }
    }
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { evidence.errors.push('Scratch cleanup · ' + captureErrorDetail(error)); }
    }
    if (abort.signal.aborted) evidence.errors.push('Run interrupted');
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
  const result = config.judge(evidence);
  artifacts.json('results.json', { ...evidence, session: id, sources: sourceRecord, plan, result });
  artifacts.text('summary.md', config.summary(evidence, result));
  console.log(result.verdict + (result.invalid.length ? ' · ' + result.invalid.join(' · ') : ''));
  if (result.invalid.length) process.exitCode = 1;
}

if (import.meta.main) {
  if (process.argv.slice(2).includes('--help')) console.log('run.ts ' + usage);
  else {
    const o = options(process.argv.slice(2));
    await runPaired<Arm, ReturnType<typeof judge>>(o, {
      probe: '1579', hostLabel: 'channel-list', hostProbe: '1579-channel-list',
      resolveArms: () => ({ base: o.base, candidate: o.candidate }),
      order, workload, measureArm, inspectPair, judge, summary,
    });
  }
}
