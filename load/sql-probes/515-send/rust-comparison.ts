import { classification, runOrder, rustArms, type Body } from './config.ts';
import type { distribution } from './summary.ts';
import type { runWindow } from './window.ts';

export const timingNotes = [
  'B has no Search preparation or term INSERT. S has no separate preparation queue.',
  'S preparation combines normalization, gram generation, deduplication, PostgreSQL execution and the client round trip. Its Mention parsing is untimed.',
  'R preparation wait includes retained-set and worker admission plus blocking-pool dispatch. Worker time includes separately timed normalization and gram/dedup, plus Mention parsing and worker setup. Result assembly, join/resume and crossing into admission are untimed individually.',
  'The advisory-lock interval includes timeout setup and the database round trip. Lock-to-COMMIT spans both acknowledgments. Term INSERT includes argument encoding and the database round trip, including R’s array assembly.',
  'Channel and global holds span acquisition through release. Request decoding, queue reservation, task dispatch, pool checkout, transaction setup, permission and receipt rechecks, sequence allocation, Topic and Mention writes, notification and response serialization have no standalone phases. Some are included in preflight, permit hold, lock-to-COMMIT or HTTP latency.',
  'Statement WAL comes from pg_stat_statements. Nested WAL can overlap top-level WAL. Run WAL uses LSN advancement across the window and drain. COMMIT statement counters also include transactions outside the send write path.',
] as const;

const phases = ['channel_wait', 'channel_slot_hold', 'preparation_wait', 'preparation', 'normalization', 'gram_dedup',
  'global_wait', 'writer_slot_hold', 'advisory_lock_wait', 'lock_to_commit', 'term_insert', 'commit',
  'preflight', 'message_insert'] as const;
type Summary = Awaited<ReturnType<typeof runWindow>>;
type PhaseDistribution = ReturnType<typeof distribution>;

function metrics(window: Summary) {
  const { body, verifiedCommits, seconds, httpMs, terms, runWal, statements } = window;
  const statementWal: Record<string, number> = {};
  for (const { family, wal_bytes } of statements)
    statementWal[family] = (statementWal[family] ?? 0) + Number(wal_bytes);
  const actualRate = verifiedCommits / seconds;
  return { seconds, verifiedCommits, httpMs, phasesMs: Object.fromEntries(phases.map(name => [name, window.appPhasesMs[name] ?? null])),
    offeredPerSecond: window.offeredRate, verifiedSerialSendsPerSecond: body === 'short' ? null : actualRate,
    acceptedPerSecond: body === 'short' ? actualRate : null,
    termsPerVerifiedCommit: terms.perCommit, statementWalBytes: statementWal, statements,
    runWalBytes: runWal.lsnBytes, walBytesPerVerifiedCommit: runWal.lsnBytesPerVerifiedCommit };
}

export function rustComparison(windows: readonly Summary[]) {
  const order = runOrder(rustArms);
  if (windows.length !== order.length || order.some(({ arm, body }, i) => windows[i].arm !== arm || windows[i].body !== body))
    throw new Error('Missing, duplicated or out-of-order DIAGNOSTIC window summaries');
  const bodies = (['original', 'control', 'short'] as const).map((body, i) => {
    const [B, S, R] = windows.slice(i * rustArms.length, (i + 1) * rustArms.length);
    const s = S.termHex, r = R.termHex;
    if (!s?.length || !r || s.length !== r.length || s.some((term, j) => term !== r[j]))
      throw new Error(`Committed term sets differ byte-for-byte between S and R for ${body}`);
    return { body, matchingTermHex: s, arms: { B: metrics(B), S: metrics(S), R: metrics(R) } };
  });
  return { validity: 'VALID', timingNotes, bodies } as const;
}

type Comparison = ReturnType<typeof rustComparison> | { validity: 'INVALID'; reason: string };
const percentile = (d: PhaseDistribution | null) =>
  d === null ? '—' : [d.p50, d.p95, d.p99].map(value => value?.toFixed(3) ?? '—').join(' / ');
const bodyNames: Record<Body, string> = { original: 'P1 original', control: 'P1 control', short: 'P2 short' };

export function rustMarkdown(result: Comparison) {
  const lines = [`# ${classification} #515 SQL and Rust send probes`, '', `Validity **${result.validity}**`, ''];
  if (result.validity === 'INVALID') {
    lines.push(result.reason);
  } else {
    for (const { body, arms } of result.bodies) {
      const row = (label: string, format: (m: ReturnType<typeof metrics>) => string | number) =>
        `| ${label} | ${rustArms.map(arm => format(arms[arm])).join(' | ')} |`;
      lines.push(`## ${bodyNames[body]}`, '', '| Metric | B | S | R |', '|---|---:|---:|---:|',
        row('Verified commits', m => m.verifiedCommits),
        row(body === 'short' ? 'Accepted sends/s (offered 100/s)' : 'Verified serial sends/s',
          m => (m.acceptedPerSecond ?? m.verifiedSerialSendsPerSecond)?.toFixed(2) ?? '—'),
        row('HTTP p50 / p95 / p99 (ms)', m => percentile(m.httpMs)),
        ...phases.map(phase => row(`${phase} p50 / p95 / p99 (ms)`, m => percentile(m.phasesMs[phase]))),
        row('Terms per verified commit, p50 / p95 / p99', m => percentile(m.termsPerVerifiedCommit)),
        row('Run WAL (bytes)', m => m.runWalBytes),
        row('Run WAL per verified commit (bytes)', m => m.walBytesPerVerifiedCommit.toFixed(2)));
      const families = new Set(rustArms.flatMap(arm => Object.keys(arms[arm].statementWalBytes)));
      for (const family of families) lines.push(row(`Statement WAL (bytes), ${family}`, m => m.statementWalBytes[family] ?? '—'));
      lines.push('');
    }
  }
  lines.push('## Timing boundaries', '', ...timingNotes.map(note => `- ${note}`), '');
  return lines.join('\n');
}
