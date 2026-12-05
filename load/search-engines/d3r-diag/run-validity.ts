import type { Measurement } from './measurement.ts';
import { cellId, type Cell } from './plan.ts';
import { keyOf } from './records.ts';
import { allPresent, coldReads, sufficientM } from './validity.ts';

export function verifyRun(context: Pick<Measurement, 'check' | 'records' | 'isolated'>,
  schedule: {kind: 'cell'; cell: Cell}[][], coldQueries: string[],
  mQualified: number, phase: 'W1' | 'V', includeV4: boolean) {
  const included = (cell: Cell) => includeV4 || cell.variant !== 'V4';
  const planned = schedule.flatMap((cycle, i) => cycle.flatMap(({cell}) => {
    if (!included(cell)) return [];
    if (phase === 'V') return !cell.a || cell.query === 'T4a' ? [] :
      ['P', 'A'].map(block => `V/${i + 1}/${cellId(cell)}/${block}`);
    return ['P', ...(cell.a ? ['A'] : []), ...(cell.t1395 ? ['T'] : [])].map(block => `W1/${i + 1}/${cellId(cell)}/${block}`);
  }));
  const records = context.records.filter(record => record.phase === phase && included(record.cell));
  const observed = records.map(keyOf);
  context.check(`No missing or duplicate run blocks (${phase})`, allPresent(planned, observed), {planned, observed}, false);
  const cold: Record<string, number[]> = {};
  for (const r of records) {
    const read = r.block === 'P' ? r.data.production[0]?.stats.sharedRead :
      r.data.cold?.facts?.sharedReads ?? r.data.cold?.stats.sharedRead;
    if (read !== undefined) (cold[`${r.phase}/${cellId(r.cell)}/${r.block}`] ??= []).push(read);
    context.check(`Production and warm sample counts ${keyOf(r)}`, r.block === 'P' ?
      r.data.production.length === 4 && (!r.cell.p1394 || r.data.warmOff.length === 3 && !!r.data.warmOn) :
      !!r.data.cold && (r.block === 'A' ? r.phase === 'V' || !!r.data.selection :
        r.data.warmOff.length === 3 && !!r.data.warmOn), undefined, false);
  }
  for (const id of phase === 'W1' ? coldQueries : []) {
    const samples = context.isolated[id] ?? [];
    cold[`S-sel/${id}`] = samples.flatMap(s => s.facts ? [s.facts.sharedReads] : []);
  }
  for (const [name, reads] of Object.entries(cold)) {
    context.check(`Cold shared read blocks ${name}`, reads.length === 3 && coldReads(reads), reads, false);
  }
  if (phase === 'W1') context.check('At least three matching gram levels at 224 Channels',
    sufficientM(mQualified), mQualified, false, 1395);
}
