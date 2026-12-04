// Prunes Actions caches on main. BuildKit requires both --apply and --apply-buildkit.
import { execFileSync } from 'node:child_process'
import { selectBuildKit, selectPrunable, type CacheEntry } from './actions-cache-prune-selection.ts'

export type Gh = (args: string[]) => string

// Deletes each entry; one already gone (evicted or deleted meanwhile) does not stop the rest.
export function prune(gh: Gh, repo: string, entries: CacheEntry[], log: (line: string) => void) {
  for (const entry of entries) {
    try {
      gh(['api', '--method', 'DELETE', `repos/${repo}/actions/caches/${entry.id}`])
      log(`deleted ${entry.key}`)
    } catch (error) {
      if (!/HTTP 404/.test(String((error as { stderr?: unknown }).stderr ?? error))) throw error
      log(`already gone ${entry.key}`)
    }
  }
}

function listCaches(gh: Gh, repo: string): CacheEntry[] {
  const pages = gh(['api', '--paginate', '--slurp',
    `repos/${repo}/actions/caches?per_page=100&sort=created_at&direction=desc`])
  return (JSON.parse(pages) as { actions_caches: CacheEntry[] }[]).flatMap(page => page.actions_caches)
}

export function run(argv: string[], gh: Gh, repo: string, log: (line: string) => void, clock = Date.now) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPOSITORY must be owner/name')
  const entries = listCaches(gh, repo)
  const now = clock()
  const prunable = selectPrunable(entries, now)
  const bytes = (list: CacheEntry[]) => list.reduce((sum, entry) => sum + entry.size_in_bytes, 0)
  const mib = (list: CacheEntry[]) => (bytes(list) / 2 ** 20).toFixed(0)
  log(`${entries.length} entries, ${mib(entries)} MiB; superseded ${prunable.length}, ${mib(prunable)} MiB`)
  for (const entry of prunable) log(`${entry.key} last restored ${entry.last_accessed_at}`)
  const apply = argv.includes('--apply')
  const { blobs, indexes, skipped } = selectBuildKit(entries, now)
  const applyBuildKit = apply && argv.includes('--apply-buildkit')
  try {
    if (apply) prune(gh, repo, prunable, log)
  } finally {
    if (skipped) log(`BuildKit ${skipped}`)
    for (const [kind, candidates] of [['blobs', blobs], ['indexes', indexes]] as const) {
      log(`BuildKit ${kind} ${applyBuildKit ? 'selected' : 'would delete'} ${candidates.length} entries, ${bytes(candidates)} bytes`)
      for (const entry of candidates) log(`BuildKit candidate id=${entry.id} ${entry.key} ${entry.size_in_bytes} bytes`)
    }
  }

  const candidates = [...blobs, ...indexes]
  if (!applyBuildKit || candidates.length === 0) return
  const current = new Map(listCaches(gh, repo).map(entry => [entry.id, entry]))
  const unchanged = candidates.filter(entry => {
    const listed = current.get(entry.id)
    if (listed && listed.last_accessed_at === entry.last_accessed_at) return true
    const reason = listed ? 'last_accessed_at changed' : 'already gone'
    log(`BuildKit skipped id=${entry.id} ${entry.key} (${reason})`)
    return false
  })
  prune(gh, repo, unchanged, log)
}

if (import.meta.main) {
  const gh: Gh = args => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  run(process.argv.slice(2), gh, process.env.GITHUB_REPOSITORY ?? '', line => console.log(line))
}
