// Validates the shared real-time contract fixtures, including cross-references the schema cannot express.
//   node web/scripts/realtime-fixtures.ts [dir]     exit 1 and print every problem when a fixture is invalid
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isObject, validateSchema, type Json, type Schema } from './json-schema-subset.ts'
import { defaultDir, expandSeqs, partitionScenarios, scenarioFiles, type Proposed, type SeqItem } from './realtime-scenarios.ts'

// ---------------------------------------------------------------------------------------------------------
// Cross-reference checks (what the schema cannot say)

/** A stable key for a ChannelRef: object properties are sorted, so the key does not depend on JSON property order. */
const channelKey = (ref: Json): string =>
  isObject(ref) ? JSON.stringify(Object.keys(ref).sort().map((k) => [k, ref[k]])) : JSON.stringify(ref)

// Topic, Reply and Unread projections run at the controller layer.
const plannedTypes = new Set(['load_unread', 'unread_result', 'fetch_unread', 'open_topic', 'load_main_timeline', 'main_timeline_result', 'fetch_main_timeline', 'main_timeline', 'open_reply_chain', 'load_reply_chain', 'reply_chain_result', 'reply_chain_failed', 'fetch_reply_chain'])
const plannedKeys = new Set(['unread', 'topic', 'topics', 'main_timeline', 'before_position', 'reply_to', 'reply_root_id', 'reply_chain'])

/** The path of the first planned term in a scenario, or null. */
function plannedTerm(value: Json, path: string, delivery = false, controller = false): string | null {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = plannedTerm(item, `${path}[${i}]`, delivery, controller)
      if (found) return found
    }
    return null
  }
  if (!isObject(value)) return null
  for (const [key, item] of Object.entries(value)) {
    if (plannedKeys.has(key) && !(controller && ['unread', 'topic', 'topics', 'main_timeline', 'as_of_seq', 'before_position', 'reply_to', 'reply_root_id', 'reply_chain'].includes(key)) && !(delivery && ['topic', 'as_of_seq', 'before_position', 'reply_to'].includes(key))) return `${path}.${key}`
    if ((key === 'type' || key === 'do') && plannedTypes.has(item as string) && !controller && !(delivery && item === 'main_timeline')) return `${path}.${key} ${String(item)}`
    if (key === 'covers' && Array.isArray(item) && item.some((r) => String(r).startsWith('P') && !(controller && ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'].includes(String(r))) && !(delivery && ['P1', 'P2', 'P5', 'P6', 'P7', 'P8'].includes(String(r))))) return `${path}.covers`
    const found = key === 'proposed' ? null : plannedTerm(item, `${path}.${key}`, delivery, controller)
    if (found) return found
  }
  return null
}

/** Main-timeline lines: positions strictly ascending, each Topic at most once. */
function checkLines(list: Json, where: string, errors: string[]) {
  if (!Array.isArray(list)) return
  const lines = list as Record<string, Json>[]
  const at = lines.map((l) => (l.created_seq ?? l.position) as number)
  if (!at.every((n, i) => i === 0 || n > at[i - 1])) errors.push(`${where}: line positions must be strictly ascending`)
  const topics = lines.flatMap((l) => (typeof l.topic === 'string' ? [l.topic] : []))
  if (new Set(topics).size !== topics.length) errors.push(`${where}: a Topic appears more than once`)
}

/** API timeline items use nested Message/Topic records, unlike client display lines. */
function checkItems(list: Json, where: string, errors: string[]) {
  if (!Array.isArray(list)) return
  checkLines(list.map((item) => item.kind === 'message'
    ? { created_seq: item.message.created_seq }
    : { topic: item.topic.name, position: item.topic.last_seq }), where, errors)
}

function checkSeqList(list: Json, where: string, errors: string[]) {
  if (!Array.isArray(list)) return
  if (expandSeqs(list as SeqItem[]) === null) errors.push(`${where}: seq list must be strictly ascending (ranges from <= to)`)
}

function checkMessageSpec(m: Record<string, Json>, where: string, errors: string[], singular = false) {
  const single = 'created_seq' in m
  const range = 'from' in m && 'to' in m
  if (single === range) errors.push(`${where}: give created_seq, or from and to`)
  if (single && ('from' in m || 'to' in m)) errors.push(`${where}: created_seq cannot be combined with from/to`)
  if (singular && range) errors.push(`${where}: a single message cannot be a range (use created_seq, or messages for a range)`)
  if (range && (m.to as number) < (m.from as number)) errors.push(`${where}: from must be <= to`)
}

function checkDelivery(s: Record<string, Json>, where: string, errors: string[]) {
  const setup = s.setup as Record<string, Json[]>
  const orgs = new Set(setup.organizations as string[])
  const members = new Map<string, string>()
  for (const m of setup.members as { id: string; organization: string }[]) {
    if (members.has(m.id)) errors.push(`${where}: duplicate member ${m.id}`)
    if (!orgs.has(m.organization)) errors.push(`${where}: member ${m.id} uses undeclared organization ${m.organization}`)
    members.set(m.id, m.organization)
  }
  const channels = new Map<string, { organization: string; count?: number }>()
  for (const c of setup.channels as { id: string; organization: string; creator: string; visibility: string; members?: string[]; count?: number }[]) {
    if (channels.has(c.id)) errors.push(`${where}: duplicate channel ${c.id}`)
    channels.set(c.id, c)
    if (c.visibility === 'public' && c.members !== undefined) errors.push(`${where}: public channel ${c.id} cannot specify members`)
    if (!orgs.has(c.organization)) errors.push(`${where}: channel ${c.id} uses undeclared organization ${c.organization}`)
    for (const member of [c.creator, ...(c.members ?? [])]) {
      if (members.get(member) !== c.organization) errors.push(`${where}: channel ${c.id} member ${member} is not in organization ${c.organization}`)
    }
  }
  const unknown = new Set((setup.unknown_channels ?? []) as string[])
  for (const u of unknown) if (channels.has(u)) errors.push(`${where}: ${u} is both a channel and an unknown channel`)

  const checkChannel = (ref: Json, at: string, allowUnknown = true) => {
    const refs = isObject(ref) ? [{ name: ref.group as string, k: [ref.from as number, ref.to as number] }] : [parseRef(ref as string)]
    for (const r of refs) {
      if (r.name === undefined) continue
      const decl = channels.get(r.name)
      if (!decl) {
        if (!(allowUnknown && unknown.has(r.name) && r.k === undefined)) errors.push(`${at}: undeclared channel ${r.name}`)
        continue
      }
      if (r.k === undefined && decl.count !== undefined) errors.push(`${at}: ${r.name} is a counted group, use ${r.name}#k or a range`)
      if (r.k !== undefined && decl.count === undefined) errors.push(`${at}: ${r.name} is not a counted group`)
      if (r.k !== undefined && decl.count !== undefined && (r.k[0] > r.k[1] || r.k[0] < 1 || r.k[1] > decl.count)) errors.push(`${at}: range outside 1..${decl.count}`)
    }
  }
  const parseRef = (ref: string): { name: string; k?: [number, number] } => {
    const [name, k] = ref.split('#')
    return k === undefined ? { name } : { name, k: [Number(k), Number(k)] }
  }

  const sockets = new Set<string>()
  const postLabels = new Set<string>()
  const held = new Set<string>()
  const steps = s.steps as Record<string, Json>[]
  steps.forEach((step, i) => {
    const at = `${where}.steps[${i}]`
    const member = (name: Json) => {
      if (typeof name === 'string' && !members.has(name)) errors.push(`${at}: undeclared member ${name}`)
    }
    const socket = (name: Json) => {
      if (typeof name === 'string' && !sockets.has(name)) errors.push(`${at}: socket ${name} is not connected`)
    }
    switch (step.do) {
      case 'connect':
        member(step.as)
        if (step.expect_handshake === undefined) {
          if (sockets.has(step.socket as string)) errors.push(`${at}: socket ${step.socket} already connected`)
          sockets.add(step.socket as string)
        }
        break
      case 'close_socket':
        socket(step.socket)
        sockets.delete(step.socket as string)
        break
      case 'subscribe':
      case 'unsubscribe':
        socket(step.socket)
        checkChannel(step.channel, at)
        break
      case 'post':
        member(step.as)
        checkChannel(step.channel, at, false)
        if (typeof step.reply_to === 'string' && !postLabels.has(step.reply_to)) errors.push(`${at}: reply_to ${step.reply_to} is not a label of an earlier post`)
        if (typeof step.label === 'string') {
          if (postLabels.has(step.label)) errors.push(`${at}: duplicate post label ${step.label}`)
          postLabels.add(step.label)
        }
        break
      case 'hold_replay':
        checkChannel(step.channel, at, false)
        held.add(channelKey(step.channel))
        break
      case 'await_replay_held':
      case 'release_replay':
        checkChannel(step.channel, at, false)
        if (!held.has(channelKey(step.channel))) errors.push(`${at}: no hold_replay for this channel before`)
        if (step.do === 'release_replay') held.delete(channelKey(step.channel))
        break
      case 'remove_membership':
        member(step.member)
        checkChannel(step.channel, at, false)
        break
      case 'sign_out':
        member(step.member)
        break
      case 'mark_read':
      case 'unread':
        member(step.as)
        checkChannel(step.channel, at, false)
        break
      case 'history':
        member(step.as)
        checkChannel(step.channel, at)
        checkSeqList((step.expect as Record<string, Json>).seqs, `${at}.expect.seqs`, errors)
        break
      case 'reply_chain': {
        member(step.as)
        checkChannel(step.channel, at, false)
        const expected = step.expect as Record<string, Json>
        for (const key of ['anchor', 'root']) {
          const label = key === 'anchor' ? step.anchor : expected.root
          if (typeof label === 'string' && !postLabels.has(label)) errors.push(`${at}: ${key} ${label} is not a label of an earlier post`)
        }
        checkSeqList(expected.seqs, `${at}.expect.seqs`, errors)
        break
      }
      case 'main_timeline':
        member(step.as)
        checkChannel(step.channel, at, false)
        checkItems((step.expect as Record<string, Json>).items, `${at}.expect.items`, errors)
        break
      case 'expect': {
        socket(step.socket)
        const events = step.events as Record<string, Json>[]
        events.forEach((e, j) => {
          const ea = `${at}.events[${j}]`
          if (e.type === 'silent' && j !== events.length - 1) errors.push(`${ea}: silent must be the last event`)
          if (e.type === 'message') {
            if (e.seqs === undefined && e.from_post === undefined) errors.push(`${ea}: message needs seqs or from_post`)
            if (Array.isArray(e.seqs) && e.seqs.length === 0) errors.push(`${ea}.seqs: message needs at least one seq when seqs is specified`)
            if (typeof e.from_post === 'string' && !postLabels.has(e.from_post)) errors.push(`${ea}: from_post ${e.from_post} is not a label of an earlier post`)
            checkSeqList(e.seqs, `${ea}.seqs`, errors)
          }
          if (e.channel !== undefined) checkChannel(e.channel, ea)
          if (e.type === 'silent') checkChannel((e.barrier as Record<string, Json>).channel, `${ea}.barrier`, false)
          if (e.type === 'error' && e.code === 'channel_not_found' && e.channel === undefined) errors.push(`${ea}: channel_not_found needs a channel`)
        })
        break
      }
    }
  })
  for (const label of held) errors.push(`${where}: replay held for ${label} is never released`)
}

const respondsTo: Record<string, string> = {
  ack: 'send',
  send_failed: 'send',
  history_result: 'fetch_history',
  events_result: 'fetch_history',
  history_failed: 'fetch_history',
  subscribed: 'subscribe',
  timer_elapsed: 'wait',
  membership_check_result: 'membership_check',
  main_timeline_result: 'fetch_main_timeline',
  unread_result: 'fetch_unread',
  reply_chain_result: 'fetch_reply_chain',
  reply_chain_failed: 'fetch_reply_chain',
}

function checkClient(s: Record<string, Json>, where: string, errors: string[]) {
  const labels = new Map<string, string>() // label -> effect type, for labels that are surely bound
  const declared = new Set<string>() // every label some pattern may bind (a label of one any_of alternative may stay unbound)
  const steps = s.steps as Record<string, Json>[]
  const patterns = (list: Json): Record<string, Json>[] =>
    ((list ?? []) as Record<string, Json>[]).flatMap((p) => (Array.isArray(p.any_of) ? (p.any_of as Record<string, Json>[]) : [p]))
  for (const [i, p] of patterns(s.never).entries()) {
    if (p.as !== undefined) errors.push(`${where}.never[${i}]: a never pattern cannot bind a label`)
  }
  steps.forEach((step, i) => {
    const at = `${where}.steps[${i}]`
    const input = step.input as Record<string, Json>
    const type = input.type as string
    if (type in respondsTo && input.respond_to !== undefined) {
      const bound = labels.get(input.respond_to as string)
      if (bound === undefined) errors.push(`${at}.input: respond_to ${input.respond_to} is not bound by an earlier step`)
      else if (bound !== respondsTo[type]) errors.push(`${at}.input: ${type} answers a ${respondsTo[type]} effect, but ${input.respond_to} is a ${bound} effect`)
    }
    if (isObject(input.message)) checkMessageSpec(input.message, `${at}.input.message`, errors, true)
    checkItems(input.items, `${at}.input.items`, errors)
    if (Array.isArray(input.messages)) {
      (input.messages as Record<string, Json>[]).forEach((m, j) => checkMessageSpec(m, `${at}.input.messages[${j}]`, errors))
      const flat = (input.messages as Record<string, Json>[]).flatMap((m) => ('created_seq' in m ? [m.created_seq as number] : 'to' in m ? [m.from as number, m.to as number] : []))
      if (!flat.every((n, j) => j === 0 || n > flat[j - 1])) errors.push(`${at}.input.messages: seqs must be ascending`)
    }
    const effects = (step.effects ?? {}) as Record<string, Json[]>
    for (const p of patterns(effects.forbidden)) if (p.as !== undefined) errors.push(`${at}.effects.forbidden: a forbidden pattern cannot bind a label`)
    const newlyBound = new Map<string, string>()
    for (const [r, requirement] of ((effects.required ?? []) as Record<string, Json>[]).entries()) {
      const alternatives = Array.isArray(requirement.any_of) ? (requirement.any_of as Record<string, Json>[]) : [requirement]
      if (Array.isArray(requirement.any_of) && alternatives.some((p) => p.times !== undefined)) {
        errors.push(`${at}.effects.required[${r}]: times is not allowed inside any_of (count the alternatives separately)`)
      }
      // Alternatives of one requirement may share a label (only one binds); duplicates are checked across requirements.
      const own = new Set(alternatives.flatMap((p) => (typeof p.as === 'string' ? [p.as] : [])))
      for (const label of own) {
        if (declared.has(label)) errors.push(`${at}.effects.required: duplicate label ${label}`)
        declared.add(label)
      }
      // Only the matched alternative binds at run time: a label is usable when every alternative binds it to the same effect type.
      const first = alternatives[0]
      if (typeof first.as === 'string' && first.times !== 0 && alternatives.every((p) => p.as === first.as && p.type === first.type)) newlyBound.set(first.as, first.type as string)
    }
    for (const [label, effectType] of newlyBound) labels.set(label, effectType)
    const channels = ((step.observe ?? {}) as { channels?: Record<string, Record<string, Json>> }).channels ?? {}
    for (const [name, observed] of Object.entries(channels)) {
      checkSeqList(observed.visible, `${at}.observe.channels.${name}.visible`, errors)
      if (isObject(observed.reply_chain)) checkSeqList(observed.reply_chain.visible, `${at}.observe.channels.${name}.reply_chain.visible`, errors)
      checkLines(observed.main_timeline, `${at}.observe.channels.${name}.main_timeline`, errors)
      for (const [topic, view] of Object.entries((observed.topics ?? {}) as Record<string, Record<string, Json>>)) {
        checkSeqList(view.visible, `${at}.observe.channels.${name}.topics.${topic}.visible`, errors)
      }
      for (const r of (observed.records ?? []) as { created_seq: number }[]) {
        if (observed.visible !== undefined && !expandSeqs(observed.visible as SeqItem[])?.includes(r.created_seq)) errors.push(`${at}.observe.channels.${name}.records: seq ${r.created_seq} is not in visible`)
      }
    }
  })
}

export type Problems = string[]

/** All problems of the fixture directory; an empty list means every fixture is valid. */
export function checkFixtures(dir: string = defaultDir): Problems {
  const errors: string[] = []
  let schema: Schema
  try {
    schema = JSON.parse(readFileSync(join(dir, 'schema.json'), 'utf8')) as Schema
  } catch (e) {
    return [`schema.json: ${(e as Error).message}`]
  }
  const ids = new Map<string, string>()
  let files = 0
  for (const kind of ['delivery', 'client'] as const) {
    let names: string[] = []
    try {
      names = readdirSync(join(dir, kind)).filter((n) => !n.startsWith('.'))
    } catch {
      errors.push(`${kind}/: directory is missing`)
    }
    for (const name of names.sort()) {
      const file = `${kind}/${name}`
      if (!name.endsWith('.json')) {
        errors.push(`${file}: only .json files belong here`)
        continue
      }
      files++
      let data: Json
      try {
        data = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      } catch (e) {
        errors.push(`${file}: invalid JSON (${(e as Error).message})`)
        continue
      }
      const problems = validateSchema(data, schema, schema)
      errors.push(...problems.map((p) => `${file}: ${p}`))
      if (problems.length > 0 || !isObject(data)) continue
      if (data.kind !== kind) errors.push(`${file}: kind "${String(data.kind)}" does not match the directory ${kind}/`)
      ;(data.scenarios as Record<string, Json>[]).forEach((scenario, i) => {
        const where = `${file}: scenarios[${i}] (${String(scenario.id)})`
        const isDelivery = 'setup' in scenario
        if (isDelivery !== (kind === 'delivery')) errors.push(`${where}: shape is a ${isDelivery ? 'delivery' : 'client'} scenario, but the file is in ${kind}/`)
        const previous = ids.get(scenario.id as string)
        if (previous) errors.push(`${where}: id also used in ${previous}`)
        ids.set(scenario.id as string, file)
        if (isDelivery) checkDelivery(scenario, where, errors)
        else checkClient(scenario, where, errors)
        // Implemented Topic vocabulary is allowed in delivery and controller scenarios.
        // Pure protocol scenarios and remaining planned rules stay gated.
        const planned = scenario.proposed === undefined
          ? plannedTerm(scenario, '$', isDelivery, !isDelivery && scenario.layer === 'controller')
          : null
        if (planned) errors.push(`${where}: ${planned} is planned vocabulary; mark the scenario proposed (owner Issue) until it is implemented`)
      })
    }
  }
  if (files === 0) errors.push('no fixture files found')
  return errors
}

if (import.meta.main) {
  const dir = process.argv[2] ? resolve(process.argv[2]) : defaultDir
  const problems = checkFixtures(dir)
  if (problems.length > 0) {
    console.error(`${problems.length} problem(s) in ${dir}:`)
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
  console.log(`realtime fixtures OK (${dir})`)
  for (const kind of ['delivery', 'client'] as const) {
    const all = [...scenarioFiles<{ id: string; proposed?: Proposed }>(kind, { jsonOnly: true, sorted: false }, dir)].flat()
    const { running, proposed } = partitionScenarios(all)
    console.log(`  ${kind}: ${running.length} running, ${proposed.length} proposed (not executed by production runners)`)
    for (const s of proposed) console.log(`    proposed ${s.id} (owner ${s.proposed!.owner.join(', ')})${s.proposed!.note ? `: ${s.proposed!.note}` : ''}`)
  }
}
