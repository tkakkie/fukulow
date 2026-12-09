import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { checkRestrictions, cwd, env } from './compose-test-helpers.ts'

const trial = 'compose.trial.yml'
const externalProxy = 'compose.external-proxy.yml'
const hostileEnv = {
  FUKULOW_ADDR: '0.0.0.0:9090', FUKULOW_CONTAINER_PORT: '9090', FUKULOW_DOMAIN: 'foreign.example',
  FUKULOW_PUBLISH_ADDR: '0.0.0.0', FUKULOW_PUBLISH_PORT: '9090', FUKULOW_HTTP_TRIAL: 'true',
  FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH: 'false',
  FUKULOW_COOKIE_SECURE: 'false', FUKULOW_TRUSTED_PROXIES: '192.0.2.2',
  FUKULOW_CLIENT_IP_HEADER: 'X-Forwarded-For', FUKULOW_WS_ALLOWED_ORIGINS: 'http://foreign.example',
}

function services(profile: string, overlays: string[], input?: string, overrides: Record<string, string> = hostileEnv) {
  return JSON.parse(execFileSync('docker', [
    'compose', '--env-file', '/dev/null', '-f', 'compose.yml',
    ...overlays.flatMap(file => ['-f', file]),
    'config', '--format', 'json',
  ], { cwd, env: { ...env, ...overrides, COMPOSE_PROFILES: profile }, encoding: 'utf8', input })).services
}

function checkLocalPublish(app: { ports?: Record<string, unknown>[] }) {
  assert.deepEqual(app.ports?.map(({ host_ip, published, target, protocol }) => [host_ip, published, target, protocol]),
    [['127.0.0.1', '8080', 8080, 'tcp']], 'trial must publish exactly one loopback port')
}

test('trial publishes only loopback', () => {
  for (const profile of ['caddy', 'nginx', 'none', 'trial', '']) {
    const base = services(profile, [])
    assert.equal(base.app.ports, undefined)
    assert.equal(base.app.environment.FUKULOW_HTTP_TRIAL, undefined)
    assert.equal(base.app.environment.FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH, undefined)
    assert.equal(base.app.environment.FUKULOW_COOKIE_SECURE, 'true')
    assert.equal(base.app.environment.FUKULOW_TRUSTED_PROXIES, '172.30.94.2')
    assert.equal(base.app.environment.FUKULOW_CLIENT_IP_HEADER, 'x-forwarded-for')
    if (profile === 'caddy' || profile === 'nginx') assert.ok(base[profile].ports)
    if (profile !== 'trial') assert.deepEqual(Object.keys(services(profile, [trial])).sort(), ['db', 'migrate'])
  }

  for (const profile of ['trial', 'caddy,nginx,none,trial']) {
    for (const overlays of [[trial], ['compose.dev.yml', trial]]) {
      const effective = services(profile, overlays)
      assert.deepEqual(Object.keys(effective).sort(), ['app', 'db', 'migrate'])
      checkRestrictions(effective.app)
      checkLocalPublish(effective.app)
      assert.deepEqual(Object.keys(effective.app.networks), ['backend'])
      const variables = effective.app.environment
      assert.equal(variables.FUKULOW_ALLOWED_HOST, '127.0.0.1:8080')
      assert.equal(variables.FUKULOW_ADDR, '0.0.0.0:8080')
      assert.equal(variables.FUKULOW_HTTP_TRIAL, 'true')
      assert.equal(variables.FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH, 'true')
      assert.equal(variables.FUKULOW_COOKIE_SECURE, 'false')
      assert.equal(variables.FUKULOW_TRUSTED_PROXIES, undefined)
      assert.equal(variables.FUKULOW_CLIENT_IP_HEADER, undefined)
      assert.equal(variables.FUKULOW_WS_ALLOWED_ORIGINS, undefined)
    }
  }
  for (const port of ['0.0.0.0:8080:8080', '8080:8080', '[::]:8080:8080']) {
    const changed = services('trial', [trial, '-'], `services:\n  app:\n    ports: !override ["${port}"]\n`)
    assert.throws(() => checkLocalPublish(changed.app), /trial must publish exactly one loopback port/)
  }
  const externalDb = services('trial', ['compose.external-db.yml', trial], undefined, { ...hostileEnv,
    FUKULOW_APP_DATABASE_URL: 'postgres://app@database.example/fukulow?sslmode=verify-full',
    FUKULOW_MIGRATE_DATABASE_URL: 'postgres://owner@database.example/fukulow?sslmode=verify-full',
  })
  assert.deepEqual(Object.keys(externalDb).sort(), ['app', 'migrate'])
  checkLocalPublish(externalDb.app)
})

test('external proxy pins secure cookies even when inheriting trial settings', () => {
  const production = services('none', [externalProxy]).app
  assert.equal(production.environment.FUKULOW_COOKIE_SECURE, 'true')
  assert.equal(production.environment.FUKULOW_HTTP_TRIAL, undefined)
  checkLocalPublish(services('none,trial', [externalProxy, trial]).app)
  const { app } = services('none,trial', [trial, externalProxy])
  assert.equal(app.environment.FUKULOW_COOKIE_SECURE, 'true')
  // The server refuses the conflicting settings before opening a listener.
  assert.equal(app.environment.FUKULOW_HTTP_TRIAL, 'true')
  assert.deepEqual(app.ports.map(({ host_ip, published, target }) => [host_ip, published, target]), [['0.0.0.0', '9090', 9090]])
})
