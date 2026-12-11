// Exercise the documented lifecycle with two locally built release images.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { parseEnv } from 'node:util'
import type { components } from '../web/src/api-schema.d.ts'
import { poll, run } from './compose-harness.ts'
import { buildBundle } from './release-bundle.ts'
import { imageRepository } from './release-oci.ts'
import { parseTag } from './release-version.ts'

const root = join(import.meta.dirname, '..')
const project = 'fukulow-trial'
const origin = 'http://127.0.0.1:8080'
const registryImage = 'registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e'
const { PATH, HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH } = process.env
const env = { PATH, HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH }
const docker = (args: string[], cwd = root) => run('docker', args, { cwd, env }).stdout.trim()

type Release = { tag: string, sourceImage: string }
type Bundle = { cwd: string, image: string, pin: string, imageId: string }
type Compose = (...args: string[]) => string
type SetupRequest = components['schemas']['SetupRequest']

function prepareBundle(parent: string, registry: string, { tag, sourceImage }: Release): Bundle {
  console.log(`Build, verify and extract bundle ${tag}`)
  const { version } = parseTag(tag)
  const localTag = `${registry}/fukulow:${version}`
  const imageId = docker(['image', 'inspect', '--format', '{{.Id}}', sourceImage])
  docker(['image', 'tag', sourceImage, localTag])
  const digest = run('docker', ['image', 'push', localTag], { env, failureOutput: 'stderr' })
    .stdout.match(/digest: (sha256:[a-f0-9]{64})/)?.[1]
  assert.ok(digest, 'loopback registry did not return an image digest')
  const pin = `${version}@${digest}`
  const image = `${registry}/fukulow:${pin}`
  const publishedImage = `${imageRepository}:${pin}`
  const { archivePath } = buildBundle(root, parent, tag, publishedImage)
  const archive = basename(archivePath)
  const { uid, gid } = statSync(parent)
  docker(['run', '--rm', '--read-only', '--network', 'none', '--user', `${uid}:${gid}`,
    '-v', `${parent}:/work`, '-w', '/work', '--entrypoint', 'bash', image, '-ec',
    'sha256sum --check --strict "$1.sha256"; tar -xzf "$1" --one-top-level', 'bash', archive], parent)
  const cwd = join(parent, archive.slice(0, -'.tar.gz'.length))
  const composePath = join(cwd, 'compose.yml')
  const compose = readFileSync(composePath, 'utf8')
  // Preserve the bundle's version and digest when redirecting its verified pins to the loopback registry.
  assert.equal(compose.split(`    image: ${publishedImage}\n`).length, 3, 'bundle must pin app and migrate')
  writeFileSync(composePath, compose.replaceAll(`    image: ${publishedImage}\n`, `    image: ${image}\n`))
  return { cwd, image, pin, imageId }
}

function composeFor(bundle: Bundle, envFile: string): Compose {
  return (...args) => docker(['compose', '-p', project, '--env-file', envFile, '-f', 'compose.yml',
    '-f', 'compose.trial.yml', ...args], bundle.cwd)
}

function checkStartupFailures(image: string, parent: string, config: string) {
  const settings = parseEnv(config)
  const secrets = ['FUKULOW_SETUP_TOKEN', 'POSTGRES_PASSWORD', 'POSTGRES_APP_PASSWORD'].map(name => {
    const value = settings[name]
    assert.ok(value, `init must generate ${name}`)
    return value
  })
  // Compose requires the setup token during interpolation. Start the image directly to test the server's error.
  const standalone = `${config}\nDATABASE_URL=postgres://fukulow_app:${settings.POSTGRES_APP_PASSWORD}@db:5432/fukulow\n`
  const checks = [
    {
      name: 'missing-setup-token',
      env: standalone.replace(/^FUKULOW_SETUP_TOKEN=.*\n/m, ''),
      diagnostic: 'FUKULOW_SETUP_TOKEN is missing: run `fukulow-server init` for Compose or set a private, random, nonblank UTF-8 token',
    },
    {
      name: 'invalid-cookie-setting',
      env: `${standalone}FUKULOW_COOKIE_SECURE=maybe\n`,
      diagnostic: 'FUKULOW_COOKIE_SECURE must be true or false',
    },
  ]
  for (const { name, env: testEnv, diagnostic } of checks) {
    console.log(`Check startup failure: ${name}`)
    const path = join(parent, `${name}.env`)
    writeFileSync(path, testEnv, { mode: 0o600 })
    const container = docker(['create', '--read-only', '--network', 'none', '--log-driver', 'none', '--env-file', path, image])
    try {
      const { stdout, stderr } = run('docker', ['start', '--attach', container], {
        env, timeout: 30_000, acceptStatus: status => status === 1,
      })
      const output = stdout + stderr
      assert.ok(secrets.every(secret => !output.includes(secret)), `${name}: startup output contains a secret from .env`)
      assert.ok(output.includes(diagnostic), `${name}: expected startup diagnostic: ${diagnostic}`)
    } finally {
      docker(['rm', '--force', container])
    }
  }
}

function backupAndDrill(envFile: string, parent: string, phase: string) {
  console.log(`Back up and drill ${phase}`)
  const directory = join(parent, phase)
  const result = run(process.execPath, ['scripts/backup.ts', directory], { cwd: root,
    env: { ...env, COMPOSE_PROJECT_NAME: project, COMPOSE_ENV_FILES: envFile }, failureOutput: 'stderr' })
  process.stdout.write(result.stdout)
  const archives = readdirSync(directory).filter(name => /^fukulow-.*\.dump$/.test(name))
  assert.equal(archives.length, 1, 'backup must publish one final dump')
  const archive = join(directory, archives[0])
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert.equal(statSync(archive).mode & 0o777, 0o600)
  process.stdout.write(run(process.execPath, ['scripts/restore-drill.ts', archive],
    { cwd: root, env, failureOutput: 'stderr' }).stdout)
}

function appRequest(path: string, data?: object): Promise<Response> {
  return fetch(`${origin}/api/v1/${path}`, {
    // The upgrade switches the listener under this URL. Use a fresh connection for each probe.
    headers: { connection: 'close', ...(data && { 'content-type': 'application/json' }) },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(5000),
  })
}

async function checkHealth(compose: Compose, imageId: string) {
  const app = compose('ps', '-q', 'app')
  assert.equal(docker(['inspect', '--format', '{{.Image}}', app]), imageId, 'app must run the expected release image')
  const health = await appRequest('health')
  assert.equal(health.status, 200, 'loopback health status')
  assert.equal(await health.text(), 'ok', 'loopback health body')
}

async function checkOwnerSignIn(login: components['schemas']['SignInRequest'], organization: string, phase: string) {
  const signedIn = await appRequest('session', login)
  assert.equal(signedIn.status, 200, `existing Owner must be able to sign in after ${phase}`)
  const session = await signedIn.json() as components['schemas']['SessionResponse']
  assert.ok(session.identity.organizations.some(({ organization_id }) => organization_id === organization),
    `${phase} must preserve the Organization`)
}

async function exerciseLifecycle(parent: string, registry: string, first: Release, second: Release) {
  const installed = prepareBundle(parent, registry, first)
  const envFile = join(installed.cwd, '.env')
  const { uid, gid } = statSync(installed.cwd)
  console.log('Initialize and start the trial bundle')
  docker(['run', '--rm', '--read-only', '--network', 'none', '--user', `${uid}:${gid}`,
    '-v', `${installed.cwd}:/work`, '-w', '/work', installed.image, 'init', '--version', installed.pin,
    '--proxy', 'trial'], installed.cwd)
  const config = statSync(envFile)
  assert.equal(config.mode & 0o777, 0o600, 'init must keep .env private')
  assert.equal(config.uid, uid, 'init must create a caller-owned .env')
  const settings = readFileSync(envFile, 'utf8')
  checkStartupFailures(installed.image, parent, settings)
  let compose = composeFor(installed, envFile)
  try {
    compose('up', '-d', '--wait')
    await checkHealth(compose, installed.imageId)

    const setupToken = settings.match(/^FUKULOW_SETUP_TOKEN=([a-f0-9]{64})$/m)?.[1]
    assert.ok(setupToken, 'init must generate a setup token')
    const login = { email: 'owner@example.test', password: randomBytes(24).toString('hex') }
    const setup: SetupRequest = { ...login, name: 'Owner', organization_name: 'Trial', setup_token: setupToken }
    const created = await appRequest('setup', setup)
    assert.equal(created.status, 201, 'first Organization and Owner setup')
    const identity = await created.json() as components['schemas']['Identity']
    const organization = identity.organization.organization_id
    assert.ok(organization, 'setup must return the first Organization')
    assert.equal(identity.member.role, 'owner', 'setup must create an Owner')
    assert.equal((await appRequest('setup', setup)).status, 409, 'setup token reuse must be refused')

    console.log('Restart the app on the same release and verify sign-in and existing data')
    compose('stop', 'app')
    compose('up', '-d', '--wait', '--no-deps', 'app')
    await checkHealth(compose, installed.imageId)
    await checkOwnerSignIn(login, organization, 'restart')

    const upgrade = prepareBundle(parent, registry, second)
    assert.notEqual(upgrade.imageId, installed.imageId, 'upgrade must change the image')
    const next = composeFor(upgrade, envFile)
    console.log('Pull the second release and stop the writer before backup')
    next('pull')
    compose('stop', 'app')
    backupAndDrill(envFile, parent, 'before-upgrade')

    console.log('Start the upgraded bundle and verify sign-in and existing data')
    compose = next
    compose('up', '-d', '--wait')
    await checkHealth(compose, upgrade.imageId)
    await checkOwnerSignIn(login, organization, 'upgrade')
    backupAndDrill(envFile, parent, 'after-upgrade')

    console.log('Uninstall and verify the database volume is retained')
    compose('down')
    const projectLabel = `label=com.docker.compose.project=${project}`
    assert.equal(docker(['ps', '-aq', '--filter', projectLabel]), '', 'down must remove stack containers')
    assert.ok(docker(['volume', 'ls', '-q', '--filter', projectLabel,
      '--filter', 'label=com.docker.compose.volume=postgres_data']), 'down must retain the database volume')
  } finally {
    compose('down', '--volumes')
  }
}

async function main(first: Release, second: Release) {
  // Use the documented project name without disturbing an existing local trial.
  const filter = ['--filter', `label=com.docker.compose.project=${project}`]
  for (const args of [['ps', '-aq'], ['volume', 'ls', '-q'], ['network', 'ls', '-q']]) {
    assert.equal(docker([...args, ...filter]), '', `${project} must be unused`)
  }
  const parent = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'fukulow-self-hoster-')))
  try {
    const container = docker(['run', '--detach', '--rm', '--publish', '127.0.0.1::5000', registryImage])
    try {
      const registry = docker(['port', container, '5000/tcp'])
      assert.match(registry, /^127\.0\.0\.1:\d+$/)
      await poll('loopback registry', async () => {
        try { return (await fetch(`http://${registry}/v2/`, { signal: AbortSignal.timeout(2000) })).ok }
        catch { return false }
      }, Boolean, 15_000)
      await exerciseLifecycle(parent, registry, first, second)
    } finally {
      docker(['stop', container])
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
  console.log('Self-hoster acceptance passed')
}

const [firstTag, firstImage, secondTag, secondImage] = process.argv.slice(2)
assert.ok(process.argv.length === 6 && firstTag !== secondTag && firstTag && firstImage && secondTag && secondImage,
  'usage: release-self-hoster.ts <first-tag> <first-image> <second-tag> <second-image>')
await main({ tag: firstTag, sourceImage: firstImage }, { tag: secondTag, sourceImage: secondImage })
