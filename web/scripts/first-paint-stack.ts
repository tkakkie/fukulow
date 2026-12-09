import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { APIRequestContext } from '@playwright/test'

export function firstPaintOverride(services: readonly string[], image: string, workloadLabel?: string,
  placement?: (service: string) => string, ownership?: string) {
  const labels = [workloadLabel, ownership].filter(Boolean)
  const stack = `services:\n${services.map((service) => {
    const tags = labels.length ? `    labels: ${JSON.stringify(labels)}\n` : ''
    const settings = service === 'caddy' ? '    ports: !override\n      - "127.0.0.1::443"\n' :
      service === 'app' || service === 'migrate' ? `    image: ${image}\n` : ''
    return `  ${service}:\n${tags}${settings}${placement?.(service) ?? ''}`
  }).join('')}`
  if (!ownership) return stack
  const tagged = (section: string, names: string[]) => `${section}:\n${names.map(name =>
    `  ${name}:\n    labels: ${JSON.stringify([ownership])}\n`).join('')}`
  return stack + tagged('networks', ['edge', 'backend']) + tagged('volumes', ['postgres_data', 'caddy_data'])
}

export async function seedFirstPaint(api: APIRequestContext, root: string, sql: (sql: string) => unknown,
  password: string, token: string | undefined) {
  // Use the server-generated Argon2 hash for the fixture Member's sign-in.
  const setup = await api.post('/api/v1/setup', { data: {
    organization_name: 'Bootstrap Seed', name: 'Bootstrap Owner', email: 'seed@example.invalid', password, setup_token: token,
  } })
  if (setup.status() !== 201) throw new Error(`Initial setup failed with status ${setup.status()}`)
  console.log('Seeding database with load/hot-plans/seed.sql (#325 dataset scale)...')
  sql(readFileSync(join(root, 'load/hot-plans/seed.sql'), 'utf8'))
}
