// Check the extracted deployment with the existing locally built server image.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { buildBundle } from './release-bundle.ts'
import { imageRepository, sha256 } from './release-oci.ts'

type Service = { image: string, build?: unknown, volumes?: { type: string, source: string }[] }

function hostTools(directory: string) {
  mkdirSync(directory)
  for (const tool of ['docker', 'curl', 'bash']) {
    const path = execFileSync('bash', ['-c', 'command -v "$1"', 'bash', tool], { encoding: 'utf8' }).trim()
    symlinkSync(path, join(directory, tool))
  }
  const { HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST } = process.env
  return { PATH: directory, HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST }
}

function checkProfile(directory: string, env: NodeJS.ProcessEnv, profile: string, localImage: string, image: string) {
  const dotEnv = join(directory, '.env')
  const profileArgs = profile === 'trial' ? ['--proxy', profile] : ['--proxy', profile, '--domain', 'chat.example.test']
  const pin = image.slice(imageRepository.length + 1)
  assert.ok(!existsSync(dotEnv), 'init must run in a directory without .env')
  const { uid, gid } = lstatSync(directory)
  execFileSync('docker', ['run', '--pull=never', '--network', 'none', '--rm', '--read-only',
    '--user', `${uid}:${gid}`,
    '-v', `${directory}:/work`, '-w', '/work', localImage, 'init', '--version', pin, ...profileArgs],
  { cwd: directory, env, stdio: 'inherit' })
  const stat = lstatSync(dotEnv)
  assert.ok(stat.isFile() && stat.size > 0, 'init must create .env')

  const proxy = profile === 'caddy' || profile === 'nginx' ? profile : undefined
  const proxyOverlay = profile === 'trial' ? ['-f', 'compose.trial.yml']
    : profile === 'none' ? ['-f', 'compose.external-proxy.yml'] : []
  for (const externalDb of [false, true]) {
    const dbOverlay = externalDb ? ['-f', 'compose.external-db.yml'] : []
    const dbEnv = externalDb ? {
      FUKULOW_APP_DATABASE_URL: 'postgres://app@db.example.test/fukulow?sslmode=verify-full',
      FUKULOW_MIGRATE_DATABASE_URL: 'postgres://owner@db.example.test/fukulow?sslmode=verify-full',
    } : {}
    // Compose should use the profile and credentials from init, yet ignore an image override.
    const result = spawnSync('docker', ['compose', '-f', 'compose.yml', ...dbOverlay, ...proxyOverlay, 'config', '--format', 'json'],
      { cwd: directory, env: { ...env, ...dbEnv, FUKULOW_VERSION: '0.0.0-override' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.error) throw result.error
    const mode = `${profile}, ${externalDb ? 'external' : 'bundled'} DB`
    assert.equal(result.status, 0, `Compose config failed for ${mode}`)
    const { services } = JSON.parse(result.stdout) as { services: Record<string, Service> }
    const expected = ['app', 'migrate', ...(proxy ? [proxy] : []), ...(externalDb ? [] : ['db'])]
    assert.deepEqual(Object.keys(services).sort(), expected.sort(), mode)
    for (const name of ['app', 'migrate']) assert.equal(services[name].image, image, `${name} image for ${mode}`)
    for (const [name, service] of Object.entries(services)) {
      assert.ok(service.build === undefined, `${name} must run a distributed image`)
      for (const mount of service.volumes ?? []) {
        if (mount.type !== 'bind') continue
        const path = relative(directory, mount.source)
        assert.ok(!isAbsolute(path) && !path.startsWith('..')
          && lstatSync(mount.source, { throwIfNoEntry: false })?.isFile(), `missing bundled bind mount for ${name}: ${path}`)
      }
    }
  }
  unlinkSync(dotEnv)
}

const [tag, image, localImage] = process.argv.slice(2)
if (!tag || !image || !localImage || !image.includes('@sha256:')) {
  throw new Error('usage: release-bundle-smoke.ts <tag> <image@sha256:digest> <local-image>')
}
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fukulow-bundle-smoke-')))
try {
  const { archivePath, checksumPath } = buildBundle(join(import.meta.dirname, '..'), dir, tag, image)
  assert.equal(readFileSync(checksumPath, 'utf8'),
    `${sha256(readFileSync(archivePath)).slice(7)}  ${basename(archivePath)}\n`)
  const directory = join(dir, 'deployment')
  mkdirSync(directory)
  execFileSync('tar', ['-xzf', archivePath, '-C', directory])
  const env = hostTools(join(dir, 'bin'))
  for (const profile of ['caddy', 'nginx', 'none', 'trial']) checkProfile(directory, env, profile, localImage, image)
  console.log(`Bundle ${tag}: init and Compose config passed for all four profiles with bundled and external PostgreSQL`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
