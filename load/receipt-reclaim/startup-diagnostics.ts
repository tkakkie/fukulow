export function mergeStartupDiagnostics(previous: readonly string[], poll: readonly string[]): string[] {
  const remaining = new Map<string, number>();
  for (const line of previous) remaining.set(line, (remaining.get(line) ?? 0) + 1);

  const merged = [...previous];
  for (const line of poll) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else merged.push(line);
  }
  return merged;
}
