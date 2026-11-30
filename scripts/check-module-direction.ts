import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function run(command: string, args: string[], env = process.env): string {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`)
  return result.stdout.trim()
}

export function buildDriver(fixture = false): string {
  const sysroot = run('rustc', ['--print', 'sysroot'])
  const source = join(root, 'scripts/module-direction.rs')
  const hash = createHash('sha256').update(readFileSync(source)).update(run('rustc', ['-Vv']))
    .update(String(fixture)).digest('hex')
  // Cargo hashes the wrapper path into artifact names. Changing the checker must
  // invalidate checked artifacts, while ordinary dependency builds stay reusable.
  const directory = join(root, 'target/module-direction', hash)
  mkdirSync(directory, { recursive: true })
  const driver = join(directory, 'module-direction')
  // rustc-dev supplies real name resolution without a parser/name-resolver dependency.
  // Bootstrap is limited to compiling this development tool, never the application.
  run('clippy-driver', [
    '--edition=2024', '--crate-name', 'module_direction', '-Dwarnings',
    ...(fixture ? ['--cfg', 'module_direction_fixture'] : []),
    // An absolute rpath to the sysroot lib: since Rust 1.99.1, `-C rpath=yes` points only at
    // rustlib, where librustc_driver's `$ORIGIN/../lib` cannot reach libLLVM.
    '-C', `link-arg=-Wl,-rpath,${join(sysroot, 'lib')}`, '-L', join(sysroot, 'lib'),
    source, '-o', driver,
  ], { ...process.env, RUSTC_BOOTSTRAP: 'module_direction' })
  return driver
}

export function checkWorkspace(driver: string): void {
  // Reject before Cargo: cached artifacts must not hide an attempted override.
  if (process.env.MODULE_DIRECTION_EDGES !== undefined) {
    throw new Error('MODULE_DIRECTION_EDGES is only supported by the fixture driver')
  }
  // Check dependency declarations too: integration tests and examples can have
  // arbitrary rustc crate names, and unused or target-specific edges have no HIR.
  const { packages } = JSON.parse(run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'])) as {
    packages: { name: string; dependencies: { name: string }[] }[]
  }
  const workspace = new Set(packages.map(pkg => pkg.name))
  for (const pkg of packages) {
    for (const dep of pkg.dependencies) {
      const bot = 'fukulow-load-bot'
      if (workspace.has(dep.name) && (pkg.name === bot || dep.name === bot)
          && !(pkg.name === bot && ['fukulow-api', 'fukulow-client-core'].includes(dep.name))) {
        throw new Error(`module direction: ${pkg.name} must not depend on ${dep.name}`)
      }
    }
  }
  run('cargo', ['check', '--locked', '--all-targets', '--features', 'fukulow-client-core/wasm'], {
    ...process.env,
    RUSTC_WORKSPACE_WRAPPER: driver,
  })
}

if (import.meta.main) {
  try {
    checkWorkspace(buildDriver())
    console.log('Module direction: production and test targets passed')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
