import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { releaseNotes } from './release-notes.ts'

test('release notes list the digests, new migrations, config changes and the rollback limit', () => {
  const index = `sha256:${'1'.repeat(64)}`
  const base = { tag: 'v1.2.3', version: '1.2.3', tags: ['1.2.3', '1.2', 'latest'], index,
    platforms: { amd64: `sha256:${'2'.repeat(64)}`, arm64: `sha256:${'3'.repeat(64)}` },
    previous: 'v1.2.2', previousContainsCookiePin: true, configChanges: [] }
  const withMigration = releaseNotes({ ...base, migrations: ['server/migrations/202612010000_x.sql'], configChanges: ['.env.example'] })
  assert.ok(withMigration.includes(`ghcr.io/tkakkie/fukulow:1.2.3@${index}`))
  const deployment = 'https://github.com/tkakkie/fukulow/blob/v1.2.3/docs/spec/deployment.md'
  assert.ok(withMigration.includes(`${deployment}#install-from-a-release`))
  assert.ok(withMigration.includes(`${deployment}#upgrade-or-roll-back`))
  assert.doesNotMatch(withMigration, /FUKULOW_VERSION/)
  for (const digest of Object.values(base.platforms)) assert.ok(withMigration.includes(digest))
  assert.match(withMigration, /`server\/migrations\/202612010000_x.sql`/)
  assert.match(withMigration, /`\.env\.example`/)
  assert.match(withMigration, /since v1\.2\.2/)
  assert.match(withMigration, /rolling back needs a restore of the pre-upgrade backup/)
  const without = releaseNotes({ ...base, migrations: [] })
  assert.match(without, /adds no migration/)
  assert.doesNotMatch(without, /restore of the pre-upgrade backup/)
})

function notesForChanges(t: TestContext, files: string[], previousContainsCookiePin: boolean | null = true): string {
  const cwd = mkdtempSync(join(tmpdir(), 'release-notes-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  const tree = (contents: string) => {
    for (const file of files) {
      const path = join(cwd, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents)
    }
    git('add', '--', ...files)
    return git('write-tree')
  }
  const previous = previousContainsCookiePin === null ? '' : tree('old\n')
  const current = tree('new\n')
  const digest = `sha256:${'1'.repeat(64)}`
  return execFileSync(process.execPath, [join(import.meta.dirname, 'release-notes.ts'), current, '1.2.3', '1.2.3',
    digest, digest, digest, String(previousContainsCookiePin === true), previous], { cwd, encoding: 'utf8' })
}

test('the release notes CLI reports changes to bundled Compose overlays', (t) => {
  const overlays = ['compose.external-db.yml', 'compose.external-proxy.yml', 'compose.trial.yml']
  const notes = notesForChanges(t, overlays)
  for (const overlay of overlays) assert.ok(notes.includes(`- \`${overlay}\``), `missing ${overlay}`)
})

test('the release notes CLI omits configuration outside the bundle', (t) => {
  const files = ['compose.dev.yml', 'deploy/systemd/fukulow-backup.service']
  const notes = notesForChanges(t, files)
  assert.match(notes, /Deployment configuration changed .*:\n- none/)
  for (const file of files) assert.ok(!notes.includes(file), `unexpected ${file}`)
})

for (const [scenario, previousContainsCookiePin] of [
  ['the first release', null],
  ['an upgrade from before the cookie pin', false],
] as const) {
  test(`release notes include the local HTTP migration note for ${scenario}`, (t) => {
    const notes = notesForChanges(t, ['compose.yml'], previousContainsCookiePin)
    assert.match(notes, /`compose\.yml` now pins `FUKULOW_COOKIE_SECURE=true`/)
    assert.match(notes, /Setting `FUKULOW_COOKIE_SECURE=false` in `\.env` no longer enables local HTTP/)
    assert.match(notes, /-f compose\.trial\.yml --profile trial up -d/)
    assert.match(notes, /docs\/spec\/deployment\.md#local-http-trial-809\)/)
  })
}

test('release notes omit the local HTTP migration note when the previous release contains the cookie pin', (t) => {
  const notes = notesForChanges(t, ['compose.yml'], true)
  assert.doesNotMatch(notes, /FUKULOW_COOKIE_SECURE|#local-http-trial-809/)
})
