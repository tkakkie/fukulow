type Counters = Record<string, number | null>;

export function counterDeltas(current: Counters, previous?: Counters): Counters {
  return Object.fromEntries(Object.entries(current).map(([key, value]) => {
    const before = previous?.[key];
    return [key, value != null && before != null && value >= before ? value - before : null];
  }));
}
