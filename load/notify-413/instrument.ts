import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function edit(root: string, file: string, replacements: [string, string][]) {
  const path = join(root, file);
  let source = readFileSync(path, 'utf8');
  for (const [original, replacement] of replacements) {
    if (source.split(original).length !== 2) throw new Error(`Observer anchor drift: ${file} / ${original}`);
    source = source.replace(original, () => replacement);
  }
  writeFileSync(path, source);
}

// Applied only to the separate browser observer build from the pinned archive.
export function instrument(root: string) {
  const trace = 'globalThis.__notify413';
  edit(root, 'client-core/src/activity_reads.rs', [
    ['    pub fn idle(&self) -> bool {', '    pub fn notify_queued(&self) -> bool {\n        self.queued || (!self.closed && self.due.is_some() && !self.in_flight())\n    }\n\n    pub fn idle(&self) -> bool {'],
  ]);
  edit(root, 'client-core/src/wasm/activity_reads.rs', [
    ['    pub fn idle(&self) -> bool {', '    pub fn notify_queued(&self) -> bool {\n        self.0.notify_queued()\n    }\n\n    pub fn idle(&self) -> bool {'],
  ]);
  edit(root, 'web/src/activity-reads-wasm.ts', [
    ['    inFlight: () => core.inFlight(),', '    inFlight: () => core.inFlight(),\n    notifyQueued: () => core.notify_queued(),'],
  ]);
  edit(root, 'web/src/activity-target.ts', [
    ['  canLoad?(): boolean', '  notifyTrace?: string\n  canLoad?(): boolean'],
    ['  const step = (input: Input) => core.step(input, Date.now())',
      `  const step = (input: Input) => {
    const effects = core.step(input, Date.now())
    if (options.notifyTrace !== undefined) ${trace}.width(options.notifyTrace, +core.inFlight(), +core.notifyQueued())
    return effects
  }`],
  ]);
  edit(root, 'web/src/sync.ts', [
    ['    state = core.get()\n    if (state.historyEpoch', `    state = core.get()
    for (const channel of result.changedChannels) {
      const view = state.channels[channel]
      ${trace}.width(channel, +(view?.fill !== undefined), +(view?.wait !== undefined), true)
    }
    if (state.historyEpoch`],
  ]);
  const delivery = readFileSync(join(root, 'web/src/notification-delivery.ts'), 'utf8');
  if (delivery.includes('const target = createActivityTarget<void>({')) instrumentDrain(root, trace);
  else instrumentSinglePage(root, trace);
}

function instrumentDrain(root: string, trace: string) {
  edit(root, 'web/src/notification-delivery.ts', [
    ['    const positions = new WasmNotificationPositions(row.as_of_seq)',
      `    const positions = new WasmNotificationPositions(row.as_of_seq)
    ${trace}.baseline(id, row.as_of_seq, row.read_seq)`],
    ['    const target = createActivityTarget<void>({',
      '    const target = createActivityTarget<void>({\n      notifyTrace: id,'],
    ['      clearTimeout(timer)\n      timer = setTimeout(() => {\n        timer = undefined',
      `      clearTimeout(timer)
      ${trace}.notificationDemand(id, true)
      timer = setTimeout(() => {
        timer = undefined
        ${trace}.notificationDemand(id, false)`],
    ['        clearTimeout(timer)\n        timer = undefined',
      `        clearTimeout(timer)
        timer = undefined
        ${trace}.notificationDemand(id, false)`],
    ['          const result = await options.readEvents(id, { after_seq: after, history_generation: history, limit: PAGE_SIZE }, signal, stillCurrent)',
      `          const pending = options.readEvents(id, { after_seq: after, history_generation: history, limit: PAGE_SIZE }, signal, stillCurrent)
          const traceId = ${trace}.notificationRead(id)
          const result = await pending
          if (stillCurrent()) ${trace}.floor(traceId, positions.floor())`],
    ['          for (const event of events) decide(event)',
      `          for (const event of events) decide(event)
          ${trace}.accepted(traceId, positions.floor(), last)`],
  ]);
  edit(root, 'web/src/notification-session.ts', [
    ['  const sessionCheck = createActivityTarget<typeof pendingShows>({',
      '  const sessionCheck = createActivityTarget<{ shows: typeof pendingShows; id?: string }>({\n    notifyTrace: "me",'],
    ['if (!shows.length) return { ok: true, data: shows }',
      'if (!shows.length) return { ok: true, data: { shows } }'],
    ['      const result = await readSession(signal)',
      `      const pending = readSession(signal)
      const id = ${trace}.latest("me")
      ${trace}.gate(id, shows.length)
      const result = await pending`],
    ['if (!acceptsSession(result)) return { ok: true, data: [] }',
      'if (!acceptsSession(result)) return { ok: true, data: { shows: [], id } }'],
    ['return result.ok ? { ok: true, data: shows } : result',
      'return result.ok ? { ok: true, data: { shows, id } } : result'],
    ['    accept(shows) {\n      pendingShows.splice(0, shows.length)\n      for (const entry of shows) entry.show()',
      `    accept({ shows, id }) {
      pendingShows.splice(0, shows.length)
      const before = ${trace}.noticeCount()
      for (const entry of shows) entry.show()
      if (id !== undefined) ${trace}.dispatched(id, ${trace}.noticeCount() - before)`],
  ]);
}

function instrumentSinglePage(root: string, trace: string) {
  edit(root, 'web/src/notification-delivery.ts', [
    ['type EventPage = { events: NotificationEvent[]; skipThrough?: number }',
      'type EventPage = { events: NotificationEvent[]; skipThrough?: number; traceId: string }'],
    ['    const positions = new WasmNotificationPositions(row.as_of_seq)',
      `    const positions = new WasmNotificationPositions(row.as_of_seq)
    ${trace}.baseline(id, row.as_of_seq, row.read_seq)`],
    ['    const target = createActivityTarget<EventPage | null>({',
      '    const target = createActivityTarget<EventPage | null>({\n      notifyTrace: id,'],
    ['        const result = await options.readEvents(id, { after_seq: after, history_generation: history, limit: PAGE_SIZE },\n          signal, () => current() && lifetime === issued && !signal.aborted)',
      `        const pending = options.readEvents(id, { after_seq: after, history_generation: history, limit: PAGE_SIZE },
          signal, () => current() && lifetime === issued && !signal.aborted)
        const traceId = ${trace}.notificationRead(id)
        const result = await pending
        if (active && lifetime === issued && !signal.aborted) ${trace}.floor(traceId, positions.floor())`],
    ['skipThrough: page.has_more ? Math.max(watermark, last) : undefined',
      'skipThrough: page.has_more ? Math.max(watermark, last) : undefined, traceId'],
    ['        if (page.skipThrough !== undefined) positions.advance(page.skipThrough)',
      `        const beforeSkip = positions.floor()
        if (page.skipThrough !== undefined) positions.advance(page.skipThrough)
        ${trace}.accepted(page.traceId, positions.floor(), beforeSkip, page.skipThrough)`],
  ]);
  edit(root, 'web/src/notification-session.ts', [
    ['  const sessionCheck = createActivityTarget<(() => void)[]>({',
      '  const sessionCheck = createActivityTarget<{ shows: (() => void)[]; id: string }>({\n    notifyTrace: "me",'],
    ['      const result = await readSession(signal)',
      `      const pending = readSession(signal)
      const id = ${trace}.latest("me")
      ${trace}.gate(id, shows.length)
      const result = await pending`],
    ['      return { ok: true, data: acceptsSession(result) && result.ok ? shows : [] }',
      '      return { ok: true, data: { shows: acceptsSession(result) && result.ok ? shows : [], id } }'],
    ['    accept(shows) { for (const show of shows) show() },',
      `    accept({ shows, id }) {
      const before = ${trace}.noticeCount()
      for (const show of shows) show()
      ${trace}.dispatched(id, ${trace}.noticeCount() - before)
    },`],
  ]);
}

export function prepareBot(root: string, main: string, workload: string) {
  const directory = join(root, 'load/bot/src');
  writeFileSync(join(directory, 'main.rs'), main);
  writeFileSync(join(directory, 'notify.rs'), workload);
  edit(root, 'load/bot/src/bot.rs', [
    ['        let timer = self',
      `        self.advance_observed(deliver, |_| {}).await
    }

    pub async fn advance_observed(&mut self, deliver: impl FnOnce(&ServerEvent) -> bool, observe: impl FnOnce(&Input)) -> Result<()> {
        let timer = self`],
    ['        match &input {', '        observe(&input);\n        match &input {'],
  ]);
}
