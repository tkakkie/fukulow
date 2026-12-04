// Runs the shared real-time client scenarios against a client under test.
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Message as WireMessage, ServerEvent, UnreadChannel } from '../src/api-schema.d.ts'
import { FIXTURE_GENERATION } from './client-core-ids.ts'
import { isObject, type Json } from './json-schema-subset.ts'

export const defaultDir = resolve(import.meta.dirname, '../../contract/realtime')

export type SeqItem = number | { from: number; to: number }

/** Expands a SeqList; null when it is not strictly ascending (or a range is reversed). */
export function expandSeqs(list: SeqItem[]): number[] | null {
  const out: number[] = []
  for (const item of list) {
    const [from, to] = typeof item === 'number' ? [item, item] : [item.from, item.to]
    if (to < from) return null
    for (let n = from; n <= to; n++) out.push(n)
  }
  return out.every((n, i) => i === 0 || n > out[i - 1]) ? out : null
}

export type Effect = { type: string; [field: string]: unknown }
export type Message = Omit<WireMessage, 'channel_id' | 'topic_id' | 'reply_to' | 'reply_root_id'> & { topic?: string; reply_to?: WireMessage['reply_to']; reply_root_id?: WireMessage['reply_root_id'] }
type MoveEvent = Extract<ServerEvent, { kind: 'move' }>
type MoveSpec = Pick<MoveEvent, 'seq' | 'root_id' | 'source_topic_id' | 'destination_topic_id' | 'operation_id'>
type EventSpec = { kind: 'move'; move: MoveSpec } | { kind: 'create' | 'edit' | 'delete'; seq: number; message: Message }
export const fixtureMove = (move: MoveSpec, channel: string, generation: string): MoveEvent => ({
  ...move, kind: 'move', type: 'message', channel_id: channel, version: move.seq, history_generation: generation,
})
export const fixtureEvents = (input: ResolvedInput, channel: string, generation: string,
  message: (m: Message, channel: string) => WireMessage): ServerEvent[] => input.events!.map(e => e.kind === 'move'
  ? fixtureMove(e.move, channel, generation) : { type: 'message', seq: e.seq, kind: e.kind, message: message(e.message, channel) })
/** The fixture input with respond_to replaced by the effect (as the client emitted it) it answers, and messages expanded. */
export type ResolvedInput = { type: string; respond_to?: Effect; message?: Message; messages?: Message[]; move?: MoveSpec; events?: EventSpec[]; [field: string]: unknown }
export type ObservedChannel = {
  unread?: Pick<UnreadChannel, 'as_of_seq' | 'read_seq' | 'main_unread_count' | 'unread_count'>
  state?: string
  cursor: number | null
  messages: Message[]
  pending: { client_message_id: string; state: string }[]
  main_timeline?: ({ created_seq: number } | { topic: string; position: number; message_count: number | null })[]
  topics?: Record<string, { visible: number[]; messages?: Message[] }>
  reply_chain?: {  root_id: string | null; topic?: string; visible: number[]; has_more: boolean; error?: boolean; messages?: Message[] }
}
export type Observed = { session?: string; organization?: string; channels: Record<string, ObservedChannel> }
/** What a client must provide to run fixtures. */
export type ClientUnderTest = { feed(input: ResolvedInput): Effect[]; observe(): Observed }

type Pattern = Record<string, Json>
type ClientStep = {
  input: Record<string, Json>
  only_if?: 'connect_pending' | 'socket_open'
  effects?: { required?: Pattern[]; forbidden?: Pattern[]; ordered?: boolean }
  observe?: { session?: string; organization?: string; channels?: Record<string, Record<string, Json>> }
}
export type Proposed = { owner: string[]; note?: string }
export type ClientScenario = { id: string; proposed?: Proposed; layer?: 'controller'; never?: Pattern[]; steps: ClientStep[] }

/** Production scenarios and proposed ones (validated; independent reference tests may still execute them). */
export function partitionScenarios<T extends { proposed?: Proposed }>(all: T[]): { running: T[]; proposed: T[] } {
  return { running: all.filter((s) => s.proposed === undefined), proposed: all.filter((s) => s.proposed !== undefined) }
}

export function expandMessage(spec: Record<string, Json>, channel?: string): Message[] {
  const seqs = 'created_seq' in spec ? [spec.created_seq as number] : Array.from({ length: (spec.to as number) - (spec.from as number) + 1 }, (_, i) => (spec.from as number) + i)
  return seqs.map((seq) => ({ history_generation: typeof spec.history_generation === 'string' ? spec.history_generation : FIXTURE_GENERATION,
    created_seq: seq, version: (spec.version as number | undefined) ?? seq, deleted: spec.deleted === true,
    ...(typeof spec.topic === 'string' ? { topic: spec.topic } : {}),
    ...(typeof spec.reply_to === 'string' ? { reply_to: spec.reply_to } : {}),
    ...(typeof spec.reply_root_id === 'string' ? { reply_root_id: spec.reply_root_id } : {}),
    id: (spec.id as string | undefined) ?? `id${seq}`,
    sender: (spec.sender as string | undefined) ?? 'other',
    client_message_id: (spec.client_message_id as string | undefined) ?? `auto-${channel ?? 'x'}-${seq}`,
    ...(spec.deleted ? {} : { body: (spec.body as string | undefined) ?? `m${seq}` }),
    created_at: (spec.created_at as string | undefined) ?? `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}Z`,
  }))
}

const matches = (effect: Effect, pattern: Pattern) =>
  Object.entries(pattern).every(([k, v]) => k === 'as' || k === 'times' || effect[k] === v)

/** Runs a client scenario; returns the failures (empty = the client satisfies the scenario). */
export function runClientScenario(scenario: ClientScenario, client: ClientUnderTest): string[] {
  const inputs = scenarioInputs(scenario)
  let next = inputs.next()
  while (!next.done) {
    const effects = client.feed(next.value)
    next = inputs.next({ effects, observation: client.observe() })
  }
  return next.value
}

/** The same assertions, with real asynchronous controller completions between inputs. */
export async function runClientScenarioAsync(scenario: ClientScenario, client: {
  feed(input: ResolvedInput): Promise<Effect[]>; observe(): Observed
}): Promise<string[]> {
  const inputs = scenarioInputs(scenario)
  let next = inputs.next()
  while (!next.done) {
    const effects = await client.feed(next.value)
    next = inputs.next({ effects, observation: client.observe() })
  }
  return next.value
}

function* scenarioInputs(scenario: ClientScenario): Generator<ResolvedInput, string[], { effects: Effect[]; observation: Observed }> {
  const failures: string[] = []
  const bound = new Map<string, Effect>()
  let connectPending = false
  let socketOpen = false
  for (const [index, step] of scenario.steps.entries()) {
    const at = `${scenario.id} step ${index + 1} (${String(step.input.type)})`
    if (step.only_if === 'connect_pending' && !connectPending) continue
    if (step.only_if === 'socket_open' && !socketOpen) continue
    const input: ResolvedInput = { ...step.input, type: step.input.type as string }
    if (typeof step.input.respond_to === 'string') {
      const effect = bound.get(step.input.respond_to)
      if (!effect) {
        failures.push(`${at}: no effect was bound to ${step.input.respond_to}`)
        continue
      }
      input.respond_to = effect
    }
    const channelOf = (effect?: Effect) => (effect?.channel as string | undefined) ?? (step.input.channel as string | undefined)
    if (isObject(step.input.message)) {
      const expanded = expandMessage(step.input.message, channelOf(input.respond_to))
      if (expanded.length !== 1) {
        failures.push(`${at}: input.message must be one Message, not a range`)
        continue
      }
      input.message = expanded[0]
    }
    if (Array.isArray(step.input.messages)) {
      input.messages = (step.input.messages as Record<string, Json>[]).flatMap((m) => expandMessage(m, channelOf(input.respond_to)))
    }
    if (Array.isArray(step.input.events)) {
      input.events = step.input.events.map((event: { seq: number; kind: string; message: Record<string, Json> }) => event.kind === 'move'
        ? event : { ...event, message: expandMessage(event.message, channelOf(input.respond_to))[0] }) as EventSpec[]
    }
    if (input.type === 'connection_ready') [connectPending, socketOpen] = [false, true]
    if (input.type === 'socket_closed') socketOpen = false
    const { effects: emitted, observation } = yield input
    if (emitted.some((e) => e.type === 'connect')) connectPending = true
    checkEffects(step, emitted, bound, at, failures)
    for (const p of scenario.never ?? []) {
      if (emitted.some((e) => matches(e, p))) failures.push(`${at}: emitted a never-effect ${JSON.stringify(p)}`)
    }
    if (step.observe) checkObservation(step.observe, observation, at, failures)
  }
  return failures
}

function checkEffects(step: ClientStep, emitted: Effect[], bound: Map<string, Effect>, at: string, failures: string[]) {
  const required = step.effects?.required ?? []
  const firstIndex: number[] = []
  for (const requirement of required) {
    const anyOf = Array.isArray(requirement.any_of)
    const options = anyOf ? (requirement.any_of as Pattern[]) : [requirement]
    const found = options.flatMap((p) => emitted.filter((e) => matches(e, p)).map((e) => ({ e, p })))
    if (!anyOf && requirement.times === 0) {
      if (found.length > 0) failures.push(`${at}: expected 0 of ${JSON.stringify(requirement)}, got ${found.length}`)
      continue
    }
    if (found.length === 0) {
      failures.push(`${at}: missing required effect ${JSON.stringify(requirement)}; emitted ${JSON.stringify(emitted)}`)
      continue
    }
    const { e, p } = found[0]
    if (!anyOf && typeof p.times === 'number' && found.length !== p.times) {
      failures.push(`${at}: expected ${p.times} of ${JSON.stringify(p)}, got ${found.length}`)
    }
    if (typeof p.as === 'string') bound.set(p.as, e)
    firstIndex.push(emitted.indexOf(e))
  }
  if (step.effects?.ordered && firstIndex.some((n, i) => i > 0 && n <= firstIndex[i - 1])) {
    failures.push(`${at}: required effects were not emitted in the listed order`)
  }
  for (const pattern of step.effects?.forbidden ?? []) {
    if (emitted.some((e) => matches(e, pattern))) failures.push(`${at}: emitted forbidden effect ${JSON.stringify(pattern)}`)
  }
}

function checkObservation(expected: NonNullable<ClientStep['observe']>, actual: Observed, at: string, failures: string[]) {
  if (expected.session !== undefined && actual.session !== expected.session) {
    failures.push(`${at}: session is ${String(actual.session)}, expected ${expected.session}`)
  }
  if (expected.organization !== undefined && actual.organization !== expected.organization) {
    failures.push(`${at}: organization is ${String(actual.organization)}, expected ${expected.organization}`)
  }
  for (const [name, want] of Object.entries(expected.channels ?? {})) {
    const got = actual.channels[name] ?? { cursor: null, messages: [], pending: [] }
    const where = `${at}: channel ${name}`
    if (want.unread !== undefined && !isDeepStrictEqual(got.unread, want.unread)) {
      failures.push(`${where} unread is ${JSON.stringify(got.unread)}, expected ${JSON.stringify(want.unread)}`)
    }
    if (want.state !== undefined && got.state !== want.state) failures.push(`${where} state is ${String(got.state)}, expected ${String(want.state)}`)
    if (want.cursor !== undefined && got.cursor !== want.cursor) failures.push(`${where} cursor is ${String(got.cursor)}, expected ${String(want.cursor)}`)
    if (want.visible !== undefined) {
      const wanted = expandSeqs(want.visible as SeqItem[]) ?? []
      const seen = got.messages.map((m) => m.created_seq)
      if (JSON.stringify(seen) !== JSON.stringify(wanted)) failures.push(`${where} visible is ${JSON.stringify(seen)}, expected ${JSON.stringify(wanted)}`)
    }
    if (want.main_timeline !== undefined && !isDeepStrictEqual(got.main_timeline, want.main_timeline)) {
      failures.push(`${where} main_timeline is ${JSON.stringify(got.main_timeline)}, expected ${JSON.stringify(want.main_timeline)}`)
    }
    for (const [topic, view] of Object.entries((want.topics ?? {}) as Record<string, { visible: SeqItem[]; records?: Record<string, Json>[] }>)) {
      const visible = got.topics?.[topic]?.visible
      checkRecords(view.records, got.topics?.[topic]?.messages ?? [], `${where} Topic ${topic}`, failures)
      const wanted = expandSeqs(view.visible)
      if (JSON.stringify(visible) !== JSON.stringify(wanted)) failures.push(`${where} Topic ${topic} visible is ${JSON.stringify(visible)}, expected ${JSON.stringify(wanted)}`)
    }
    if (isObject(want.reply_chain)) {
      const chain = got.reply_chain
      checkRecords(want.reply_chain.records as Record<string, Json>[] | undefined, chain?.messages ?? [], `${where} Reply chain`, failures)
      for (const [key, value] of Object.entries(want.reply_chain)) {
        if (key === 'records') continue
        const wanted = key === 'visible' ? expandSeqs(value as SeqItem[]) : value
        if (!isDeepStrictEqual(chain?.[key as keyof NonNullable<typeof chain>], wanted)) failures.push(`${where} reply_chain ${key} is ${JSON.stringify(chain)}, expected ${JSON.stringify(wanted)}`)
      }
    }
    if (want.pending !== undefined) {
      const key = (p: { client_message_id: unknown; state: unknown }) => `${String(p.client_message_id)}:${String(p.state)}`
      const seen = got.pending.map(key).sort()
      const wanted = (want.pending as { client_message_id: string; state: string }[]).map(key).sort()
      if (JSON.stringify(seen) !== JSON.stringify(wanted)) failures.push(`${where} pending is ${JSON.stringify(seen)}, expected ${JSON.stringify(wanted)}`)
    }
    checkRecords(want.records as Record<string, Json>[] | undefined, got.messages, where, failures)
  }
}

function checkRecords(checks: Record<string, Json>[] | undefined, messages: Message[], where: string, failures: string[]) {
    for (const check of checks ?? []) {
      const message = messages.find((m) => m.created_seq === check.created_seq)
      if (!message) {
        failures.push(`${where} holds no Message ${String(check.created_seq)}`)
        continue
      }
      for (const [k, v] of Object.entries(check)) {
        if (k === 'absent') { for (const field of v as string[]) if (field in message) failures.push(`${where} Message ${check.created_seq} unexpectedly holds ${field}`); continue }
        if (k !== 'created_seq' && (message as Record<string, unknown>)[k] !== v) failures.push(`${where} Message ${String(check.created_seq)} ${k} is ${String((message as Record<string, unknown>)[k])}, expected ${String(v)}`)
      }
    }
}

/** Which files of a fixture kind directory a loader reads. Each caller keeps the set it had before #866. */
type ScenarioFileSet = { jsonOnly: boolean; sorted: boolean }

/** The one scenario-file loader: yields each file's scenarios lazily, so a lookup stops at its first match. */
export function* scenarioFiles<T = ClientScenario>(kind: 'delivery' | 'client', set: ScenarioFileSet, dir: string = defaultDir): Generator<T[]> {
  let names = readdirSync(join(dir, kind))
  if (set.jsonOnly) names = names.filter((n) => n.endsWith('.json'))
  if (set.sorted) names = names.sort()
  for (const name of names) yield (JSON.parse(readFileSync(join(dir, kind, name), 'utf8')) as { scenarios: T[] }).scenarios
}

/** Every client scenario, `.json` files in name order (fixture clients, measurement traces). */
export const loadClientScenarios = (dir: string = defaultDir): ClientScenario[] =>
  [...scenarioFiles('client', { jsonOnly: true, sorted: true }, dir)].flat()

/** Loads one client scenario of the committed fixtures by id (for client runners). Reads every file name. */
export function loadClientScenario(id: string, dir: string = defaultDir): ClientScenario {
  for (const scenarios of scenarioFiles('client', { jsonOnly: false, sorted: false }, dir)) {
    const found = scenarios.find((s) => s.id === id)
    if (found) return found
  }
  throw new Error(`no client scenario ${id}`)
}
