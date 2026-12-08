// Regression tests for reconciling the static Rust scan with `cargo nextest list`.
import { describe, expect, it } from 'vitest'
import { checkRows, parseInvariants, collectKnownTests } from './check-invariants.ts'
import { reconcileWithCargoList, cargoList, type ListedTest } from './cargo-list.ts'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('reconciliation with the nextest list', () => {
  const makeRoot = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'inv-list-'))
    mkdirSync(join(root, 'web'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }
  const t = '#[test]\nfn real() {}\n'
  const lib = (name: string) => ({ binary: 'src/lib.rs', name })
  const checker = (root: string, listed: ListedTest[]) => {
    const known = reconcileWithCargoList(collectKnownTests(root), listed)
    return (ref: string) => checkRows(parseInvariants(`| Rule | Test |\n|---|---|\n| r | \`${ref}\` |`).rows, known)
  }

  const root = makeRoot({
    'server/Cargo.toml': '[package]\nname = "x"\n',
    'server/src/lib.rs': 'pub mod channels;\npub mod auth;\n#[cfg(test)]\nmod tests {\n#[test]\nfn real() {}\n}\n',
    'server/src/main.rs': '#[cfg(test)]\nmod tests {\n#[test]\nfn real() {}\n}\n',
    'server/src/channels.rs': '#[cfg(test)]\nmod tests;\n',
    'server/src/channels/tests.rs': 'mod names;\n#[test]\nfn real() {}\n',
    'server/src/channels/tests/names.rs': t,
    'server/src/auth.rs': 'mod throttle;\nmod sub;\n',
    'server/src/auth/throttle.rs': '#[cfg(test)]\nmod tests {\n#[test]\nfn real() {}\n}\n',
    'server/src/auth/sub/mod.rs': t,
    'server/src/unused_guard.rs': t,
    'server/src/orphan/mod.rs': t,
    'server/tests/auth.rs': t,
    'server/tests/helpers/mod.rs': t,
  })
  const listed = [
    lib('channels::tests::names::real'),
    lib('channels::tests::real'),
    lib('auth::throttle::tests::real'),
    lib('auth::sub::real'),
    lib('tests::real'),
    { binary: 'src/main.rs', name: 'tests::real' },
    { binary: 'tests/auth.rs', name: 'real' },
  ]
  const check = checker(root, listed)

  it('passes real tests: integration binary, nested module files, mod.rs, inline mods (positive)', () => {
    expect(check('server/tests/auth.rs::real')).toEqual([])
    expect(check('server/src/channels/tests/names.rs::real')).toEqual([])
    expect(check('server/src/channels/tests.rs::real')).toEqual([])
    expect(check('server/src/auth/throttle.rs::real')).toEqual([])
    expect(check('server/src/auth/sub/mod.rs::real')).toEqual([])
    expect(check('server/src/lib.rs::real')).toEqual([])
    expect(check('server/src/main.rs::real')).toEqual([])
  })

  it('fails a referenced test in a file outside the module tree (negative)', () => {
    expect(check('server/src/unused_guard.rs::real')[0]).toContain('module tree')
    expect(check('server/src/orphan/mod.rs::real')[0]).toContain('module tree')
  })

  it('refuses an unreferenced file whose test name collides with an inline mod test in lib.rs (negative)', () => {
    const r = makeRoot({
      'server/src/lib.rs': '#[cfg(test)]\nmod unused_guard {\n#[test]\nfn real() {}\n}\n',
      'server/src/unused_guard.rs': t,
    })
    const c = checker(r, [lib('unused_guard::real')])
    expect(c('server/src/lib.rs::real')).toEqual([])
    const errors = c('server/src/unused_guard.rs::real')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('not in the Rust module tree')
  })

  it('matches exact names: a child module test does not satisfy its parent file, and the wrong binary does not count', () => {
    const r = makeRoot({
      'server/src/lib.rs': 'mod a;\n',
      'server/src/a.rs': '#[cfg(test)]\nmod b;\n#[test]\nfn real() {}\n',
      'server/src/a/b.rs': t,
      'server/src/main.rs': '',
    })
    const onlyChild = checker(r, [lib('a::b::real')])
    expect(onlyChild('server/src/a/b.rs::real')).toEqual([])
    expect(onlyChild('server/src/a.rs::real')[0]).toContain('cargo nextest list')
    const wrongBinary = checker(r, [{ binary: 'src/main.rs', name: 'a::real' }, lib('a::b::real')])
    expect(wrongBinary('server/src/a.rs::real')[0]).toContain('src/lib.rs')
  })

  it('refuses ambiguous module trees (fail closed)', () => {
    const cases: [string, Record<string, string>, string, string][] = [
      ['conditional mod declaration', { 'server/src/lib.rs': '#[cfg(feature = "x")]\nmod a;\n', 'server/src/a.rs': t }, 'server/src/a.rs', 'a::real'],
      ['declared twice', { 'server/src/lib.rs': 'mod a;\nmod a;\n', 'server/src/a.rs': t }, 'server/src/a.rs', 'a::real'],
      ['x.rs and x/mod.rs both exist', { 'server/src/lib.rs': 'mod a;\n', 'server/src/a.rs': t, 'server/src/a/mod.rs': t }, 'server/src/a.rs', 'a::real'],
      ['#[path]', { 'server/src/lib.rs': '#[path = "elsewhere.rs"]\nmod a;\nmod b;\n', 'server/src/b.rs': t }, 'server/src/b.rs', 'b::real'],
      ['include!', { 'server/src/lib.rs': 'include!("gen.rs");\nmod b;\n', 'server/src/b.rs': t }, 'server/src/b.rs', 'b::real'],
      ['unbalanced braces', { 'server/src/lib.rs': 'mod b;\nfn f() {\n', 'server/src/b.rs': t }, 'server/src/b.rs', 'b::real'],
    ]
    for (const [label, files, file, listedName] of cases) {
      const errors = checker(makeRoot(files), [lib(listedName)])(`${file}::real`)
      expect(errors, label).toHaveLength(1)
    }
  })

  it('does not let a same-named test in a/b/c.rs satisfy a reference to a/b.rs (negative)', () => {
    const r = makeRoot({
      'server/src/lib.rs': 'mod a;\n',
      'server/src/a.rs': 'mod b;\n',
      'server/src/a/b.rs': '#[cfg(test)]\nmod c;\n#[test]\nfn real() {}\n',
      'server/src/a/b/c.rs': t,
    })
    const c = checker(r, [lib('a::b::c::real')])
    expect(c('server/src/a/b/c.rs::real')).toEqual([])
    expect(c('server/src/a/b.rs::real')[0]).toContain('a::b::real')
    expect(c('server/src/a.rs::real')).toHaveLength(1)
  })

  it('requires a module declared by both lib.rs and main.rs to be listed in both binaries (negative)', () => {
    const r = makeRoot({
      'server/src/lib.rs': '#[cfg(test)]\nmod tests {\n#[test]\nfn real() {}\n}\n',
      'server/src/main.rs': '#[cfg(test)]\nmod tests {\n#[test]\nfn real() {}\n}\n',
    })
    const main = (name: string) => ({ binary: 'src/main.rs', name })
    expect(checker(r, [lib('tests::real'), main('tests::real')])('server/src/lib.rs::real')).toEqual([])
    expect(checker(r, [lib('tests::real')])('server/src/main.rs::real')[0]).toContain('src/main.rs')
    expect(checker(r, [main('tests::real')])('server/src/lib.rs::real')[0]).toContain('src/lib.rs')
  })

  it('uses the CI build flags and lists only runnable server tests from stdout', () => {
    const bin = mkdtempSync(join(tmpdir(), 'inv-fakecargo-'))
    const test = { kind: 'test', 'filter-match': { status: 'matches' } }
    const suite = { 'package-name': 'x', 'binary-name': 'x', status: 'listed', testcases: { real: test } }
    const output = JSON.stringify({ 'rust-suites': {
      x: { ...suite, kind: 'lib', testcases: {
        'a::real': test,
        ignored: { kind: 'test', 'filter-match': { status: 'mismatch', reason: 'ignored' } },
        filtered: { kind: 'test', 'filter-match': { status: 'mismatch', reason: 'default-filter' } },
        benchmark: { ...test, kind: 'benchmark' },
      } },
      'x::bin/x': { ...suite, kind: 'bin' },
      'x::sample': { ...suite, kind: 'test', 'binary-name': 'sample' },
      other: { ...suite, kind: 'lib', 'package-name': 'other' },
    } })
    writeFileSync(join(bin, 'cargo'), `#!/bin/sh
printf '%s\\n' "$@" > cargo-args
printf '%s\\n' '${output}'
echo 'unexpected stderr' >&2
`, { mode: 0o755 })
    const r = makeRoot({ 'server/Cargo.toml': '[package]\nname = "x"\n' })
    const saved = process.env.PATH
    process.env.PATH = `${bin}:${saved}`
    try {
      expect(cargoList(r)).toEqual([
        { binary: 'src/lib.rs', name: 'a::real' },
        { binary: 'src/main.rs', name: 'real' },
        { binary: 'tests/sample.rs', name: 'real' },
      ])
      expect(readFileSync(join(r, 'cargo-args'), 'utf8').trim().split('\n')).toEqual([
        'nextest', 'list', '--locked', '--features', 'fukulow-client-core/wasm', '--message-format', 'json',
      ])
    } finally {
      process.env.PATH = saved
    }
  })

  it('matches nested integration tests by their declared module path and binary', () => {
    const r = makeRoot({
      'server/tests/contract.rs': 'mod contract { mod document; mod orphan { #[test] fn real() {} } }\n',
      'server/tests/contract/document.rs': t,
      'server/tests/contract/orphan.rs': t,
      'server/tests/other.rs': '#[path = "elsewhere.rs"]\nmod elsewhere;\n',
    })
    const binary = 'tests/contract.rs'
    const ref = 'server/tests/contract/document.rs::real'
    const c = checker(r, [{ binary, name: 'contract::document::real' }, { binary, name: 'contract::orphan::real' }])
    expect(c(ref)).toEqual([])
    expect(c('server/tests/contract/orphan.rs::real')[0]).toContain('not in the Rust module tree')
    expect(checker(r, [{ binary, name: 'document::real' }])(ref)[0]).toContain('contract::document::real')
    expect(checker(r, [{ binary: 'tests/other.rs', name: 'contract::document::real' }])(ref)[0]).toContain(binary)
  })

  it('trusts an integration sibling and resolves children beside a literal path file', () => {
    const r = makeRoot({
      'server/tests/x.rs': '#[path = "support/pools.rs"] mod test_support;\nmod sibling;',
      'server/tests/sibling/mod.rs': t,
      'server/tests/support/pools.rs': 'mod child;\n' + t,
      'server/tests/support/child.rs': t,
      'server/tests/support/pools/child.rs': t,
    })
    const binary = 'tests/x.rs'
    const c = checker(r, [
      { binary, name: 'sibling::real' },
      { binary, name: 'test_support::real' },
      { binary, name: 'test_support::child::real' },
    ])
    expect(c('server/tests/sibling/mod.rs::real')).toEqual([])
    expect(c('server/tests/support/pools.rs::real')).toEqual([])
    expect(c('server/tests/support/child.rs::real')).toEqual([])
    expect(c('server/tests/support/pools/child.rs::real')[0]).toContain('not in the Rust module tree')
  })

  it('refuses a nested integration file reached through an opaque source tree', () => {
    const r = makeRoot({
      'server/src/lib.rs': `
macro_rules! hide { ($($t:tt)*) => {}; }
hide!(#[path = "../tests/support/shared.rs"] mod shared;);
mod shared { ${t} }
`,
      'server/tests/support/shared.rs': t,
    })
    const c = checker(r, [lib('shared::real')])
    expect(c('server/tests/support/shared.rs::real')).toEqual([
      expect.stringContaining('module tree cannot be resolved for src/lib.rs (server/src/lib.rs: macro_rules!'),
    ])
  })

  it.each([
    ['missing target', 'support/missing.rs'],
    ['absolute path', '/support/pools.rs'],
  ])('refuses a listed integration sibling with an unresolved path (%s)', (_label, path) => {
    const r = makeRoot({
      'server/tests/x.rs': `#[path = "${path}"] mod test_support;\nmod sibling;`,
      'server/tests/sibling/mod.rs': t,
      'server/tests/support/pools.rs': t,
    })
    const c = checker(r, [{ binary: 'tests/x.rs', name: 'sibling::real' }])
    expect(c('server/tests/sibling/mod.rs::real')).toEqual([
      expect.stringContaining('#[path] on a mod declaration is not resolved'),
    ])
  })

  it('refuses a listed file reached through both a path attribute and a normal declaration', () => {
    const r = makeRoot({
      'server/tests/x.rs': '#[path = "support/pools.rs"] mod test_support;\nmod support { mod pools; }',
      'server/tests/support/pools.rs': t,
    })
    const binary = 'tests/x.rs'
    const c = checker(r, [{ binary, name: 'test_support::real' }, { binary, name: 'support::pools::real' }])
    expect(c('server/tests/support/pools.rs::real')).toEqual([expect.stringContaining('declared by more than one `mod`')])
  })

  it('refuses listed tests in both files of a path cycle', () => {
    const r = makeRoot({
      'server/tests/x.rs': '#[path = "support/pools.rs"] mod test_support;\n' + t,
      'server/tests/support/pools.rs': '#[path = "../x.rs"] mod back;\n' + t,
    })
    const binary = 'tests/x.rs'
    const c = checker(r, [{ binary, name: 'real' }, { binary, name: 'test_support::real' }])
    for (const file of ['server/tests/x.rs', 'server/tests/support/pools.rs'])
      expect(c(`${file}::real`)).toEqual([expect.stringContaining('module declarations form a cycle')])
  })

  it('refuses a listed literal path module under a non-test cfg', () => {
    const r = makeRoot({
      'server/tests/x.rs': '#[cfg(feature = "extra")] #[path = "support/pools.rs"] mod test_support;',
      'server/tests/support/pools.rs': 'mod child;\n' + t,
      'server/tests/support/child.rs': t,
    })
    const binary = 'tests/x.rs'
    const c = checker(r, [{ binary, name: 'test_support::real' }, { binary, name: 'test_support::child::real' }])
    for (const file of ['server/tests/support/pools.rs', 'server/tests/support/child.rs'])
      expect(c(`${file}::real`)).toEqual([expect.stringContaining('conditional #[cfg(...)]')])
  })

  it('fails an unmappable path', () => {
    expect(check('server/tests/helpers/mod.rs::real')[0]).toContain('not in the Rust module tree')
  })

  it('fails when cargo is unavailable instead of skipping', () => {
    const saved = process.env.PATH
    process.env.PATH = ''
    try {
      expect(() => cargoList(root)).toThrow(/cargo is required/)
    } finally {
      process.env.PATH = saved
    }
  })
})
