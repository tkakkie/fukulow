import { randomUUID } from 'node:crypto';
import { command, type Stack } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import type { PageRead, Position } from './http-replay.ts';
import type { HostStack } from './host-profile.ts';
import { boundedExec, commandBudget } from './bounded-exec.ts';
import type { MixedPage } from './mixed-overlay.ts';
import { refillScript, runWarmedRefill } from './refill-warmup.ts';
import { checksum, type ReplayFixture } from './replay-fixture.ts';
import { roles } from './runner-stack.ts';
import { statementSources } from './statement-sources.ts';
import { pgbenchPlacement, pgbenchPlacementCommand, refillSocket } from './ubuntu-refill.ts';

const separator = '\x1f';
const q = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const emojiCount = config.replay.fixture.emoji.count;

export function refillProbe(stack: Stack & HostStack, arm: Arm, fixture: ReplayFixture, page: MixedPage) {
  const { organization, subscribers } = fixture;
  const { channel, afterSeq, limit } = page;
  if (subscribers.length !== config.replay.sharedRefillSubscribers) throw new Error('Incomplete refill subscriber set');
  const sources = statementSources(arm);
  const [replay, access] = config.replay.observer.statements['shared-refill'].target.map(({ sql }) => sources.get(sql)!);
  const queries = [
    `EXECUTE refill(${q(organization)}, ${q(channel.id)}, ${afterSeq}, ${channel.tail}, ${limit});`,
    `EXECUTE recipients(${q(organization)}, ${q(channel.id)}, ${q('{' + subscribers.map(([id]) => id).join(',') + '}')},
      ${q('{' + subscribers.map(([, revision]) => revision).join(',') + '}')});`,
  ].map(line => line.replace(/\s+/g, ' '));
  // The pinned SQL can contain line comments.
  const prepare = [`PREPARE refill (uuid,uuid,bigint,bigint,bigint) AS ${replay};`,
    `PREPARE recipients (uuid,uuid,uuid[],bigint[]) AS ${access};`];
  const connection = ['-h', refillSocket, '-d', 'fukulow', '-U', roles.refill];
  const readArgs = ['exec', '-i', stack.db, 'psql', '-XqAtw', '-F', separator, '-v', 'ON_ERROR_STOP=1', ...connection];
  const readScript = (explain = '') =>
    [...prepare, explain + queries[0], '\\echo @recipients', explain + queries[1]].join('\n');
  function probe(): PageRead & { channel: string; sha256: string } {
    const output = command('docker', readArgs, readScript());
    const [rows, authorization] = output.split('\n@recipients\n');
    const positions = rows.split('\n').filter(Boolean).map(row => {
      const fields = row.split(separator);
      const kind = fields[arm === 'A' ? 2 : 1];
      // A projects edited_at before the Reaction state and returns parallel arrays.
      const hydrated = arm === 'B' ? kind === 'create' && Boolean(fields[7]) :
        kind === 'create' ? Boolean(fields[12]) :
          kind === 'reaction' && Boolean(fields[25]) && (fields[26] === 't' ||
            [fields[27], fields[28]].every(array => array?.slice(1, -1).split(',').length === emojiCount));
      return { seq: Number(fields[0]), kind: kind === 'reaction' ? 'reaction' : 'create', hydrated, bytes: 0 } satisfies Position;
    });
    const recipients = authorization?.split('\n').map(row => row.split(separator));
    const sqlSucceeded = recipients?.length === subscribers.length && subscribers.every(([id, revision]) =>
      recipients.filter(row => row[0] === id && row[1] === revision && row[2] === 't').length === 1);
    return { channel: channel.id, sha256: checksum(JSON.stringify([rows, authorization])),
      positions, outcome: { surface: 'shared-refill', afterSeq, requested: limit, throughSeq: channel.tail,
      positions, sqlSucceeded, transportError: false } };
  }
  return {
    probe,
    explain: (signal?: AbortSignal) =>
      boundedExec('docker', readArgs, commandBudget(signal), readScript('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ')),
    async benchmark(count: number, qualify: (signal: AbortSignal) => Promise<void>,
      before: () => void, after: () => void, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const path = '/tmp/replay-' + randomUUID();
      const script = refillScript(prepare, queries);
      const client = stack.refillClient ?? stack.db;
      const benchmark = stack.refillClient ? ['sh', '-c', pgbenchPlacementCommand, 'refill'] : ['pgbench'];
      let failed = false;
      try {
        await boundedExec('docker', ['exec', '-i', client, 'sh', '-c', 'cat > "$1"', 'refill', path], commandBudget(signal), script);
        const process = await runWarmedRefill(client, path, [...benchmark, ...connection, '-n', '-M', 'simple', '-c', '1',
          '-j', '1', '-t', String(count + 1), '-l', '--failures-detailed', '--verbose-errors', '--max-tries=1',
          '--log-prefix=' + path, '-D', 'replay_iteration=0', '-f', path], qualify, before, after, { signal });
        failed = process.exitCode !== 0;
        const log = await boundedExec('docker', ['exec', client, 'sh', '-c',
          'for log in "$1".*; do if [ -f "$log" ]; then cat "$log" || exit; fi; done', 'refill', path], commandBudget(signal));
        return { ...process, log, ...(stack.refillClient && { placement: pgbenchPlacement(process.stderr) }) };
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try {
          await boundedExec('docker', ['exec', client, 'sh', '-c', 'rm -f "$1" "$1".* "$1-pid"', 'refill', path], commandBudget());
        } catch (error) {
          if (!failed) throw error;
        }
      }
    },
  };
}
