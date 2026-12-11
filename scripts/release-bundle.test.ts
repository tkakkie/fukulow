import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildBundle } from './release-bundle.ts'

const project = join(import.meta.dirname, '..')
const repository = 'ghcr.io/tkakkie/fukulow'
const digest = `sha256:${'a'.repeat(64)}`
const entries = [
  '.env.example', 'README.txt', 'compose.external-db.yml', 'compose.external-proxy.yml', 'compose.trial.yml', 'compose.yml',
  'deploy/Caddyfile', 'deploy/db-grants.sql', 'deploy/db-role-settings.sql', 'deploy/db-roles.sql',
  'deploy/external-cloudflared.yml', 'deploy/external-nginx.conf', 'deploy/external-traefik.yml',
  'deploy/init-db-roles.sh', 'deploy/nginx-acme.sh', 'deploy/nginx.conf', 'deploy/switch-proxy.sh',
]

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'release-bundle-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function checkout(t: TestContext) {
  const dir = scratch(t)
  for (const file of ['.env.example', 'compose.yml', 'compose.trial.yml', 'compose.external-db.yml', 'compose.external-proxy.yml', 'compose.dev.yml', 'deploy']) {
    cpSync(join(project, file), join(dir, file), { recursive: true })
  }
  writeFileSync(join(dir, '.env'), 'local-test-placeholder=ignored\n')
  return dir
}

test('stable and pre-release bundles contain the sorted deployment files and pin both services', (t) => {
  const source = checkout(t)
  const output = scratch(t)
  for (const [tag, supplied] of [['v1.2.3', undefined], ['v1.2.3-rc.1', `${repository}:1.2.3-rc.1@${digest}`]] as const) {
    const image = supplied ?? `${repository}:${tag.slice(1)}`
    const { archivePath, checksumPath } = buildBundle(source, output, tag, supplied)
    const filename = `fukulow-${tag}.tar.gz`
    assert.equal(archivePath, join(output, filename))
    assert.equal(checksumPath, join(output, `${filename}.sha256`))
    const archive = readFileSync(archivePath)
    assert.equal(readFileSync(checksumPath, 'utf8'), `${createHash('sha256').update(archive).digest('hex')}  ${filename}\n`)
    assert.deepEqual(execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' }).trimEnd().split('\n'), entries)
    const deployment = join(output, tag)
    mkdirSync(deployment)
    execFileSync('tar', ['-xzf', archivePath, '-C', deployment])
    const compose = readFileSync(join(deployment, 'compose.yml'), 'utf8')
    assert.deepEqual(compose.match(/^    image: ghcr\.io\/.*$/gm), [`    image: ${image}`, `    image: ${image}`])
    assert.doesNotMatch(compose, /FUKULOW_VERSION/)
    assert.match(readFileSync(join(deployment, 'README.txt'), 'utf8'), new RegExp(`/blob/${tag}/docs/spec/deployment\\.md`))
    for (const file of entries.filter(file => file !== 'compose.yml' && file !== 'README.txt')) {
      assert.deepEqual(readFileSync(join(deployment, file)), readFileSync(join(project, file)), file)
      assert.equal(statSync(join(deployment, file)).mode & 0o100, file.endsWith('.sh') ? 0o100 : 0, file)
    }
  }
})

test('bundle refuses a mismatched release image or an unexpected Compose image', (t) => {
  const source = checkout(t)
  const output = join(scratch(t), 'output')
  for (const image of [`${repository}:1.2.4@${digest}`, `${repository}:1.2.3-rc.1`, `${repository}:latest`,
    'ghcr.io/other/fukulow:1.2.3', `${repository}:1.2.3@sha256:abc`]) {
    assert.throws(() => buildBundle(source, output, 'v1.2.3', image), /requires image ghcr\.io\/tkakkie\/fukulow:1\.2\.3/)
  }
  assert.throws(() => buildBundle(source, output, '1.2.3'), /release tag must be/)
  const path = join(source, 'compose.yml')
  writeFileSync(path, readFileSync(path, 'utf8').replace(/^    image: ghcr\.io\/tkakkie\/fukulow:.*$/m, `    image: ${repository}:1.2.4`))
  assert.throws(() => buildBundle(source, output, 'v1.2.3'), /compose.yml app must use/)
  assert.equal(existsSync(output), false)
})

test('bundle refuses to emit assets with a missing deployment file', (t) => {
  const source = checkout(t)
  const output = join(scratch(t), 'output')
  rmSync(join(source, 'deploy/db-roles.sql'))
  assert.throws(() => buildBundle(source, output, 'v1.2.3'), /required bundle file.*deploy\/db-roles\.sql/)
  assert.equal(existsSync(output), false)
})

test('two builds with different checkout metadata are byte-identical', (t) => {
  const source = checkout(t)
  const first = buildBundle(source, scratch(t), 'v1.2.3')
  const script = join(source, 'deploy/init-db-roles.sh')
  const timestamp = new Date('2026-01-01T00:00:00Z')
  utimesSync(script, timestamp, timestamp)
  chmodSync(script, 0o600)
  const second = buildBundle(source, scratch(t), 'v1.2.3')
  assert.deepEqual(readFileSync(first.archivePath), readFileSync(second.archivePath))
  assert.deepEqual(readFileSync(first.checksumPath), readFileSync(second.checksumPath))
})
