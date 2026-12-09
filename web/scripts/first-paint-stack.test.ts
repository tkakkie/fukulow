import { expect, it } from 'vitest'
import { ownerFilter } from '../../load/startup-1367-diag/ownership.ts'
import { firstPaintOverride } from './first-paint-stack.ts'
import { STARTUP_SERVICES, STARTUP_WORKLOAD_LABEL } from './first-paint-startup-plan.ts'

it('labels every startup Compose container, network and named volume with the run owner', () => {
  const ownership = ownerFilter('cccccccc-cccc-cccc-cccc-cccccccccccc')
  const [serviceConfig, ownedResources] =
    firstPaintOverride(STARTUP_SERVICES, 'test-image', STARTUP_WORKLOAD_LABEL, undefined, ownership).split('networks:\n')
  for (const service of STARTUP_SERVICES) {
    expect(serviceConfig).toContain(`  ${service}:\n    labels: ${JSON.stringify([STARTUP_WORKLOAD_LABEL, ownership])}\n`)
  }
  expect(ownedResources).toBe(
    ['edge', 'backend'].map(name => `  ${name}:\n    labels: ${JSON.stringify([ownership])}\n`).join('') +
    'volumes:\n' + ['postgres_data', 'caddy_data'].map(name => `  ${name}:\n    labels: ${JSON.stringify([ownership])}\n`).join(''),
  )
})
