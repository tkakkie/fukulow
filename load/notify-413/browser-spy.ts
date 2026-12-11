/// <reference lib="dom" />
import type { Batch, Notice, Read, Width } from './evidence.ts';

export function browserSpy(pageIndex: number) {
  const reads: Read[] = [];
  const notices: Notice[] = [];
  const batches = new Map<string, Batch>();
  const widths = new Map<string, Width>();
  const notificationDemand = new Set<string>();
  const controllerWidths = new Map<string, [Width?, Width?]>();
  const baselines = new Map<string, { floor: number; read: number }>();
  const latest = new Map<string, string>();
  const byId = new Map<string, Read>();
  const errors: string[] = [];
  let counter = 0;
  const now = () => performance.timeOrigin + performance.now();

  Object.defineProperties(document, {
    visibilityState: { get: () => 'hidden' },
    hidden: { get: () => true },
  });
  const NativeNotification = Notification;
  // In a headless browser keep the native permission API but suppress OS UI.
  globalThis.Notification = class extends EventTarget {
    static get permission() { return NativeNotification.permission; }
    static requestPermission = NativeNotification.requestPermission.bind(NativeNotification);
    data: unknown;
    constructor(_title: string, options?: NotificationOptions) {
      super();
      this.data = options?.data;
      notices.push({ at: now(), tag: options?.tag ?? null, data: structuredClone(options?.data ?? null) });
    }
    close() { this.dispatchEvent(new Event('close')); }
  } as unknown as typeof Notification;

  const fetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const match = /^\/api\/v1\/orgs\/[^/]+\/channels\/([^/]+)\/events$/.exec(url.pathname);
    if (url.origin !== location.origin || (options?.method ?? (input instanceof Request ? input.method : 'GET')) !== 'GET' ||
        (!match && url.pathname !== '/api/v1/me')) return fetch(input, options);
    const channel = match?.[1];
    const id = `${pageIndex}-${++counter}`;
    const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('X-Notify413-Read', id);
    const row: Read = { id, at: now(), end: null, status: null, ...(channel && { channel, after: Number(url.searchParams.get('after_seq')) }) };
    byId.set(id, row);
    latest.set(channel ?? 'me', id);
    reads.push(row);
    return fetch(input, { ...options, headers }).then(response => {
      row.status = response.status;
      if (response.ok) {
        const json = response.json.bind(response);
        response.json = async () => {
          try {
            const body = await json();
            if (channel) {
              if (!Array.isArray(body.events) || typeof body.has_more !== 'boolean') {
                errors.push(`Malformed event response ${id}`);
              } else {
                row.events = body.events.length;
                row.last = body.events.at(-1)?.seq ?? row.after;
                row.hasMore = body.has_more;
                row.floor ??= null;
              }
            }
            return body;
          } finally { row.end = now(); }
        };
      } else row.end = now();
      return response;
    }, error => { row.end = now(); throw error; });
  };

  const getRead = (id: string) => {
    const read = byId.get(id);
    if (!read) throw new Error('Observer lost the request association');
    return read;
  };
  const observer = {
    notificationDemand(key: string, pending: boolean) {
      if (pending) notificationDemand.add(key);
      else notificationDemand.delete(key);
      const lane = controllerWidths.get(key)?.[0];
      observer.width(key, lane?.inFlight ?? 0, lane?.queued ?? 0);
    },
    width(key: string, inFlight: number, queued: number, sync = false) {
      const lanes = controllerWidths.get(key) ?? [];
      lanes[sync ? 1 : 0] = { inFlight, queued };
      controllerWidths.set(key, lanes);
      const width = widths.get(key) ?? { ...(key !== 'me' && { channel: key }), inFlight: 0, queued: 0 };
      width.inFlight = Math.max(width.inFlight, (lanes[0]?.inFlight ?? 0) + (lanes[1]?.inFlight ?? 0));
      width.queued = Math.max(width.queued, Math.max(lanes[0]?.queued ?? 0, Number(notificationDemand.has(key))) + (lanes[1]?.queued ?? 0));
      widths.set(key, width);
    },
    baseline(channel: string, floor: number, read: number) { baselines.set(channel, { floor, read }); },
    latest(key: string) {
      const id = latest.get(key);
      if (!id) throw new Error('Observer missed expected fetch');
      return id;
    },
    notificationRead(channel: string) {
      const id = observer.latest(channel);
      getRead(id).notification = true;
      return id;
    },
    floor(id: string, floor: number) { getRead(id).floor = floor; },
    accepted(id: string, floor: number, beforeSkip: number, skipThrough?: number) {
      const read = getRead(id);
      read.accepted = true;
      if (skipThrough !== undefined && skipThrough > beforeSkip) read.skipped = { last: beforeSkip, floor: skipThrough };
      read.floor = floor;
    },
    gate(id: string, candidates: number) {
      getRead(id).gated = 0;
      batches.set(id, { id, candidates, dispatched: 0 });
    },
    dispatched(id: string, dispatched: number) {
      const batch = batches.get(id);
      if (!batch) throw new Error('Observer lost the dispatch batch');
      batch.dispatched = dispatched;
      getRead(id).gated = dispatched;
    },
    noticeCount: () => notices.length,
    snapshot: () => ({ reads, notices, widths: [...widths.values()], baselines: [...baselines], batches: [...batches.values()], errors,
      hidden: document.visibilityState === 'hidden' && document.hidden, granted: Notification.permission === 'granted' }),
  };
  Object.assign(globalThis, { __notify413: observer });
  return observer;
}

export type Spy = ReturnType<typeof browserSpy>;
