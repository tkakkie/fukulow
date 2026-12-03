import assert from 'node:assert/strict';
import test from 'node:test';
import { channel, org, uuid } from './seed.ts';
import { allPages } from './d3r/engine.ts';
import { pageSize } from './d3r/path.ts';

function scriptedPages(pages: string[], normalized = '開発 API') {
  const calls: string[] = [];
  const app = async (text: string) => {
    calls.push(text);
    if (text.startsWith('BEGIN')) return [org(1), JSON.stringify([[channel(1, 0)], true]), JSON.stringify(normalized)].join('\n');
    if (text.startsWith('EXECUTE')) return pages.shift() ?? '';
    assert.equal(text, 'COMMIT;');
    return '';
  };
  return {calls, app};
}

test('production pagination consumes the lookahead once and uses the twentieth key', async () => {
  const at = '2026-01-01T00:00:00.000000Z';
  const lines = Array.from({length: pageSize + 1}, (_, i) => `${uuid(30 - i)}|${at}`);
  const {calls, app} = scriptedPages([lines.join('\n'), lines.at(-1)!]);
  const result = await allPages(app, [1, 2], '開発 API');
  assert.deepEqual(result.ids, lines.map(line => line.split('|')[0]));
  const executions = calls.filter(line => line.startsWith('EXECUTE'));
  assert.equal(executions.length, 2);
  assert.ok(executions[0].includes("ARRAY['API','開発']::text[], ARRAY['開発','API']"));
  assert.ok(executions[1].includes(`'${at}', '${uuid(11)}', 20`));
  const duplicate = scriptedPages([lines.join('\n'), lines[19]]);
  assert.ok((await allPages(duplicate.app, [1, 2], '開発 API')).paginationError);
  const rejected = scriptedPages([], '🦉');
  assert.equal((await allPages(rejected.app, [1, 2], '🦉')).rejection, 'search_query_too_short');
  assert.equal(rejected.calls.some(line => line.startsWith('EXECUTE')), false);
});
