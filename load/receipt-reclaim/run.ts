import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { allowedCpus, parseCpuSets, type CpuSets } from '../harness-core/cpusets.ts';
import { matches796 } from '../harness-core/frequency-layout.ts';
import { assertNewOutput } from '../harness-core/host.ts';
import { hostRecord, linuxViolations } from '../harness-core/host-record.ts';
import { modeOf, stages, type Mode } from '../harness-core/stages.ts';
import { parseHostBusy } from '../launcher/host-busy.ts';
import { cells, completionSeconds, fixtureSeed, smoke } from './cells.ts';
import { overall, type Verdict } from './judge.ts';
import { macHostDescription, macRunId, recordMacHost, watchMacStarts } from './mac-host.ts';
import { measure } from './measure.ts';
import { provenance } from './provenance.ts';
import { stack, workloadLabel } from './stack.ts';

const summaryNonJsonLineLimit = 10;

const usage = `node load/receipt-reclaim/run.ts --smoke --image IMAGE --out NEW_DIRECTORY
Ubuntu launcher job (#883, workloadLabel "${workloadLabel}"):
  taskset -c CLIENT_CPUS node load/receipt-reclaim/run.ts (--rehearsal | --recorded)
    --image REPOSITORY@sha256:DIGEST --cpu-sets 'server=LIST;client=LIST;housekeeping=LIST' --out NEW_DIRECTORY
Mac (Docker Desktop, with FUKULOW_HOST_BUSY and FUKULOW_RUN_ID set):
  node load/receipt-reclaim/run.ts --host mac (--rehearsal | --recorded)
    --image REPOSITORY@sha256:DIGEST|sha256:IMAGE_ID --out NEW_DIRECTORY
Host defaults to ubuntu.`;

export function parseRunArgs(args: string[], { platform = process.platform, env = process.env } = {})
  : Omit<RunConfig, 'imageId'> | undefined {
  const { values } = parseArgs({ args, options: {
    smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, recorded: { type: 'boolean' },
    image: { type: 'string' }, out: { type: 'string' }, 'cpu-sets': { type: 'string' },
    host: { type: 'string', default: 'ubuntu' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.out || !values.image || values.image.startsWith('-')) throw new Error(usage);
  const mode = modeOf(values);
  const { host } = values;
  if (host !== 'ubuntu' && host !== 'mac') throw new Error('--host must be ubuntu or mac');
  const out = resolve(values.out);
  if (!outsideCheckout(out, process.cwd(), 'resolve')) throw new Error('Output must be outside the checkout');
  assertNewOutput(out);
  if (host === 'mac' && mode !== 'smoke') {
    const runId = macRunId(platform, values['cpu-sets'], values.image, env);
    return { mode, out, image: values.image, host, runId };
  }
  const sets = values['cpu-sets'] ? parseCpuSets(values['cpu-sets'], cpus().length) : undefined;
  const { FUKULOW_LAUNCH_JOB: job, FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_SESSION: session } = env;
  if (mode !== 'smoke') {
    if (platform !== 'linux' || !sets || !matches796(sets)) throw new Error('Full cells require the #796 Linux CPU layout');
    if (!job || !marker || !isAbsolute(marker) || !session) throw new Error('Full cells require an approved launcher job');
    const claim = parseHostBusy(readFileSync(marker, 'utf8'));
    if (claim?.session !== session || !claim.jobs.includes(job)) throw new Error('Launcher claim does not match this job');
    if (JSON.stringify(allowedCpus(readFileSync('/proc/self/status', 'utf8'))) !== JSON.stringify(sets.client))
      throw new Error('The harness must be pinned to the client CPUs');
    if (!/^.+@sha256:[0-9a-f]{64}$/.test(values.image)) throw new Error('Full cells require a server image pinned by repository digest');
  } else if (sets) {
    throw new Error('Run the local smoke without --cpu-sets');
  }
  return { mode, out, image: values.image, host, job, session, sets };
}

async function main() {
  const config = parseRunArgs(process.argv.slice(2));
  if (!config) return;
  const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', config.image], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const verdict = await run({ ...config, imageId });
  if (verdict !== 'PASS') process.exitCode = 1;
}

type RunConfig = {
  mode: Mode; out: string; image: string; imageId: string; job?: string; session?: string; sets?: CpuSets;
  host?: 'ubuntu' | 'mac'; runId?: string;
};

export async function run({ mode, out, image, imageId, job, session, sets, host = 'ubuntu', runId }: RunConfig,
  { measureCell = measure, recordHost = hostRecord, macDocker }: {
    measureCell?: typeof measure; recordHost?: typeof hostRecord; macDocker?: Parameters<typeof recordMacHost>[2];
  } = {}) {
  mkdirSync(out);
  const state = stages(out, mode, host === 'mac' ? runId : session);
  const hostDescription = host === 'mac' ? macHostDescription : undefined;
  const runLabel = host === 'mac' && mode !== 'smoke' ? randomUUID() : undefined;
  const createStack = runLabel === undefined ? undefined
    : (path: string, image: string) => stack(path, image, undefined, runLabel);
  const write = (name: string, data: unknown) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + '\n');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const results: {
    cell: string; verdict: Verdict; reasons: string[]; diagnostics: string; nonJsonLines?: Record<string, string[]>;
  }[] = [];
  let failed = true;
  let error: string | null = null;
  let verdict: Verdict;
  let macWatcher: ReturnType<typeof watchMacStarts> | undefined;
  try {
    if (runLabel !== undefined) {
      const before = await recordMacHost(runLabel, undefined, macDocker);
      write('host-before.json', before);
      if (before.violations.length) throw new Error(`Mac host preflight failed. ${before.violations.join('; ')}`);
      macWatcher = watchMacStarts(runLabel, before.at);
    } else {
      const before = recordHost(out);
      write('host-before.json', before);
      if (mode !== 'smoke' && linuxViolations(before).length) throw new Error('Host failed #796 preflight');
    }
    write('provenance.json', {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      files: provenance(), image: imageId, fixtureSeed, mode, job, session, sets,
      host, hostDescription, runId,
    });
    for (const cell of mode === 'smoke' ? [smoke] : cells) {
      controller.signal.throwIfAborted();
      state.enter(cell.id);
      const directory = join(out, cell.id);
      mkdirSync(directory);
      let cellSampling = false;
      const result = await measureCell(cell, directory, image, controller.signal, sets, () => {
        cellSampling = true;
        state.startSampling();
      }, createStack);
      write(`${cell.id}/result.json`, result);
      const j = result.judgment;
      const completion = j.initialBacklog?.completionMs;
      const reach = j.initialBacklog?.reachMs;
      const backlog = j.initialBacklog ? `, tagged reach ${reach == null ? 'unobserved' : (reach / 1000).toFixed(3) + ' s'}, completion ${completion == null ? 'unobserved' : (completion / 1000).toFixed(3) + ' s'}` : '';
      const diagnostics = `${j.sweeps.length - j.incomplete} complete sweeps, ${j.lateSweeps} late (+${j.lateExtraSeconds.toFixed(3)} s)${backlog}`;
      results.push({
        cell: cell.id, verdict: j.verdict, reasons: [...j.invalid, ...j.failures], diagnostics,
        nonJsonLines: 'diagnostics' in result ? result.diagnostics.nonJsonLines : undefined,
      });
      if (j.verdict === 'INVALID' && !cellSampling)
        throw new Error(`${cell.id} setup failed: ${j.invalid.join(', ')}`);
      state.done(cell.id);
    }
    if (runLabel === undefined) {
      const after = recordHost(out);
      write('host-after.json', after);
      if (mode !== 'smoke' && linuxViolations(after).length) throw new Error('Host failed #796 postflight');
    }
    failed = false;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : 'Unknown error';
  } finally {
    if (runLabel !== undefined && macWatcher !== undefined) {
      try {
        const after = await recordMacHost(runLabel, macWatcher, macDocker);
        write('host-after.json', after);
        if (after.violations.length) throw new Error(after.violations.join('; '));
      } catch (cause) {
        failed = true;
        const detail = cause instanceof Error ? cause.message : 'Unknown error';
        error = [error, `Mac host postflight failed. ${detail}`].filter(Boolean).join('\n');
      }
    }
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    verdict = failed ? 'INVALID' : mode === 'smoke' ? results[0].verdict
      : overall(results[0].verdict, results[1].verdict, results[2].verdict);
    write('summary.json', { mode, host, hostDescription, comparison: 'D6 comparison on the aligned sample (M = 2 s)', completionThresholdSeconds: completionSeconds, verdict, results, error });
    const summary = [
      `#883 ${mode} — ${verdict}`, 'D6 comparison on the aligned sample (M = 2 s).',
      ...(hostDescription ? [hostDescription] : mode !== 'smoke' ? ['Host: Ubuntu'] : []),
      `R1-D uses ${completionSeconds} s as this measurement's threshold. It carries no product guarantee.`,
      ...(mode !== 'recorded' ? ['This stage is for validation only.'] : []),
      ...results.flatMap(result => [
        `${result.cell} ${result.verdict} — ${result.diagnostics}`,
        ...result.reasons.map(reason => `  ${reason}`),
        ...Object.entries(result.nonJsonLines ?? {}).flatMap(([source, lines]) => lines.length ? [
          `  Non-JSON lines (${source}): ${lines.length}`,
          ...lines.slice(0, summaryNonJsonLineLimit).map(line => `    ${JSON.stringify(line)}`),
          ...(lines.length > summaryNonJsonLineLimit ? [`    ... and ${lines.length - summaryNonJsonLineLimit} more`] : []),
        ] : []),
      ]),
      ...(mode !== 'smoke' && results.find(result => result.cell === 'N0')?.verdict === 'PASS'
        ? ['The negative control did not detect backlog growth.'] : []),
      ...(error ? [error] : []),
    ].join('\n') + '\n';
    writeFileSync(join(out, 'summary.txt'), summary);
    state.write({ failed: failed || verdict !== 'PASS', interrupted: controller.signal.aborted, invalidEvidence: verdict === 'INVALID' });
    console.log(summary.trimEnd());
  }
  return verdict;
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
