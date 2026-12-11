// Release notes header (#808): image digests, upgrade notes and rollback limits.
// GitHub appends its generated change list below this text.
import { execFileSync } from 'node:child_process'
import { bundleFiles } from './release-bundle.ts'
import { imageRepository } from './release-oci.ts'

export type Notes = { tag: string, version: string, tags: string[], index: string, platforms: Record<string, string>,
  previous?: string, previousContainsCookiePin: boolean, migrations: string[], configChanges: string[] }

export function releaseNotes(notes: Notes): string {
  const pinned = `${notes.version}@${notes.index}`
  const deployment = `https://github.com/tkakkie/fukulow/blob/${notes.tag}/docs/spec/deployment.md`
  const since = notes.previous ? `since ${notes.previous}` : 'in this first release'
  const list = (items: string[], none: string) => items.length ? items.map(item => `- \`${item}\``).join('\n') : `- ${none}`
  const trialMigration = notes.previous && notes.previousContainsCookiePin ? '' : `

\`compose.yml\` now pins \`FUKULOW_COOKIE_SECURE=true\`.
Setting \`FUKULOW_COOKIE_SECURE=false\` in \`.env\` no longer enables local HTTP.
For a separate loopback-only trial, use \`docker compose -p fukulow-trial -f compose.yml -f compose.trial.yml --profile trial up -d\`.
Use HTTPS for production. [Local HTTP trial](${deployment}#local-http-trial-809).`
  return `## Image

\`${imageRepository}:${pinned}\`

- Index digest: \`${notes.index}\` (tags: ${notes.tags.map(tag => `\`${tag}\``).join(', ')})
${Object.entries(notes.platforms).map(([architecture, digest]) => `- linux/${architecture}: \`${digest}\``).join('\n')}
- [Install from the release bundle](${deployment}#install-from-a-release) or [upgrade an existing deployment](${deployment}#upgrade-or-roll-back).
- Verify: \`gh attestation verify oci://${imageRepository}@${notes.index} --repo tkakkie/fukulow\` (build provenance; add \`--predicate-type https://spdx.dev/Document/v2.3\` for the SBOM).

## Upgrade notes

Take and drill a backup before upgrading. Migrations added ${since}:
${list(notes.migrations, 'none')}

Deployment configuration changed ${since} (review the diff before upgrading):
${list(notes.configChanges, 'none')}${trialMigration}

## Rollback

Migrations are append-only and forward-only, and the app refuses to start on a schema with migrations it does not know. ${
  notes.migrations.length
    ? 'This release adds migrations, so an older image cannot run on the upgraded database: rolling back needs a restore of the pre-upgrade backup.'
    : 'This release adds no migration. If the schema is unchanged, use the previous release bundle.'
} [Rollback procedure](${deployment}#upgrade-or-roll-back).
`
}

function changed(from: string | undefined, to: string, paths: readonly string[], filter?: string): string[] {
  const args = from ? ['diff', '--name-only', ...(filter ? [`--diff-filter=${filter}`] : []), from, to, '--', ...paths]
    : ['ls-tree', '-r', '--name-only', to, '--', ...paths]
  return execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean)
}

if (import.meta.main) {
  const [tag, version, tags, index, amd64, arm64, previousContainsCookiePin, previous] = process.argv.slice(2)
  if (!/^sha256:[a-f0-9]{64}$/.test(index ?? '') || !['true', 'false'].includes(previousContainsCookiePin)) {
    throw new Error('usage: release-notes.ts <tag> <version> <tags> <index> <amd64> <arm64> <previous-contains-cookie-pin> [previous]')
  }
  process.stdout.write(releaseNotes({ tag, version, tags: tags.split(','), index, platforms: { amd64, arm64 },
    previousContainsCookiePin: previousContainsCookiePin === 'true',
    previous: previous || undefined, migrations: changed(previous || undefined, tag, ['server/migrations'], 'A'),
    configChanges: previous ? changed(previous, tag, bundleFiles) : [] }))
}
