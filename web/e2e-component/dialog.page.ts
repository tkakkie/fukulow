// Test page for e2e-component/dialog.spec.ts (#1472): mounts the real Dialog.svelte with real
// dialog-focus.ts, focus-management.ts, composer-keys.ts and app.css.
import { mount } from 'svelte'
import '../src/app.css'
import DialogHarness from './DialogHarness.svelte'

mount(DialogHarness, {
  target: document.getElementById('app')!,
})
