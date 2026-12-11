/**
 * Pure matcher for filtering loaded Topics by name in the right panel (`docs/ui.md`).
 * Compares NFKC-normalized lowercase substrings without mutating items, preserving
 * activity order and unread metadata. Unnamed Topics (missing or empty name) stay
 * visible when the filter is empty and do not match any non-empty filter query.
 */

export function normalizeTopicFilterText(value: string): string {
  return value.normalize('NFKC').toLowerCase()
}

export function createTopicNameMatcher(query: string): (name: string | null | undefined) => boolean {
  if (query.length === 0) return () => true
  const needle = normalizeTopicFilterText(query)
  return (name) =>
    typeof name === 'string' && name.length > 0 && normalizeTopicFilterText(name).includes(needle)
}

export function matchesTopicName(name: string | null | undefined, query: string): boolean {
  return createTopicNameMatcher(query)(name)
}

export function filterLoadedTopics<T>(
  topics: readonly T[],
  query: string,
  getName: (topic: T) => string | null | undefined,
): T[] {
  if (query.length === 0) return [...topics]
  const matches = createTopicNameMatcher(query)
  return topics.filter((topic) => matches(getName(topic)))
}
