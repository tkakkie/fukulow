<script lang="ts">
  import TimelineFrame from '../src/TimelineFrame.svelte'
  import VirtualRows from '../src/ui/VirtualRows.svelte'
  import type { ViewportSend } from '../src/viewport-controller'
  import { viewportAdapter } from '../src/viewport.svelte'

  const viewport = viewportAdapter()
  const visit = Symbol('search visit')
  viewport.controller.setVisit(visit, 'channel')
  let submitted: ViewportSend | undefined
  let scrollEl = $state<HTMLElement | null>(null)
  let eligible = $state<boolean | null>(null)
  let { direction }: { direction: 'ltr' | 'rtl' } = $props()
  const rows = Array.from({ length: 9 }, (_, i) => String(i + 1))

  function submit() {
    submitted?.dispose()
    submitted = viewport.controller.beginSend()
    eligible = null
  }

  function confirm() {
    if (!submitted) return
    const placement = submitted.claimAdmission()
    eligible = placement !== null
    if (placement) viewport.controller.placeBottom(placement)
  }
</script>

<div class="fixture" dir={direction}>
  <TimelineFrame
    classes={{ root: 'timeline-section', scroll: 'timeline-scroll' }}
    viewport={viewport.controller}
    pinned={viewport.pinned}
    bind:scrollEl
    onconfirmreplace={() => {}}
    oncancelreplace={() => {}}
  >
    {#snippet children()}
      <VirtualRows items={rows} rowId={id => id} container={scrollEl}
        viewport={viewport.controller} label="Rows"
        pendingItems={[]} pendingId={String} pendingStatus={String}
      >
        {#snippet children(id)}<div class="row">{id}</div>{/snippet}
        {#snippet pendingRow()}{/snippet}
      </VirtualRows>
    {/snippet}
    {#snippet composer()}
      <button onclick={submit}>Submit</button>
      <button onclick={confirm}>Confirm</button>
      <output>{eligible === null ? 'Awaiting' : eligible ? 'Placement' : 'User position'}</output>
    {/snippet}
  </TimelineFrame>
</div>

<style>
  .fixture { height: 270px; width: 400px; }
  .row { height: 112px; }
  .fixture :global(.timeline-scroll) { border: 2px solid; }
</style>
