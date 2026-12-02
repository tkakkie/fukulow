// Generate executable state transitions with varied branches and small integer constants.
const prefix = 'wasm_cap_padding_'
export const paddingPath = 'client-core/src/wasm_cap_padding.rs'
export const paddingModule = '\n#[cfg(all(feature = "wasm", target_arch = "wasm32"))]\nmod wasm_cap_padding;\n'

export function makePadding(functions: number) {
  let seed = 1308
  function next(bound: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 12) % bound
  }

  return Array.from({ length: functions }, (_, index) => {
    const branches = Array.from({ length: 8 + next(9) }, (_, state) => {
      const offset = 1 + next(2048)
      const limit = 1 + next(4096)
      const mask = 1 << next(16)
      const rotate = 1 + next(11)
      const update = [
        `value.wrapping_add(event ^ ${offset})`,
        `value.wrapping_sub(event | ${offset})`,
        `value.rotate_left(${rotate}) ^ event.wrapping_add(${offset})`,
        `value.wrapping_mul(${3 + 2 * next(31)}) ^ event`,
      ][next(4)]
      return `            ${state} => if event & ${mask} != 0 && value < ${limit} { (value, ${next(16)}) } else { (${update}, ${next(16)}) },`
    }).join('\n')
    return `#[wasm_bindgen::prelude::wasm_bindgen(skip_typescript)]
pub fn ${prefix}${index}(mut value: u32, mut state: u32, event: u32) -> u32 {
    for shift in [0u32, 5, 10, 15] {
        let event = event >> shift;
        (value, state) = match state & 15 {
${branches}
            _ => (value ^ event, event & 15),
        };
    }
    value ^ state
}
`
  }).join('\n')
}

export function verifyPadding(wasm: Buffer, expected: number) {
  const count = WebAssembly.Module.exports(new WebAssembly.Module(Uint8Array.from(wasm)))
    .filter(entry => entry.name.startsWith(prefix) && entry.kind === 'function').length
  if (count !== expected) throw new Error(`Expected ${expected} Wasm padding exports, found ${count}`)
}
