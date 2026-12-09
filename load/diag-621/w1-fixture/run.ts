import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSteps, fixtureSize, repo } from './build.ts';
import { query, readW1Case, scopedChannels } from './case.ts';
import { image, publish, settings, withPostgres } from './docker.ts';
import { parseFixtureArgs, usage } from './options.ts';
import { requireEmptyOut, withOutput } from './output.ts';

const artifacts = ['fixture.dump', 'case.json', 'fixture-meta.json'];
const containerPlan = `Start disposable ${image} on ${publish} with max_wal_size=${settings.max_wal_size}, jit=${settings.jit}`;
const casePlan = `Read the Organization, ${scopedChannels} scoped Channels and normalized query ${JSON.stringify(query)}`;

async function main(args: string[]) {
  const { out, scale, dryRun } = parseFixtureArgs(args);
  requireEmptyOut(out);
  const size = fixtureSize(scale);
  const steps = buildSteps(size);
  if (dryRun) {
    console.log([
      `W1 fixture plan (${scale}) for ${out}`, containerPlan, ...steps.map(([description]) => description),
      casePlan, 'Count rows and record database sizes and repo commit', 'Stream pg_dump -Fc from the container',
      'Remove the container and its volume (also on failure or interruption)', `Write ${artifacts.join(', ')}`,
    ].join('\n'));
    return;
  }

  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    controller.abort(new Error(`Fixture build interrupted by ${signal}`));
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    await withOutput(out, async staging => {
      const [dumpFile, caseFile, metaFile] = artifacts;
      const dumpPath = join(staging, dumpFile);
      console.log(containerPlan);
      await withPostgres(controller.signal, async db => {
        for (const [description, step] of steps) {
          console.log(description);
          await step(db);
        }

        console.log(casePlan);
        const test = await readW1Case(db);
        const { rowCounts, sizesBytes } = JSON.parse(await db.psql(readFileSync(new URL('fixture-stats.sql', import.meta.url), 'utf8')));
        const { baseMessages, churnBatchSize, churnBatches, ties } = size;
        if (rowCounts.organizations !== 2 || rowCounts.members !== 6 || rowCounts.channels !== 241 ||
            rowCounts.messages !== baseMessages + churnBatchSize * churnBatches + ties + 1 ||
            rowCounts.messageSearchTerms <= 0)
          throw new Error(`Unexpected #1303 fixture row counts: ${JSON.stringify(rowCounts)}`);
        console.log('Stream pg_dump -Fc from the container');
        await db.dump(dumpPath);
        writeFileSync(join(staging, caseFile), JSON.stringify(test, null, 2) + '\n');
        writeFileSync(join(staging, metaFile), JSON.stringify({
          commit, image, settings, scale, size, rowCounts, sizesBytes: { ...sizesBytes, dump: statSync(dumpPath).size },
        }, null, 2) + '\n');
      });
      controller.signal.throwIfAborted();
    });
    console.log(`Wrote ${artifacts.join(', ')} to ${out}`);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else {
    try {
      await main(process.argv.slice(2));
    } catch (error) {
      console.error(String(error));
      process.exitCode ||= 1;
    }
  }
}
