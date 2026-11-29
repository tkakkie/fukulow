// Static scan of Rust sources for test functions and the module tree that places them in a cargo test binary.
// What is detected and refused is documented in check-invariants.ts.
import type { TestStatus } from './check-invariants.ts'

/** Replace comments, string and char literals with spaces (newlines kept). */
export function blankRustCommentsAndStrings(src: string): string {
  const out: string[] = []
  const n = src.length
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) out.push(src[k] === '\n' ? '\n' : ' ')
  }
  let i = 0
  while (i < n) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      let j = i
      while (j < n && src[j] !== '\n') j++
      blank(i, j)
      i = j
    } else if (c === '/' && src[i + 1] === '*') {
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') (depth++, (j += 2))
        else if (src[j] === '*' && src[j + 1] === '/') (depth--, (j += 2))
        else j++
      }
      blank(i, j)
      i = j
    } else if ((c === 'r' || c === 'b') && /^b?r#*"/.test(src.slice(i, i + 40)) && !/\w/.test(src[i - 1] ?? '')) {
      // raw (byte) string: r"..", r#".."#, br#".."#
      const m = /^b?r(#*)"/.exec(src.slice(i, i + 40))!
      const close = '"' + m[1]
      const end = src.indexOf(close, i + m[0].length)
      const j = end === -1 ? n : end + close.length
      blank(i, j)
      i = j
    } else if (c === '"' || (c === 'b' && src[i + 1] === '"' && !/\w/.test(src[i - 1] ?? ''))) {
      let j = c === '"' ? i + 1 : i + 2
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      j = Math.min(j + 1, n)
      blank(i, j)
      i = j
    } else if (c === "'") {
      // char literal ('a', '\n', '\u{..}') vs lifetime ('a)
      const m = /^'(?:\\[^']+|[^\\'])'/.exec(src.slice(i, i + 14))
      if (m) {
        blank(i, i + m[0].length)
        i += m[0].length
      } else {
        out.push(c)
        i++
      }
    } else {
      out.push(c)
      i++
    }
  }
  return out.join('')
}

const ATTR = /#\[(?:[^[\]]|\[[^\]]*\])*\]/g
const ATTRS_THEN_FN = /((?:#\[(?:[^[\]]|\[[^\]]*\])*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/g
const TEST_ATTR = /^#\[\s*(?:test|tokio::test|sqlx::test|fukulow_test::test)\b/
const IGNORE_ATTR = /^#\[\s*ignore\b/
const PLAIN_CFG_TEST = /^#\[\s*cfg\s*\(\s*test\s*\)\s*\]$/

const isConditionalAttr = (a: string) => /^#\[\s*cfg(?:_attr)?\b/.test(a) && !PLAIN_CFG_TEST.test(a)
const PATH_ATTR = /^#\[\s*(?:path\b|cfg_attr\b[^\]]*\bpath\b)/
// An optional attribute run, then `mod name;` / `mod name {`; or a bare brace; or constructs that can hide modules.
const MOD_TOKEN = new RegExp(
  `((?:${ATTR.source}\\s*)*)(?:pub(?:\\([^)]*\\))?\\s+)?\\bmod\\s+([A-Za-z_]\\w*)\\s*([;{])|[{}]|\\binclude!|\\bmacro_rules\\b`,
  'g',
)

/** A `mod name;` declaration (file module) with the inline modules enclosing it. */
export type ModDecl = { name: string; inline: string[]; conditional: boolean }
/** An inline `mod name { .. }` body: its path from the file root and the source range of the body. */
type InlineMod = { path: string[]; start: number; end: number; conditional: boolean }
export type ModScan = { decls: ModDecl[]; inlines: InlineMod[]; balanced: boolean; opaque: string | null }

/** Small declaration scan over comment/string-blanked source: `mod` declarations and inline mod bodies by brace matching. */
export function scanModules(code: string): ModScan {
  const scan: ModScan = { decls: [], inlines: [], balanced: true, opaque: null }
  type Frame = { name: string | null; start: number; conditional: boolean }
  const stack: Frame[] = []
  const names = () => stack.filter((f) => f.name !== null).map((f) => f.name as string)
  const inheritedConditional = () => stack.some((f) => f.conditional)
  for (const m of code.matchAll(MOD_TOKEN)) {
    const end = m.index + m[0].length
    if (m[0] === '{') stack.push({ name: null, start: end, conditional: false })
    else if (m[0] === '}') {
      const f = stack.pop()
      if (!f) scan.balanced = false
      else if (f.name !== null) scan.inlines.push({ path: [...names(), f.name], start: f.start, end: m.index, conditional: f.conditional || inheritedConditional() })
    } else if (m[0].startsWith('include!')) scan.opaque ??= 'include! can pull in module declarations'
    else if (m[0].startsWith('macro_rules')) scan.opaque ??= 'macro_rules! can generate module declarations'
    else {
      const attrs = m[1].match(ATTR) ?? []
      if (attrs.some((a) => PATH_ATTR.test(a))) scan.opaque ??= '#[path] on a mod declaration is not resolved'
      const conditional = attrs.some(isConditionalAttr) || inheritedConditional()
      if (m[3] === ';') scan.decls.push({ name: m[2], inline: names(), conditional })
      else stack.push({ name: m[2], start: end, conditional })
    }
  }
  if (stack.length > 0) scan.balanced = false
  return scan
}

export type RustTest = { name: string; ignored: boolean; conditional: boolean; inline: string[] }
export type RustFile = { tests: RustTest[]; scan: ModScan }

export function analyzeRust(src: string): RustFile {
  const code = blankRustCommentsAndStrings(src)
  const scan = scanModules(code)
  const tests: RustTest[] = []
  for (const m of code.matchAll(ATTRS_THEN_FN)) {
    const attrs = m[1].match(ATTR) ?? []
    if (!attrs.some((a) => TEST_ATTR.test(a))) continue
    let enclosing: InlineMod | null = null
    for (const i of scan.inlines) if (i.start <= m.index && m.index < i.end && (!enclosing || i.path.length > enclosing.path.length)) enclosing = i
    tests.push({
      name: m[2],
      ignored: attrs.some((a) => IGNORE_ATTR.test(a)),
      conditional: attrs.some(isConditionalAttr) || (enclosing?.conditional ?? false),
      inline: enclosing?.path ?? [],
    })
  }
  return { tests, scan }
}

/** Rust functions carrying a test attribute, with their ignore/cfg state and inline module path. */
export function rustTests(src: string): RustTest[] {
  return analyzeRust(src).tests
}

type Place = { binary: string; modPath: string[] }
type ModuleTree = {
  places: Map<string, Place[]>
  unsure: Map<string, string>
  opaque: Map<string, string>
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'))

/**
 * Resolves `mod x;` declarations from server crate roots (x.rs or x/mod.rs, relative to the declaring file's
 * module directory and any enclosing inline mods). `unsure` files are reached conditionally or twice;
 * `opaque` records unresolved source trees or integration binaries.
 */
export function buildModuleTree(files: Map<string, RustFile>): ModuleTree {
  const tree: ModuleTree = { places: new Map(), unsure: new Map(), opaque: new Map() }
  const visit = (file: string, binary: string, modPath: string[], conditional: boolean, chain: string[]) => {
    const f = files.get(file)
    if (!f) return
    if (chain.includes(file)) return void tree.unsure.set(file, 'module declarations form a cycle')
    const places = tree.places.get(file) ?? []
    if (places.some((p) => p.binary === binary)) return void tree.unsure.set(file, 'declared by more than one `mod`')
    tree.places.set(file, [...places, { binary, modPath }])
    if (conditional) tree.unsure.set(file, 'reached through a conditional #[cfg(...)] on a `mod` declaration')
    const scope = binary.startsWith('tests/') ? binary : 'src'
    const opaque = f.scan.opaque ?? (!f.scan.balanced ? 'unbalanced braces (cannot scan modules)' : null)
    if (opaque && !tree.opaque.has(scope)) tree.opaque.set(scope, `${file}: ${opaque}`)
    const base = file.split('/').pop() as string
    const childDir = chain.length === 0 || /^(?:mod|lib|main)\.rs$/.test(base) ? dirOf(file) : file.replace(/\.rs$/, '')
    for (const d of f.scan.decls) {
      const dir = [childDir, ...d.inline].join('/')
      const found = [`${dir}/${d.name}.rs`, `${dir}/${d.name}/mod.rs`].filter((c) => files.has(c))
      if (found.length > 1) for (const c of found) tree.unsure.set(c, 'module file is ambiguous (x.rs and x/mod.rs)')
      if (found.length === 1) visit(found[0], binary, [...modPath, ...d.inline, d.name], conditional || d.conditional, [...chain, file])
    }
  }
  visit('server/src/lib.rs', 'src/lib.rs', [], false, [])
  visit('server/src/main.rs', 'src/main.rs', [], false, [])
  for (const file of files.keys())
    if (/^server\/tests\/[^/]+\.rs$/.test(file)) visit(file, file.slice('server/'.length), [], false, [])
  return tree
}

/** Maps a Rust test in `file` to its nextest name and binary. Refuses ambiguous mappings. */
export function rustPlacement(file: string, t: RustTest, files: Map<string, RustFile>, tree: ModuleTree): TestStatus {
  const f = files.get(file)
  const refuse = (why: string): TestStatus => ({ runs: true, refuse: why })
  const names = (binary: string, modPath: string[]) => ({ binary, name: [...modPath, ...t.inline, t.name].join('::') })
  const integration = /^server\/tests\/([^/]+\.rs)$/.exec(file)
  if (integration) {
    if (!f?.scan.balanced) return refuse('module nesting cannot be scanned (unbalanced braces)')
    return { runs: true, expect: [names(`tests/${integration[1]}`, [])] }
  }
  const nestedIntegration = /^server\/tests\/.+\.rs$/.test(file)
  if (!nestedIntegration && !/^server\/src\/(?!bin\/).+\.rs$/.test(file))
    return refuse('path cannot be mapped to a cargo test binary')
  const sourceOpaque = tree.opaque.get('src')
  if (!nestedIntegration && sourceOpaque) return refuse(`module tree cannot be resolved (${sourceOpaque})`)
  const places = tree.places.get(file)
  if (!places) return refuse('is not in the Rust module tree: no `mod` declaration reaches the file from a supported crate root')
  const unsure = tree.unsure.get(file)
  if (unsure) return refuse(`module tree position is ambiguous (${unsure})`)
  for (const { binary } of places) {
    const opaque = tree.opaque.get(binary)
    if (opaque) return refuse(`module tree cannot be resolved for ${binary} (${opaque})`)
  }
  return { runs: true, expect: places.map((p) => names(p.binary, p.modPath)) }
}
