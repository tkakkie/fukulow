import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { prune, run, rustIdle, selectPrunable, type CacheEntry } from './actions-cache-prune.ts'

const now = Date.parse('2026-11-24T12:00:00Z')
const ago = (ms: number) => new Date(now - ms).toISOString()
const hour = 3_600_000
let id = 0
const entry = (key: string, created: number, accessed: number, ref = 'refs/heads/main'): CacheEntry =>
  ({ id: ++id, key, ref, size_in_bytes: 1, created_at: ago(created), last_accessed_at: ago(accessed) })
const keys = (list: CacheEntry[]) => list.map(item => item.key).sort()

test('deletes a superseded rust-cache key only once no run restored it for a day', () => {
  const old = entry('v0-rust-lint-Linux-x64-e8cccbc8-1e211b3d', 48 * hour, rustIdle + hour)
  const current = entry('v0-rust-lint-Linux-x64-e8cccbc8-8973a522', 30 * hour, 40 * hour)
  const oldEnv = entry('v0-rust-checks-Linux-x64-aaaaaaaa-8973a522', 48 * hour, rustIdle + hour)
  const checks = entry('v0-rust-checks-Linux-x64-bbbbbbbb-8973a522', 2 * hour, hour)
  const stillRead = entry('v0-rust-server-tests-Linux-x64-e8cccbc8-1e211b3d', 48 * hour, rustIdle - hour)
  const serverTests = entry('v0-rust-server-tests-Linux-x64-e8cccbc8-8973a522', 2 * hour, hour)
  assert.deepEqual(keys(selectPrunable([old, current, oldEnv, checks, stillRead, serverTests], now)),
    [oldEnv.key, old.key].sort())
})

test('keeps the newest key of every job, Docker layers, indexes and other refs', () => {
  const lone = entry('v0-rust-smoke-Linux-x64-e8cccbc8-8973a522', 300 * hour, 300 * hour)
  const prOld = entry('v0-rust-smoke-Linux-x64-e8cccbc8-1e211b3d', 300 * hour, 300 * hour, 'refs/pull/9/merge')
  const prNew = entry('v0-rust-smoke-Linux-x64-e8cccbc8-8973a522', 200 * hour, 200 * hour, 'refs/pull/9/merge')
  const others = ['buildkit-blob-1-sha256:01', 'index-docker-1-f921bd05#1', 'node-cache-Linux-x64-npm-1',
    'gitleaks-cache-8.24.3', 'v0-rust-lint-other'].map(key => entry(key, 300 * hour, 300 * hour))
  assert.deepEqual(selectPrunable([lone, prOld, prNew, ...others], now), [])
})

test('an unreadable timestamp keeps the entry; a duplicate listing is deleted once', () => {
  const unread = { ...entry('v0-rust-lint-Linux-x64-e8cccbc8-1e211b3d', 48 * hour, 0), last_accessed_at: '' }
  const unborn = { ...entry('v0-rust-lint-Linux-x64-e8cccbc8-0e211b3d', 48 * hour, 48 * hour), created_at: 'x' }
  const current = entry('v0-rust-lint-Linux-x64-e8cccbc8-8973a522', hour, hour)
  assert.deepEqual(selectPrunable([unread, unborn, current], now), [])
  const old = entry('v0-rust-checks-Linux-x64-e8cccbc8-1e211b3d', 48 * hour, 48 * hour)
  const checks = entry('v0-rust-checks-Linux-x64-e8cccbc8-8973a522', hour, hour)
  assert.deepEqual(selectPrunable([old, checks, { ...old }], now), [old])
})

test('an entry already gone does not stop the others; any other failure does', () => {
  const [a, b] = [entry('v0-rust-a-Linux-x64-00000000-00000000', 1, 1), entry('v0-rust-b-Linux-x64-00000000-00000000', 1, 1)]
  const calls: string[] = []
  const gone = Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' })
  prune(args => { calls.push(args.at(-1)!); if (calls.length === 1) throw gone; return '' }, 'o/r', [a, b], () => {})
  assert.deepEqual(calls, [`repos/o/r/actions/caches/${a.id}`, `repos/o/r/actions/caches/${b.id}`])
  const denied = Object.assign(new Error('gh failed'), { stderr: 'gh: Forbidden (HTTP 403)' })
  assert.throws(() => prune(() => { throw denied }, 'o/r', [a, b], () => {}), /gh failed/)
})

const minute = 60_000
const main = 'refs/heads/main'
const branch = 'refs/heads/other'
const applyBuildKit = ['--apply', '--apply-buildkit']
const blob = (accessed: number, ref = main) => entry(`buildkit-blob-${id + 1}`, 100 * hour, accessed, ref)
const index = (created: number, accessed = created, ref = main) =>
  entry(`index-docker-${id + 1}`, created, accessed, ref)
const exportBlobs = (created: number) =>
  Array.from({ length: 30 }, (_, i) => blob(created + (i === 29 ? 10 * minute : i * minute / 3)))

function fakeRun(entries: CacheEntry[], flags: string[]) {
  const deleted: number[] = []
  const lines: string[] = []
  const path = 'repos/o/r/actions/caches'
  run(flags, args => {
    if (args.includes('--paginate')) {
      assert.deepEqual(args, ['api', '--paginate', '--slurp', `${path}?per_page=100&sort=created_at&direction=desc`])
      return JSON.stringify([{ actions_caches: entries.slice(0, 2) }, { actions_caches: entries.slice(2) }])
    }
    const target = args.at(-1)!
    const cacheId = Number(target.slice(path.length + 1))
    assert.deepEqual(args, ['api', '--method', 'DELETE', `${path}/${cacheId}`])
    deleted.push(cacheId)
    return ''
  }, 'o/r', line => lines.push(line), () => now)
  return { deleted, lines }
}

test('BuildKit deletes only old main blobs before the newest export window and superseded idle main indexes', () => {
  const latest = index(48 * hour)
  const old = { ...blob(48 * hour + 10 * minute + 1), size_in_bytes: 123 }
  const superseded = { ...index(60 * hour, 30 * hour), size_in_bytes: 456 }
  const entries = [superseded, old, { ...old }, blob(48 * hour - 1), latest, ...exportBlobs(48 * hour),
    index(60 * hour, hour), index(60 * hour, 24 * hour), blob(70 * hour, branch),
    index(70 * hour, 70 * hour, branch), index(hour, hour, 'refs/pull/9/merge')]
  const { deleted, lines } = fakeRun(entries, applyBuildKit)
  assert.deepEqual(deleted, [old.id, superseded.id])
  assert.ok(lines.includes('BuildKit blobs selected 1 entries, 123 bytes'))
  assert.ok(lines.includes('BuildKit indexes selected 1 entries, 456 bytes'))
})

test('BuildKit keeps blobs idle for 24 hours or less even before the export window', () => {
  const latest = index(6 * hour)
  const old = blob(24 * hour + 1)
  const { deleted } = fakeRun([latest, ...exportBlobs(6 * hour), blob(23 * hour), blob(24 * hour), old], applyBuildKit)
  assert.deepEqual(deleted, [old.id])
})

test('BuildKit skips blob pruning with fewer than 30 unique main blobs in the export window', () => {
  const latest = index(48 * hour)
  const superseded = index(60 * hour)
  const inWindow = exportBlobs(48 * hour).slice(0, 29)
  const entries = [latest, superseded, blob(60 * hour), ...inWindow, { ...inWindow[0] },
    blob(48 * hour - 1), blob(48 * hour, branch)]
  const { deleted, lines } = fakeRun(entries, applyBuildKit)
  assert.deepEqual(deleted, [superseded.id])
  assert.ok(lines.includes('BuildKit blob pruning skipped (29 blobs in newest export window, need 30)'))
})

test('BuildKit skips all pruning without a main index', () => {
  const { deleted, lines } = fakeRun([index(hour, hour, branch), blob(60 * hour), ...exportBlobs(hour)], applyBuildKit)
  assert.deepEqual(deleted, [])
  assert.ok(lines.includes('BuildKit pruning skipped (no main index-docker-* entry)'))
})

test('BuildKit keeps indexes tied for newest creation time and skips pruning if that time cannot be established', () => {
  const latest = index(48 * hour)
  const tied = index(48 * hour)
  const superseded = index(60 * hour)
  const entries = [latest, tied, superseded, ...exportBlobs(48 * hour), blob(65 * hour)]
  assert.deepEqual(fakeRun(entries, applyBuildKit).deleted, [entries.at(-1)!.id, superseded.id])
  const unreadable = { ...index(70 * hour), created_at: '' }
  const { deleted, lines } = fakeRun([...entries, unreadable], applyBuildKit)
  assert.deepEqual(deleted, [])
  assert.ok(lines.includes('BuildKit pruning skipped (unreadable main index creation time)'))
})

test('BuildKit reports counts, bytes and IDs unless both apply flags are set; Rust output stays the same', () => {
  const latest = index(6 * hour)
  const old = { ...blob(60 * hour), size_in_bytes: 300 }
  const superseded = { ...index(50 * hour), size_in_bytes: 42 }
  const rustOld = entry('v0-rust-lint-Linux-x64-e8cccbc8-1e211b3d', 48 * hour, 48 * hour)
  const rustNewest = entry('v0-rust-lint-Linux-x64-e8cccbc8-8973a522', hour, hour)
  const entries = [latest, old, superseded, ...exportBlobs(6 * hour), rustOld, rustNewest]
  for (const flags of [[], ['--apply-buildkit'], ['--apply']]) {
    const { deleted, lines } = fakeRun(entries, flags)
    const rustApplied = flags.includes('--apply')
    assert.deepEqual(deleted, rustApplied ? [rustOld.id] : [])
    assert.deepEqual(lines, [
      '35 entries, 0 MiB; superseded 1, 0 MiB',
      `${rustOld.key} last restored ${rustOld.last_accessed_at}`,
      ...(rustApplied ? [`deleted ${rustOld.key}`] : []),
      'BuildKit blobs would delete 1 entries, 300 bytes',
      `BuildKit candidate id=${old.id} ${old.key} 300 bytes`,
      'BuildKit indexes would delete 1 entries, 42 bytes',
      `BuildKit candidate id=${superseded.id} ${superseded.key} 42 bytes`,
    ])
  }
})

const workflows = new URL('../.github/workflows/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, workflows), 'utf8')

// Keys of the mapping under `parent` (a top-level key), at `indent`, skipping comments and blank lines.
function childKeys(workflow: string, parent: string, indent: number): string[] {
  const lines = workflow.split('\n')
  const start = lines.indexOf(`${parent}:`)
  assert.ok(start >= 0, `${parent}: must be a block mapping`)
  const keys: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (!line.startsWith(' ')) break
    const key = line.match(new RegExp(`^ {${indent}}([^\\s:#]+):`))?.[1]
    if (key) keys.push(key)
  }
  return keys
}

function checkPruneWorkflow(workflow: string) {
  assert.deepEqual(workflow.split('\n').filter(line => /^[^\s#]/.test(line)).map(line => line.split(':')[0]),
    ['name', 'on', 'permissions', 'concurrency', 'jobs'])
  assert.match(workflow, /^permissions: \{\}$/m, 'the workflow grants nothing; only the job holds the token')
  assert.deepEqual(childKeys(workflow, 'on', 2), ['schedule', 'workflow_dispatch'],
    'no pull_request, push or workflow_run trigger may reach the write token')
  assert.deepEqual(childKeys(workflow, 'jobs', 2), ['prune'], 'one job holds the write token')
  assert.match(workflow, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m, 'only main code may hold the write token')
  assert.deepEqual([...workflow.matchAll(/actions:\s*write/g)].map(match => match.index),
    [workflow.indexOf('\n      actions: write\n') + 7], 'actions: write only in the job permissions')
  assert.deepEqual([...workflow.matchAll(/\buses:\s*(.+)$/gm)].map(match => match[1]), [
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0'], 'only SHA-pinned checkout and setup-node')
  assert.match(workflow, /checkout@\S+ # v7\.0\.1\n {8}with: \{ persist-credentials: false \}/)
  assert.deepEqual([...workflow.matchAll(/\brun:\s*(.*)$/gm)].map(match => match[1]),
    ['node scripts/actions-cache-prune.ts --apply'])
  assert.deepEqual([...workflow.matchAll(/\$\{\{([^}]*)\}\}/g)].map(match => match[1].trim()), ['github.token'],
    'the token reaches only the prune step')
  assert.doesNotMatch(workflow, /secrets\.|npm|npx|\bref:|\btoken:/)
}

test('only the prune job holds actions: write, and it runs no untrusted code', () => {
  for (const file of readdirSync(workflows).filter(file => file !== 'cache-prune.yml')) {
    assert.doesNotMatch(read(file), /actions:\s*write|write-all/, file)
  }
  const workflow = read('cache-prune.yml')
  checkPruneWorkflow(workflow)
  const step = '      - name: Delete superseded rust-cache keys\n'
  for (const [name, mutated] of [
    ['second job', `${workflow}  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`],
    ['named action step', workflow.replace(step, `      - name: Other\n        uses: other/action@v1\n${step}`)],
    ['unnamed run step', workflow.replace(step, `      - run: echo\n${step}`)],
    ['trigger after a comment', workflow.replace('  workflow_dispatch:\n', '  workflow_dispatch:\n  # note\n\n  pull_request:\n')],
    ['workflow-level grant', workflow.replace('permissions: {}', 'permissions:\n  actions: write')],
    ['tag-pinned action', workflow.replace('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', 'actions/checkout@v7')],
    ['persisted token', workflow.replace('persist-credentials: false', 'persist-credentials: true')],
    ['any branch', workflow.replace("    if: github.ref == 'refs/heads/main'\n", '')],
  ]) assert.throws(() => checkPruneWorkflow(mutated), assert.AssertionError, name)
})
