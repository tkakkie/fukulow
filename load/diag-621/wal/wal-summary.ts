import type { runWindow } from '../../sql-probes/515-send/window.ts';
import type { walOrder } from './wal-options.ts';

type WindowSummary = Awaited<ReturnType<typeof runWindow>>;
type Sample = Pick<WindowSummary, 'body' | 'termHex' | 'verifiedCommits' | 'appPhasesMs'> & {
  terms: Pick<WindowSummary['terms'], 'total'>;
  runWal: Pick<WindowSummary['runWal'], 'lsnBytesPerVerifiedCommit'>;
};

export function walReporter(order: ReturnType<typeof walOrder>) {
  const samples = new Map<string, Sample>();
  return {
    record(id: string, sample: Sample) {
      const window = order.find(entry => entry.id === id);
      if (!window || window.body !== sample.body || samples.has(id)) throw new Error(`INVALID WAL window ${id}`);
      const paired = order.find(entry => entry.body === window.body && entry.withoutMaintenance !== window.withoutMaintenance);
      const other = paired && samples.get(paired.id);
      const terms = sample.termHex, otherTerms = other?.termHex;
      if (other && (!terms?.length || !otherTerms || terms.length !== otherTerms.length ||
          terms.some((term, i) => term !== otherTerms[i])))
        throw new Error(`Committed term sets differ byte-for-byte between R and R-without-maintenance for ${window.body}`);
      samples.set(id, sample);
    },
    summary() {
      const rows = order.map(({ id, body, withoutMaintenance }) => {
        const sample = samples.get(id);
        if (!sample) throw new Error(`INVALID missing WAL window ${id}`);
        const arm = withoutMaintenance ? 'R-without-maintenance' : 'R';
        return { id, arm, body, verifiedCommits: sample.verifiedCommits, termRows: sample.terms.total,
          walBytesPerVerifiedCommit: sample.runWal.lsnBytesPerVerifiedCommit,
          termInsertMs: sample.appPhasesMs.term_insert, lockToCommitMs: sample.appPhasesMs.lock_to_commit };
      });
      return { order: order.map(window => window.id), rows };
    },
  };
}
