export const requestIdHeader = 'x-fukulow-request-id';
export const serverTimingHeader = 'server-timing';

export const requestId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
    ? value : undefined;

export function parseServerTiming(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const match = /^app;dur=(\d+(?:\.\d{1,3})?),[ \t]*pool;dur=(\d+(?:\.\d{1,3})?);desc="(\d+)",[ \t]*hold;dur=(\d+(?:\.\d{1,3})?)$/
    .exec(value);
  if (match?.[0] !== value) return undefined;
  const [appMs, poolWaitMs, checkouts, holdMs] = match.slice(1).map(Number);
  if (![appMs, poolWaitMs, holdMs].every(Number.isFinite) || !Number.isSafeInteger(checkouts)) return undefined;
  return { appMs, poolWaitMs, checkouts, holdMs };
}

export type AppTiming = NonNullable<ReturnType<typeof parseServerTiming>>;

export function readTimingHeaders(headers: Record<string, unknown>) {
  const id = headers[requestIdHeader];
  const serverTiming = headers[serverTimingHeader];
  return {
    requestId: requestId(id),
    app: parseServerTiming(serverTiming),
    present: id !== undefined || serverTiming !== undefined,
  };
}
