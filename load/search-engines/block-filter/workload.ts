import { isDeepStrictEqual } from 'node:util';
import { pageSize, type Position } from '../d3r/path.ts';
import { appQuery, type Target } from '../d3r-diag/psql.ts';
import { caches, classes, deepRankPerW1, scopes, type Class } from './config.ts';
import { scopedPredicate } from './fixture.ts';
import { accepted, makeCase, measure, withPages, type Case, type OraclePage, type Page, type Sample } from './search.ts';

export type History = 1 | 10;
export type Scope = typeof scopes[number];
export type Cache = typeof caches[number];
export type Cell = { history: History; scope: Scope; name: Class };
export type Proof = { restarted: boolean; dropped: boolean; postmaster?: string };
export type Verification = Cell & { passed: boolean; classified: boolean; query: Case;
  expected: OraclePage; actual: Page;
  live: number; pairSingles?: number[] };
export type Window = Cell & { cache: Cache; engine: 'block' | 'production'; primer: Sample[];
  batches: { cold?: Proof; samples: Sample[] }[] };
export const cellId = (cell: Cell) => [cell.history, cell.scope, cell.name].join('/');
export const windowId = (window: Window) => [window.engine, cellId(window), window.cache].join('/');
export const cells = (history: History): Cell[] => scopes.flatMap(scope =>
  (Object.keys(classes) as Class[]).map(name => ({ history, scope, name })));

export async function verifyWorkload(target: Target, history: History, channels: string[], smoke: boolean,
  record: (v: Verification) => void, checkActive: () => void, onCancelled: (c: Case) => Promise<void>) {
  const verified: Verification[] = [];
  await withPages(target, async (block, plain, sql) => {
    for (const cell of cells(history)) {
      checkActive();
      const { scope, name } = cell;
      const selected = channels.slice(0, scope);
      const first = makeCase(selected, await accepted(sql, target, classes[name]));
      let before: Position = first.before;
      if (name === 'deep') {
        const anchor = (await plain(first, smoke ? pageSize - 1 : history * deepRankPerW1 - 1)).rows[0];
        if (anchor) before = [anchor[1], anchor[0]];
      }
      const query = { ...first, before };
      const live = Number(await appQuery(sql, target, `SELECT count(*) FROM public.messages
        WHERE ${scopedPredicate(target.organization, selected)} AND NOT deleted;`));
      const expected = await plain(query);
      const pairSingles = name === 'pair'
        ? [await plain(makeCase(selected, [query.words[0]])), await plain(makeCase(selected, [query.words[1]]))]
          .map(page => page.count) : undefined;
      const count = expected.count;
      const isCommon = (n: number) => n >= live * .01;
      const classified = live > 0 && ({
        rare: count > 0 && count <= live * .01,
        absent: count === 0,
        common: isCommon(count),
        pair: pairSingles !== undefined && pairSingles.every(isCommon) && count > 0 && count <= Math.min(...pairSingles) * .1,
        long: count > 0 && [...query.words[0]].length >= 12,
        deep: before !== first.before && count >= pageSize + 1,
      })[name];
      const actual = await block(query);
      const item = { ...cell, query, expected, actual, live, pairSingles, classified,
        passed: isDeepStrictEqual(actual.rows, expected.rows) };
      record(item);
      verified.push(item);
    }
  }, onCancelled);
  return verified;
}

export async function timeWorkload(target: Target, verified: Verification[], batches: number,
  cold: () => Promise<Proof | undefined>, checkActive: () => void,
  record: (window: Window) => void, engine: Window['engine']) {
  for (const { history, scope, name, query } of verified) {
    for (const cache of caches) {
      checkActive();
      const primer = cache === 'warm' ? await measure(target, query, engine) : [];
      const samples: Window['batches'] = [];
      for (let batch = 0; batch < batches; batch++) {
        checkActive();
        const proof = cache === 'cold' ? await cold() : undefined;
        samples.push({ cold: proof, samples: await measure(target, query, engine) });
      }
      const window = { history, scope, name, cache, engine, primer, batches: samples };
      record(window);
      if ([...primer, ...samples.flatMap(batch => batch.samples)].some(sample => sample.status === 'invalid'))
        throw new Error(`Invalid psql sample in ${windowId(window)}`);
    }
  }
}
