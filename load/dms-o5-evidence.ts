export type OfferedRound = { member: number; retained: number; at: number; lanes: string[]; recoveryExhausted?: true };
type O5Point = { value: number; tags: Record<string, string> };

export function recordO5Point(rounds: Map<string, OfferedRound>, { value: at, tags }: O5Point, from: number, to: number) {
  // The old per-load start also described notice no-ops. Only a scheduled
  // due marker opens a round, and its timestamp associates all later points.
  if (at < from || at >= to || tags.lane === 'start') return;
  const member = Number(tags.member), retained = Number(tags.retained);
  if (!Number.isSafeInteger(at) || !/^\d+$/.test(tags.member) || !Number.isSafeInteger(member) ||
      !/^\d+$/.test(tags.retained) || !Number.isSafeInteger(retained)) throw new Error('Malformed O5 Member/start evidence');
  const key = member+':'+at;
  const round = rounds.get(key);
  if (tags.lane === 'due') {
    if (round) throw new Error('Duplicate O5 due marker for Member '+member);
    rounds.set(key, { member, retained, at, lanes: [] });
  } else {
    if (!round || retained !== round.retained) throw new Error('Unmatched O5 lane evidence for Member '+member);
    if (tags.lane === 'recovery-exhausted') {
      if (round.recoveryExhausted || retained !== 0 || round.lanes.filter(lane => lane === 'recovery').length !== 1) {
        throw new Error('Malformed O5 recovery exhaustion for Member '+member);
      }
      round.recoveryExhausted = true;
    } else round.lanes.push(tags.lane);
  }
}
