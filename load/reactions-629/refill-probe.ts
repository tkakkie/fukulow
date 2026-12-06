import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { command, docker, type Stack } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import type { PageRead, Position } from './http-replay.ts';
import type { MixedPage } from './mixed-overlay.ts';
import { checksum, type ReplayFixture } from './replay-fixture.ts';
import { roles } from './runner-stack.ts';
import { statementSources } from './statement-sources.ts';

const exec = promisify(execFile);
const separator = '\x1f';
const q = (value: string) => "'" + value.replaceAll("'", "''") + "'";

export function refillProbe(stack: Stack, arm: Arm, fixture: ReplayFixture, page: MixedPage) {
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
  const prepare = [`PREPARE refill (uuid,uuid,bigint,bigint,bigint) AS ${replay};`,
    `PREPARE recipients (uuid,uuid,uuid[],bigint[]) AS ${access};`].map(line => line.replace(/\s+/g, ' '));
  const connection = ['-h', '/var/run/postgresql', '-d', 'fukulow', '-U', roles.refill];
  function read(explain = '') {
    return command('docker', ['exec', '-i', stack.db, 'psql', '-XqAtw', '-F', separator,
      '-v', 'ON_ERROR_STOP=1', ...connection],
      [...prepare, explain + queries[0], '\\echo @recipients', explain + queries[1]].join('\n'));
  }
  function probe(): PageRead & { channel: string; sha256: string } {
    const output = read();
    const [rows, authorization] = output.split('\n@recipients\n');
    const positions = rows.split('\n').filter(Boolean).map(row => {
      const fields = row.split(separator);
      const kind = fields[arm === 'A' ? 2 : 1];
      const hydrated = arm === 'B' ? kind === 'create' && Boolean(fields[7]) :
        kind === 'create' ? Boolean(fields[12]) :
          kind === 'reaction' && Boolean(fields[24]) && (fields[25] === 't' || JSON.parse(fields[26] || 'null')?.length === 20);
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
    explain: () => read('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '),
    async benchmark(count: number, before: () => void, after: () => void) {
      const path = '/tmp/replay-' + randomUUID();
      const script = ['\\if :replay_iteration = 0', ...prepare,
        '\\endif', '\\set replay_iteration :replay_iteration + 1', ...queries].join('\n') + '\n';
      command('docker', ['exec', '-i', stack.db, 'sh', '-c', 'cat > "$1"', 'refill', path], script);
      try {
        before();
        const process = await exec('docker', ['exec', stack.db, 'pgbench', ...connection, '-n', '-M', 'simple', '-c', '1',
          '-j', '1', '-t', String(count), '-l', '--failures-detailed', '--verbose-errors', '--max-tries=1',
          '--log-prefix=' + path, '-D', 'replay_iteration=0', '-f', path], { timeout: 180000 }).then(
          ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
          error => ({ exitCode: error.code ?? null, stdout: error.stdout ?? '', stderr: error.stderr || error.message }),
        );
        after();
        const log = docker('exec', stack.db, 'sh', '-c',
          'for log in "$1".*; do if [ -f "$log" ]; then cat "$log" || exit; fi; done', 'refill', path);
        return { ...process, log };
      } finally {
        docker('exec', stack.db, 'sh', '-c', 'rm -f "$1" "$1".*', 'refill', path);
      }
    },
  };
}
