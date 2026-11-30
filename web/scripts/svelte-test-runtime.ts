// Vitest-only Svelte runtime: DOM operations are set up at mount, not when a component module loads.
// Svelte 5.59 (#18042) moved that setup into an import every compiled component runs, but tests import
// components before they install the mini DOM, so this restores the 5.58 mount-time setup.
// @ts-expect-error Svelte publishes types for `svelte`, not for its source entry files.
import { hydrate as svelteHydrate, mount as svelteMount } from '../node_modules/svelte/src/index-client.js'
// @ts-expect-error Untyped Svelte source file; the same module instance the runtime uses.
import { init_operations } from '../node_modules/svelte/src/internal/client/dom/operations.js'
import type * as Svelte from 'svelte'

// @ts-expect-error Svelte publishes types for `svelte`, not for its source entry files.
export * from '../node_modules/svelte/src/index-client.js'

export const mount: typeof Svelte.mount = (component, options) => {
  init_operations()
  return svelteMount(component, options)
}

export const hydrate: typeof Svelte.hydrate = (component, options) => {
  init_operations()
  return svelteHydrate(component, options)
}
