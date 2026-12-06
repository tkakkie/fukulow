type Join<L, R> = { left: L[]; right: R[]; coverage: 'measured' | 'unavailable' | 'ambiguous' }
type Occurrence = { method: string; path: string; start: number; end: number | null }

export function joinOccurrences<L extends Occurrence, R extends Occurrence>(left: L[], right: R[]) {
  const key = ({ method, path }: Occurrence) => `${method} ${path}`
  const groups = new Map<string, { left: L[]; right: R[] }>()
  for (const [side, entries] of [['left', left], ['right', right]] as const) {
    for (const entry of entries) {
      const group = groups.get(key(entry)) ?? { left: [], right: [] }
      if (side === 'left') group.left.push(entry as L)
      else group.right.push(entry as R)
      groups.set(key(entry), group)
    }
  }
  return [...groups.values()].flatMap<Join<L, R>>(group => {
    const ls = group.left.sort((a, b) => a.start - b.start)
    const rs = group.right.sort((a, b) => a.start - b.start)
    const overlaps = (items: Occurrence[]) => items.some((item, i) =>
      i > 0 && (items[i - 1].end === null || items[i - 1].end! > item.start))
    if (!ls.length || !rs.length) {
      return [{ left: ls, right: rs, coverage: 'unavailable' as const }]
    }
    // Ordinal joins are defensible for sequential repeats only with coverage on both sides.
    if (ls.length !== rs.length || overlaps(ls) || overlaps(rs)) {
      return [{ left: ls, right: rs, coverage: 'ambiguous' as const }]
    }
    return ls.map((item, i) => ({ left: [item], right: [rs[i]], coverage: 'measured' as const }))
  })
}
