import { mount } from 'svelte'
import '../src/app.css'
import ViewportHarness from './ViewportHarness.svelte'

const direction = new URL(location.href).searchParams.get('direction') === 'rtl' ? 'rtl' : 'ltr'
mount(ViewportHarness, { target: document.body, props: { direction } })
