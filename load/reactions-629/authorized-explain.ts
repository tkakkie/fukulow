import { command } from '../slice5/stack.ts';
import { config } from './config.ts';
import type { MixedPage } from './mixed-overlay.ts';
import type { ReplayArm } from './replay-calibration.ts';
import { roles } from './runner-stack.ts';
import { statementSources } from './statement-sources.ts';

export function authorizedExplain(input: ReplayArm, page: MixedPage) {
  const { fixture, stack, arm } = input;
  const [[member, revision]] = fixture.subscribers;
  const sql = statementSources(arm).get(config.replay.observer.statements.websocket.target[0].sql);
  if (!sql) throw new Error('Authorized EXPLAIN has no pinned page SQL');
  const limit = page.surface === 'websocket' ? page.limit : page.limit + 1;
  return command('docker', ['exec', '-i', stack.db, 'psql', '-XqAtw', '-h', '/var/run/postgresql', '-U', roles.refill,
    '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], `
    PREPARE replay (uuid,uuid,bigint,uuid,bigint,bigint,bigint) AS ${sql};
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    EXECUTE replay('${fixture.organization}','${member}',${revision},'${page.channel.id}',${page.afterSeq},${page.channel.tail},${limit});`);
}
