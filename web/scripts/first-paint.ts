// Issue #345 first-paint and timeline-ready waterfall measurement.
// Reproducible one-line command from the repository root:
//   node web/scripts/first-paint.ts
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomInt, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as tlsConnect, type DetailedPeerCertificate } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { firstPaintOverride, seedFirstPaint } from './first-paint-stack.ts'
import { chromium, request as pwRequest } from '@playwright/test'
import { applyChannelFirstVisitSetup, verifyChannelFirstVisitSetup } from './first-paint-channel-first-visit-setup.ts'
import { formatFirstVisitBodyBytesMarkdown } from './first-paint-channel-first-visit-sizes.ts'
import { collectAccessSwitchBackCells, validateAccessSwitchBackConfig } from './first-paint-switch-back-cells.ts'
import { collectRunMetrics } from './first-paint-extract.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import { primeStartupCache, startupCaptureConfig } from './first-paint-startup-cells.ts'
import { runStartupCapture } from './first-paint-startup-worker.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import { ubuntuStartupStack } from './first-paint-startup-placement.ts'
import { STARTUP_SERVICES, STARTUP_WORKLOAD_LABEL } from './first-paint-startup-plan.ts'
import { startupChromium } from './first-paint-startup-chromium.ts'
import { ownerFilter, startupOwnership } from '../../load/startup-1367-diag/ownership.ts'
import { removeOwnedStartupResources, startupDockerTimeoutMs, startupProjectIsUnused } from '../../load/startup-1367-diag/docker-ownership.ts'
import type { PaintPilot } from './wasm-cap-pilot/paint.ts'
import { PRIVATE_CHANNEL_ID, SEED_OWNER_EMAIL } from './first-paint-switch-back-fixture.ts'
import {
  buildLoadReport,
  summarizeCell,
  type CellSummary,
  type NetworkProfileLabel,
  type RunMetrics,
} from './first-paint-summary.ts'
import {
  measureChannelFirstVisitRun,
  measureOrgSwitchRun,
  measureSwitchBackRun,
  verifySwitchBackExpectedRowCount,
} from './first-paint-scenarios.ts'
import {
  HOT_CHANNEL_ID as hotChannelId,
  ORG_A_ID as orgId,
  ORG_B_MEMBER_SETUP_SQL,
  SCENARIO_WARMUP_RUNS,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  buildScenarioDataset,
  isAccessSwitchBackScenario,
  parseRequireAuthorLookup,
  parseScenario,
  summarizeChannelFirstVisitCell,
  summarizeOrgSwitchCell,
  summarizeSwitchBackCell,
  type ChannelFirstVisitCellSummary,
  type ChannelFirstVisitRunMetrics,
  type OrgSwitchCellSummary,
  type OrgSwitchRunMetrics,
  type SwitchBackCellSummary,
  type SwitchBackRunMetrics,
} from './first-paint-scenarios-summary.ts'

export {
  AUTHOR_LOOKUP_API_PATH,
  DIRECTORY_API_PATH,
  collectRunMetrics,
  computeNameUpdateLayoutShift,
  extractRunMetricsInPage,
  findDiagnosticStarts,
  isDiagnosticMilestonesReady,
  isPrimaryMilestonesReady,
  waitForPageMilestones,
  type MilestoneProbe,
} from './first-paint-extract.ts'
export { installFirstPaintProbe, type RelabelGeometrySample } from './first-paint-probe.ts'
export {
  summarizeCell,
  type ApiTiming,
  type CellSummary,
  type NetworkProfileLabel,
  type PercentileSummary,
  type RunMetrics,
} from './first-paint-summary.ts'
export { parseScenario, type FirstPaintScenario } from './first-paint-scenarios-summary.ts'

const external = process.env.FIRST_PAINT_EXTERNAL === '1'
const targetDomain = process.env.FIRST_PAINT_DOMAIN ?? 'localhost'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = resolve(process.env.FIRST_PAINT_OUT ?? join(tmpdir(), 'fukulow-345'))
const project = process.env.FIRST_PAINT_PROJECT ?? (external ? process.env.LOAD_PROJECT! : 'fukulow-fp345')
const profile = external ? process.env.LOAD_PROXY ?? 'caddy' : 'caddy'
const runsPerCell = Number(process.env.FIRST_PAINT_RUNS ?? '10')
const warmupRuns = Number(process.env.FIRST_PAINT_WARMUP ?? '12')
const memberEmail = 'm2@a.invalid'
const memberPassword = `fp345-test-only-${randomUUID()}`

// Exact CDP network profile: 150 ms RTT, 1.6 Mbps (200,000 B/s) down, 750 kbps (93,750 B/s) up.
const cdpThrottleProfile = {
  name: '150 ms RTT, 1.6 Mbps (200,000 B/s) down, 750 kbps (93,750 B/s) up',
  offline: false,
  latency: 150,
  downloadThroughput: 200_000,
  uploadThroughput: 93_750,
} as const
const viewport = { width: 1280, height: 800 } as const

export type NetworkProfile = {
  label: NetworkProfileLabel
  rttMs: number | null
  cdp: {
    offline: false
    latency: number
    downloadThroughput: number
    uploadThroughput: number
  } | null
}

export function parseNetworkProfiles(rawRttList: string | undefined): NetworkProfile[] {
  const trimmed = rawRttList?.trim()
  if (!trimmed) {
    return [
      { label: 'unthrottled', rttMs: null, cdp: null },
      {
        label: 'throttled',
        rttMs: cdpThrottleProfile.latency,
        cdp: {
          offline: cdpThrottleProfile.offline,
          latency: cdpThrottleProfile.latency,
          downloadThroughput: cdpThrottleProfile.downloadThroughput,
          uploadThroughput: cdpThrottleProfile.uploadThroughput,
        },
      },
    ]
  }
  const seen = new Set<number>()
  const profiles: NetworkProfile[] = []
  for (const token of trimmed.split(',')) {
    const part = token.trim()
    if (!/^\d+$/.test(part)) {
      throw new Error(`Invalid FIRST_PAINT_RTT_MS value "${part}"; expected comma-separated non-negative integers (e.g. 0,80,250).`)
    }
    const rttMs = Number(part)
    if (seen.has(rttMs)) continue
    seen.add(rttMs)
    profiles.push({
      label: `rtt-${rttMs}ms`,
      rttMs,
      cdp: rttMs === 0 ? null : { offline: false, latency: rttMs, downloadThroughput: -1, uploadThroughput: -1 },
    })
  }
  return profiles
}

export function resolveArmSourceSha(options: {
  prebuiltImage: string | undefined
  explicitSourceSha: string | undefined
  inspectImageRevision: () => string | null
  checkoutSha: string
}): string {
  const explicit = options.explicitSourceSha?.trim()
  if (explicit) return explicit
  const prebuilt = options.prebuiltImage?.trim()
  if (prebuilt) {
    const fromImage = options.inspectImageRevision()?.trim()
    if (fromImage && fromImage !== '<no value>') return fromImage
    throw new Error(
      `Prebuilt image "${prebuilt}" has no org.opencontainers.image.revision label; set FIRST_PAINT_SOURCE_SHA explicitly instead of falling back to the checkout SHA.`,
    )
  }
  return options.checkoutSha
}

const overridePath = join(outDir, 'compose.override.yml')
const dockerConfigDir = join(outDir, 'docker-config')
const prebuiltImage = process.env.FIRST_PAINT_IMAGE?.trim()
const image = prebuiltImage || `${project}-app`
let env: NodeJS.ProcessEnv = { ...process.env }
const composeFlags: string[] = external ? JSON.parse(process.env.FIRST_PAINT_COMPOSE!) : ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'compose.yml', '-f', 'compose.dev.yml', '-f', overridePath, '--profile', 'caddy']

function docker(args: string[], input?: string, timeout = 600_000): string {
  return execFileSync('docker', args, {
    cwd: root,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim()
}

function dc(args: string[], input?: string): string {
  return docker([...composeFlags, ...args], input)
}

async function getServerSpkiHashes(port: number): Promise<string[]> {
  return await new Promise<string[]>((resolvePromise, rejectPromise) => {
    const socket = tlsConnect(
      { host: '127.0.0.1', port, servername: targetDomain, rejectUnauthorized: false },
      () => {
        const hashes = new Set<string>()
        let cert: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true)
        while (cert && cert.raw) {
          const x509 = new X509Certificate(cert.raw)
          const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' })
          hashes.add(createHash('sha256').update(spkiDer).digest('base64'))
          if (!cert.issuerCertificate || cert.issuerCertificate === cert) break
          cert = cert.issuerCertificate
        }
        socket.end()
        resolvePromise([...hashes])
      },
    )
    socket.on('error', rejectPromise)
  })
}

export async function configurePageNetwork(
  context: import('@playwright/test').BrowserContext,
  page: import('@playwright/test').Page,
  cache: 'cold' | 'warm',
  network: NetworkProfile,
) {
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })
  if (cache === 'cold') await cdp.send('Network.clearBrowserCache')
  if (network.cdp !== null) await cdp.send('Network.emulateNetworkConditions', network.cdp)
  return cdp
}

async function measurePageLoad(
  context: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newContext']>>,
  baseUrl: string,
  targetPath: string,
  cache: 'cold' | 'warm',
  network: NetworkProfile,
  runNumber: number,
  expectedChannel = hotChannelId,
  startupWarmup = false,
  verifyAffinity?: () => Promise<void>,
): Promise<RunMetrics> {
  const page = await context.newPage()
  try {
    if (verifyAffinity) await verifyAffinity()
    await page.addInitScript(installFirstPaintProbe, { expectedOrg: orgId, expectedChannel })

    await configurePageNetwork(context, page, cache, network)

    await page.goto(`${baseUrl}${targetPath}`, { waitUntil: 'commit', timeout: startupWarmup ? 20_000 : 60_000 })
    return await collectRunMetrics(page, {
      runNumber,
      expectedOrg: orgId,
      expectedChannel,
      ...(startupWarmup ? { primaryTimeoutMs: 20_000, diagnosticTimeoutMs: 1 } : {}),
    })
  } finally {
    await page.close()
  }
}

export async function runFirstPaintPilot(pilot: PaintPilot): Promise<void> {
  if (external || !prebuiltImage || pilot.out !== outDir) throw new Error('Pilot requires its prebuilt local stack')
  await main(pilot)
}

async function main(pilot?: PaintPilot): Promise<void> {
  const placement = pilot ? await import('./wasm-cap-pilot/placement.ts') : undefined
  const startupCapture = startupCaptureConfig(process.env)
  const ownedStartup = startupCapture?.mode ? startupOwnership() : undefined
  const scenario = startupCapture ? 'load' : parseScenario(process.env.FIRST_PAINT_SCENARIO)
  const accessSwitchBack = isAccessSwitchBackScenario(scenario) ? scenario : null
  const revoked = accessSwitchBack === 'switch-back-revoked'
  const requireAuthorLookup = parseRequireAuthorLookup(process.env.FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP)
  mkdirSync(outDir, { recursive: true })
  if (
    !process.env.DOCKER_CONFIG &&
    !existsSync(join(process.env.HOME ?? '', '.docker/cli-plugins')) &&
    existsSync('/Applications/Docker.app/Contents/Resources/cli-plugins')
  ) {
    mkdirSync(dockerConfigDir, { recursive: true })
    writeFileSync(
      join(dockerConfigDir, 'config.json'),
      JSON.stringify({ cliPluginsExtraDirs: ['/Applications/Docker.app/Contents/Resources/cli-plugins'] }),
    )
  }
  env = {
    ...process.env,
    ...(existsSync(dockerConfigDir) ? { DOCKER_CONFIG: dockerConfigDir } : {}),
    COMPOSE_PROJECT_NAME: project,
    FUKULOW_VERSION: '0.0.0-dev', // compose.dev.yml and the override replace the release image
    POSTGRES_PASSWORD: `fp345-db-only-${randomUUID()}`,
    POSTGRES_APP_PASSWORD: `fp345-app-only-${randomUUID()}`,
    FUKULOW_SETUP_TOKEN: external ? process.env.FUKULOW_SETUP_TOKEN : `fp345-setup-only-${randomUUID()}`,
    FUKULOW_COOKIE_SECURE: 'true',
    FUKULOW_DOMAIN: 'localhost',
    FUKULOW_EDGE_PREFIX: `10.${randomInt(192, 256)}.${randomInt(256)}`,
  }
  if (ownedStartup) {
    env.COMPOSE_DISABLE_ENV_FILE = 'true'
    env.COMPOSE_PROFILES = ''
    if (external || !prebuiltImage || !project.endsWith(`-${ownedStartup.owner}`) || !startupProjectIsUnused(docker, project)) {
      throw new Error('Expected a new owned startup Compose project using a prebuilt image')
    }
  }
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const sourceSha = resolveArmSourceSha({
    prebuiltImage,
    explicitSourceSha: process.env.FIRST_PAINT_SOURCE_SHA,
    inspectImageRevision: () => {
      try {
        return docker(['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', image]) || null
      } catch {
        return null
      }
    },
    checkoutSha: commitSha,
  })
  const ubuntuStartup = process.platform === 'linux' && startupCapture?.mode && !external && !pilot
    ? ubuntuStartupStack(outDir, dc, docker) : undefined
  const networkProfiles = parseNetworkProfiles(process.env.FIRST_PAINT_RTT_MS)
  if (accessSwitchBack) validateAccessSwitchBackConfig(accessSwitchBack, sourceSha, networkProfiles)
  if (!external) writeFileSync(
    overridePath,
    placement ? placement.placedComposeOverride() : firstPaintOverride(
      startupCapture?.mode ? STARTUP_SERVICES : ['app', 'migrate', 'caddy'], image,
      startupCapture?.mode ? STARTUP_WORKLOAD_LABEL : undefined, ubuntuStartup?.override,
      ownedStartup && ownerFilter(ownedStartup.owner)),
  )

  try {
    const startMode = external ? 'Using disposable' : prebuiltImage ? `Starting prebuilt image ${image} in` : 'Building and starting'
    console.log(`${startMode} Compose stack (${project}, profile: ${profile})...`)
    if (ubuntuStartup) {
      if (!prebuiltImage) throw new Error('Linux startup matrix requires prebuilt images')
      ubuntuStartup.start()
    } else if (!external) {
      if (!prebuiltImage) dc(['build', 'app'])
      dc(['up', '-d', '--no-build', ...(pilot ? ['--pull', 'never'] : []), '--wait', '--wait-timeout', '120'])
      placement?.recordComposePlacement(outDir, dc)
    }

    const portOutput = external ? process.env.FIRST_PAINT_PORT! : dc(['port', 'caddy', '443'])
    const port = portOutput.split(':').at(-1)!
    const baseUrl = `https://${targetDomain}:${port}`
    console.log(`${profile} HTTPS listening at ${baseUrl}`)

    const apiContext = await pwRequest.newContext({ baseURL: external ? process.env.FIRST_PAINT_API : baseUrl, ignoreHTTPSErrors: true })
    let ownerContext: typeof apiContext | undefined
    try {
      for (let i = 0; i < 30; i++) {
        try {
          const res = await apiContext.get('/api/v1/health')
          if (res.ok() && (await res.text()) === 'ok') break
        } catch {
          // retry
        }
        if (i === 29) throw new Error('HTTPS health check did not succeed')
        await delay(1000)
      }

      await seedFirstPaint(apiContext, root,
        sql => dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], sql),
        memberPassword, env.FUKULOW_SETUP_TOKEN)
      const channelFirstVisitSetup = applyChannelFirstVisitSetup(scenario, (sql) => {
        dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], sql)
      })
      dc([
        'exec',
        '-T',
        'db',
        'psql',
        '-U',
        'fukulow',
        '-d',
        'fukulow',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `UPDATE accounts SET password_hash = (SELECT password_hash FROM accounts WHERE email = 'seed@example.invalid')
         WHERE email IN ('${memberEmail}'${revoked ? `, '${SEED_OWNER_EMAIL}'` : ''});`,
      ])

      if (scenario === 'org-switch') {
        console.log('Adding measured Account as Org B Member for org-switch scenario (#1184)...')
        dc([
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'fukulow',
          '-d',
          'fukulow',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          ORG_B_MEMBER_SETUP_SQL,
        ])
      }

      const signInRes = await apiContext.post('/api/v1/session', {
        data: { email: memberEmail, password: memberPassword },
      })
      if (signInRes.status() !== 200) {
        throw new Error(`Sign-in as ${memberEmail} failed with status ${signInRes.status()}`)
      }
      if (scenario === 'channel-first-visit') await verifyChannelFirstVisitSetup(apiContext)
      if (revoked) {
        ownerContext = await pwRequest.newContext({ baseURL: external ? process.env.FIRST_PAINT_API : baseUrl, ignoreHTTPSErrors: true })
        const ownerSignIn = await ownerContext.post('/api/v1/session', {
          data: { email: SEED_OWNER_EMAIL, password: memberPassword },
        })
        if (ownerSignIn.status() !== 200) throw new Error(`Seed Owner sign-in failed with status ${ownerSignIn.status()}`)
      }
      const storageState = await apiContext.storageState()
      // Provisioning uses the private app port; only timed navigations traverse TLS.
      if (external) for (const cookie of storageState.cookies) { cookie.domain = targetDomain; cookie.secure = true }

      const pgVersion = dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-Atc', 'SHOW server_version'])
      let imageDigest = process.env.FIRST_PAINT_IMAGE_DIGEST?.trim() || null
      if (!imageDigest && (!external || prebuiltImage)) {
        try {
          imageDigest = docker(['image', 'inspect', '--format', '{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}', image]) || null
        } catch {
          imageDigest = null
        }
      }
      const spkiHashes = startupCapture ? [] : await getServerSpkiHashes(Number(port))

      const switchBackReadiness =
        scenario === 'switch-back'
          ? await verifySwitchBackExpectedRowCount(apiContext, {
              orgId,
              channelId: hotChannelId,
              fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS,
              fixtureSource: SWITCH_BACK_FIXTURE_SOURCE,
            })
          : null

      // Trust Caddy's ephemeral SPKI at the CertVerifier layer so Chromium's HTTP disk cache
      // stores immutable static assets just like a production CA-signed deployment.
      const invalidateChromium = async (error: unknown) => {
        const failure = `Chromium guard: ${String(error)}`
        console.error(failure)
        await new Promise<void>((resolve, reject) => {
          if (!process.send || !process.connected) { reject(error); return }
          process.send({ kind: 'invalid', failure }, sendError => sendError ? reject(sendError) : resolve())
        })
      }
      let guarded: ReturnType<typeof startupChromium> | undefined
      try { if (ownedStartup) guarded = startupChromium(outDir, ownedStartup, invalidateChromium) }
      catch (error) { await invalidateChromium(error); throw error }
      const requestTracing = process.env.FIRST_PAINT_STARTUP_TRACES === '1' ||
        (!!startupCapture?.mode && process.env.FIRST_PAINT_STARTUP_TRACES !== '0')
      const startupProxy = startupCapture ? await startStartupProxy(new URL(baseUrl), startupCapture.fault,
        startupCapture.target, undefined, startupCapture.faultMode, requestTracing) : undefined
      const browser = await chromium.launch({
        ...guarded?.options,
        headless: true,
        args: [`--ignore-certificate-errors-spki-list=${startupProxy?.spkiHash ?? spkiHashes.join(',')}`,
          ...(guarded ? [guarded.marker] : []),
          ...(accessSwitchBack || startupProxy ? ['--disable-quic'] : []),
          ...(external ? [`--host-resolver-rules=MAP ${targetDomain} 127.0.0.1`] : [])],
      }).catch(async (error) => {
        if (guarded) await invalidateChromium(error)
        await startupProxy?.close()
        throw error
      })
      const verifyAffinity = guarded?.verifyAffinity
      try {
        if (verifyAffinity) await verifyAffinity()
        const navigationOrigin = startupProxy?.origin ?? baseUrl
        const directChannelPath = `/o/${orgId}/c/${hotChannelId}`
        const paths: Array<{ label: '/' | '/o/:org/c/:channel'; path: string }> = [
          { label: '/', path: '/' },
          { label: '/o/:org/c/:channel', path: directChannelPath },
        ]
        const unthrottledProfile: NetworkProfile = { label: 'unthrottled', rttMs: null, cdp: null }
        const pilotPaint = pilot ? await import('./wasm-cap-pilot/paint.ts') : undefined
        const pilotArtifacts = pilot ? await import('./wasm-cap-pilot/artifacts.ts') : undefined
        const browserCdp = pilot && pilotPaint ? await pilotPaint.checkPilotBrowser(browser, pilot) : undefined

        const warmupMetrics: RunMetrics[] = []
        if (!accessSwitchBack) {
          console.log(`Running ${warmupRuns} warm-up navigations to stabilize PostgreSQL buffer/plan cache...`)
          const warmupCtx = await browser.newContext({ viewport, storageState })
          try {
            for (let w = 1; w <= warmupRuns; w++) {
              try {
                const start = pilotArtifacts?.stamp()
                const metrics = await measurePageLoad(warmupCtx, navigationOrigin, '/', 'warm', unthrottledProfile, w, hotChannelId,
                  !!startupCapture, verifyAffinity)
                warmupMetrics.push(metrics)
                pilotArtifacts?.appendRecord(join(outDir, 'warmups.jsonl'), { start, end: pilotArtifacts.stamp(), metrics })
              } catch (error) {
                if (!startupCapture) throw error
                if (verifyAffinity) await verifyAffinity()
                console.warn(`Unscored startup warm-up ${w}: ${String(error)}`)
              }
            }
          } finally {
            await warmupCtx.close()
          }
        }

        if (pilot && pilotPaint && browserCdp) {
          await pilotPaint.collectPilotPaint({
            pilot, origin: navigationOrigin, browserCdp,
            prepare: async (page, cache, network, markPilotTimeline) => {
              await page.addInitScript(installFirstPaintProbe, { expectedOrg: orgId, expectedChannel: hotChannelId, markPilotTimeline })
              await configurePageNetwork(page.context(), page, cache, network)
            },
            measure: (page, runNumber) => collectRunMetrics(page, { runNumber, expectedOrg: orgId, expectedChannel: hotChannelId }),
          }, browser, { viewport, storageState }, paths, networkProfiles)
          placement?.recordComposePlacement(outDir, dc)
          return
        }

        const reportEnvelope = {
          proxy: profile,
          baseUrl,
          measuredAt: new Date().toISOString(),
          commit: commitSha,
          sourceSha,
          image,
          imageDigest,
          host: {
            platform: platform(),
            release: release(),
            arch: arch(),
            cpuModel: cpus()[0]?.model ?? 'unknown',
            cpus: cpus().length,
            memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
            nodeVersion: process.version,
          },
          postgresVersion: pgVersion,
          dataset: buildScenarioDataset(scenario, {
            source: 'load/hot-plans/seed.sql',
            organizationId: orgId,
            memberEmail,
            visibleChannels: channelFirstVisitSetup ? 51 : 50,
            publicChannels: channelFirstVisitSetup ? 41 : 40,
            privateChannels: 10,
            openedChannelId: revoked ? PRIVATE_CHANNEL_ID : hotChannelId,
            openedChannelName: revoked ? 'channel-41' : 'channel-1',
            openedChannelMessages: revoked ? 2_000 : 100_000,
            openedChannelTopics: revoked ? 0 : 2_000,
            ...(channelFirstVisitSetup
              ? { otherSeedChannelsMessagesEach: 2_000, firstVisitChannelMessages: 200 }
              : { otherChannelsMessagesEach: 2_000 }),
            membersInOrgA: channelFirstVisitSetup ? 10_020 : 10_000,
          }, revoked ? PRIVATE_CHANNEL_ID : hotChannelId),
          ...(channelFirstVisitSetup ? { channelFirstVisitSetup } : {}),
          ...(accessSwitchBack ? {} : { cdpThrottleProfile }),
          ...(process.env.FIRST_PAINT_RTT_MS?.trim()
            ? { rttProfilesMs: networkProfiles.map((n) => n.rttMs) }
            : {}),
          viewport,
          runsPerCell,
          warmupRuns,
        }

        const resultsPath = join(outDir, 'results.json')
        if (startupCapture && startupProxy) {
          await runStartupCapture({
            config: startupCapture, paths, profiles: networkProfiles, browser,
            contextOptions: { viewport, storageState }, proxy: startupProxy, output: outDir, runsPerCell, verifyAffinity,
            prime: (context, path, network) => primeStartupCache(context, `${navigationOrigin}${path}`,
              async (page) => {
                if (verifyAffinity) await verifyAffinity()
                return configurePageNetwork(context, page, 'cold', network)
              }),
            preparePage: async (page, network) => {
              await page.addInitScript(installFirstPaintProbe, {
                expectedOrg: orgId, expectedChannel: hotChannelId, notifyStartupTimeline: true,
              })
              return configurePageNetwork(page.context(), page, 'warm', network)
            },
          }, resultsPath, { ...reportEnvelope, baseUrl: navigationOrigin }, () => {
            const { status, stdout, stderr } = spawnSync('docker', [...composeFlags, 'logs', '--no-color', '--no-log-prefix', 'app'], {
              cwd: root, env, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024,
            })
            return status === 0 ? `${stdout}\n${stderr}` : ''
          })
          return
        }

        if (accessSwitchBack) {
          const results = await collectAccessSwitchBackCells({
            scenario: accessSwitchBack, sourceSha, apiContext, ownerContext, browser,
            upstreamUrl: baseUrl, storageState, viewport, networkProfiles, runsPerCell, warmupRuns,
            installProbe: installFirstPaintProbe,
            warmup: async (proxyUrl, path) => {
              const context = await browser.newContext({ viewport, storageState })
              try {
                for (let w = 1; w <= warmupRuns; w++) {
                  const warmPath = w % 2 === 1 ? path : `/o/${orgId}/c/${SWITCH_BACK_CHANNEL_2_ID}`
                  const channelId = warmPath.split('/').at(-1)!
                  await measurePageLoad(context, proxyUrl, warmPath, 'warm', unthrottledProfile, w, channelId)
                }
              } finally {
                await context.close()
              }
            },
          })
          writeFileSync(resultsPath, JSON.stringify({ ...reportEnvelope, scenario, ...results }, null, 2))
          console.log(`Saved full measurement results to ${resultsPath}`)
          return
        }

        if (scenario === 'load') {
          const rawCells: Record<string, RunMetrics[]> = {}
          const summaries: CellSummary[] = []

          for (const net of networkProfiles) {
            for (const p of paths) {
              const coldRuns: RunMetrics[] = []
              const warmRuns: RunMetrics[] = []
              console.log(`Measuring path=${p.label} network=${net.label} (${runsPerCell} cold + ${runsPerCell} warm runs)...`)

              for (let i = 1; i <= runsPerCell; i++) {
                const context = await browser.newContext({
                  viewport,
                  storageState,
                })
                try {
                  const cold = await measurePageLoad(context, baseUrl, p.path, 'cold', net, i)
                  coldRuns.push(cold)
                  const warm = await measurePageLoad(context, baseUrl, p.path, 'warm', net, i)
                  warmRuns.push(warm)
                } finally {
                  await context.close()
                }
              }

              const coldKey = `${p.label}|${net.label}|cold`
              const warmKey = `${p.label}|${net.label}|warm`
              rawCells[coldKey] = coldRuns
              rawCells[warmKey] = warmRuns
              summaries.push(summarizeCell(p.label, p.path, net.label, 'cold', coldRuns))
              summaries.push(summarizeCell(p.label, p.path, net.label, 'warm', warmRuns))
            }
          }

          const report = buildLoadReport(reportEnvelope, warmupMetrics, summaries, rawCells)
          const { channelReads } = report
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
          if (channelReads.status === 'invalid') {
            console.warn(`Target 1 channelReads status: invalid (${channelReads.invalidCells.length} invalid cell(s))`)
          }
        } else if (scenario === 'org-switch') {
          const rawCells: Record<string, OrgSwitchRunMetrics[]> = {}
          const summaries: OrgSwitchCellSummary[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=org-switch network=${net.label} (${SCENARIO_WARMUP_RUNS} warm-up + ${runsPerCell} recorded runs)...`,
            )
            for (let w = 1; w <= SCENARIO_WARMUP_RUNS; w++) {
              await measureOrgSwitchRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                installProbe: installFirstPaintProbe,
              })
            }
            const runs: OrgSwitchRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureOrgSwitchRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  installProbe: installFirstPaintProbe,
                }),
              )
            }
            const cellKey = `org-switch|${net.label}|warm`
            rawCells[cellKey] = runs
            summaries.push(summarizeOrgSwitchCell(net, runs))
          }

          const report = {
            ...reportEnvelope,
            scenario,
            scenarioWarmupRunsPerProfile: SCENARIO_WARMUP_RUNS,
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
        } else if (scenario === 'switch-back') {
          if (!switchBackReadiness) {
            throw new Error('Setup failure: missing pre-warmup switchBackReadiness')
          }
          const rawCells: Record<string, SwitchBackRunMetrics[]> = {}
          const summaries: SwitchBackCellSummary[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=switch-back network=${net.label} (${SCENARIO_WARMUP_RUNS} warm-up + ${runsPerCell} recorded runs, expectedRowCount=${switchBackReadiness.expectedRowCount})...`,
            )
            for (let w = 1; w <= SCENARIO_WARMUP_RUNS; w++) {
              await measureSwitchBackRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                expectedRowCount: switchBackReadiness.expectedRowCount,
                installProbe: installFirstPaintProbe,
              })
            }
            const runs: SwitchBackRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureSwitchBackRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  expectedRowCount: switchBackReadiness.expectedRowCount,
                  installProbe: installFirstPaintProbe,
                }),
              )
            }
            const cellKey = `switch-back|${net.label}|warm`
            rawCells[cellKey] = runs
            summaries.push(summarizeSwitchBackCell(net, runs))
          }

          const report = {
            ...reportEnvelope,
            scenario,
            scenarioWarmupRunsPerProfile: SCENARIO_WARMUP_RUNS,
            switchBackReadiness,
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
        } else {
          const rawCells: Record<string, ChannelFirstVisitRunMetrics[]> = {}
          const summaries: ChannelFirstVisitCellSummary[] = []
          const markdown: string[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=channel-first-visit network=${net.label} (${SCENARIO_WARMUP_RUNS} warm-up + ${runsPerCell} recorded runs, requireAuthorLookup=${requireAuthorLookup})...`,
            )
            for (let w = 1; w <= SCENARIO_WARMUP_RUNS; w++) {
              await measureChannelFirstVisitRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                requireAuthorLookup,
                installProbe: installFirstPaintProbe,
              })
            }
            const runs: ChannelFirstVisitRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureChannelFirstVisitRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  requireAuthorLookup,
                  installProbe: installFirstPaintProbe,
                }),
              )
            }
            const cellKey = `channel-first-visit|${net.label}|warm`
            rawCells[cellKey] = runs
            const summary = summarizeChannelFirstVisitCell(net, runs)
            summaries.push(summary)
            const table = formatFirstVisitBodyBytesMarkdown(cellKey, summary.apiBodyBytes)
            markdown.push(table)
            console.log(table)
          }

          const report = {
            ...reportEnvelope,
            scenario,
            scenarioWarmupRunsPerProfile: SCENARIO_WARMUP_RUNS,
            scenarioOptions: {
              requireAuthorLookup,
            },
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
          writeFileSync(join(outDir, 'summary.md'), `${markdown.join('\n\n')}\n`)
        }
        console.log(`Saved full measurement results to ${resultsPath}`)
      } finally {
        await (guarded ? guarded.close(browser) : browser.close()).finally(() => startupProxy?.close())
      }
    } finally {
      await ownerContext?.dispose()
      await apiContext.dispose()
    }
  } finally {
    console.log(`Tearing down Compose stack (${project})...`)
    try {
      if (ownedStartup) {
        const problems = removeOwnedStartupResources(args => docker(args, undefined, startupDockerTimeoutMs), ownedStartup.owner, project)
        if (problems.length) throw new Error(problems.join('; '))
      } else if (!external) dc(['down', '-v', '--remove-orphans'])
    } catch (err) {
      console.error('Failed to tear down compose stack:', err)
      if (pilot) throw err
      process.exitCode = 1
    }
    try {
      // A prebuilt image (FIRST_PAINT_IMAGE) is reused across interleaved rounds, so it is never removed here.
      if (!external && !prebuiltImage) docker(['image', 'rm', '-f', image])
    } catch {
      // ignore
    }
    rmSync(overridePath, { force: true })
    rmSync(dockerConfigDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await main()
}
