import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { summary } from '../1579-channel-list/report.ts';
import { runPaired } from '../1579-channel-list/run.ts';
import { measureArm } from './arm.ts';
import { checkLayout, emptyMutes } from './body.ts';
import { fixtureChannelIds } from './fixture.ts';
import { inspectPair, judge, limits, type Arm } from './judge.ts';
import { checkPlan, options, order, probe, usage, workload } from './options.ts';
import { resolveRevisions, serverDiff, verifyServerDiff } from './revisions.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) console.log('run.ts ' + usage);
else if (args.includes('--check')) {
  const { values } = parseArgs({ args, options: { check: { type: 'boolean' }, result: { type: 'string' } } });
  const revisions = resolveRevisions();
  const serverDiffSha256 = serverDiff(revisions);
  const channels = fixtureChannelIds();
  const base = Buffer.from(JSON.stringify({ generation: '0', sections: [], other_channel_ids: channels }));
  const body = checkLayout(base, channels, 'base');
  if (channels.length !== 200 || new Set(channels).size !== 200 ||
    body.sections !== 0 || Buffer.byteLength(emptyMutes) !== 23) throw new Error('Dry-run fixture or body contract differs');
  if (values.result) {
    const result = JSON.parse(readFileSync(values.result, 'utf8'));
    verifyServerDiff(result.sources?.serverDiffSha256);
  }
  console.log(JSON.stringify({ mode: 'CHECK', ...revisions, serverDiffSha256, ...checkPlan(), limits }, null, 2));
} else {
  let serverDiffSha256: string;
  await runPaired<Arm, ReturnType<typeof judge>>(options(args), {
    probe, hostLabel: 'sections', hostProbe: '1580-sections',
    resolveArms: resolveRevisions, order, workload, measureArm, inspectPair, judge,
    provenance: evidence => ({ serverDiffSha256: serverDiffSha256 = serverDiff(evidence) }),
    verifyProvenance: () => verifyServerDiff(serverDiffSha256),
    summary: (evidence, result) => {
      const lines = [summary(evidence, result, '#1580 GET /me/sections'), '| Pair | Variant | Hot reader Sections |', '|---:|---|---:|'];
      for (const [i, pair] of evidence.pairs.entries()) for (const arm of pair) {
        for (const [variant, m] of Object.entries(arm.measurements)) {
          const body = m.capture?.evidence ?? m.http.serial.memberResults[0]?.bodies[0];
          lines.push(`| ${i + 1} | ${variant} | ${body?.sections ?? '—'} |`);
        }
      }
      return lines.join('\n') + '\n';
    },
  });
}
