// Test page for e2e-component/command-palette.spec.ts (#215): mounts the real CommandPalette and
// ShortcutListDialog with real keymap.ts, column-navigation.ts, focus-management.ts, dialog-focus.ts and app.css.
import { mount } from 'svelte'
import '../src/app.css'
import CommandPaletteHarness from './CommandPaletteHarness.svelte'

mount(CommandPaletteHarness, {
  target: document.getElementById('app')!,
})
