export function medianOfThree(samples: number[]): number {
  if (samples.length !== 3 || samples.some(sample => !Number.isFinite(sample) || sample <= 0)) {
    throw new Error('expected exactly three positive throughput samples');
  }
  return [...samples].sort((a, b) => a - b)[1];
}

export function comparison(previous: number | null, median: number) {
  const drop = previous === null ? null : (previous - median) / previous;
  return { drop_fraction: drop, step_over_5_percent: previous !== null && median < previous * 0.95 };
}

export function throughputRate(text: string, workers: number, rounds: number): number {
  const records = text.split('\n').filter(line => line.startsWith('{')).flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row.record === 'reconnect_probe' ? [row] : [];
    } catch {
      return [];
    }
  });
  if (records.length !== 1) throw new Error('expected exactly one probe summary');
  const [row] = records;
  if (row.phase !== 'throughput' || row.invalid !== false || row.completed !== true ||
    row.workers !== workers || row.rounds !== rounds || row.successes !== workers * rounds ||
    row.subscription_errors !== 0 || row.handshake_errors !== 0 || row.abnormal_disconnects !== 0 ||
    row.intended_refusals?.total !== 0 || (row.admission_rejections_1011 ?? 0) !== 0 ||
    (row.delivery_loss ?? 0) !== 0 || (row.authorization_violations ?? 0) !== 0 ||
    !Number.isFinite(row.successes_per_s) || row.successes_per_s <= 0) {
    throw new Error('incomplete or failed throughput sample');
  }
  return row.successes_per_s;
}
