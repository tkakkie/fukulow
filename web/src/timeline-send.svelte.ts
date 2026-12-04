import { untrack } from 'svelte'
import type { Message } from './api'
import type { ChannelSync } from './sync.svelte'
import { createTimelineSendController } from './timeline-send'

type Options = Parameters<typeof createTimelineSendController>[0] & {
  getChannel(): ChannelSync
  getVisit(): symbol | undefined
  getRows(): readonly { id: string; message: Message }[]
  getPending(): readonly { clientMessageId: string }[]
  bindPin(pinned: () => boolean): (() => void) | undefined
}

export function timelineSendAdapter(options: Options) {
  const controller = createTimelineSendController(options)
  const arrivals = new WeakSet<Message>()

  $effect.pre(() => {
    const target = options.getTarget()
    const visit = options.getVisit()
    untrack(() => controller.setScope(target, visit))
  })
  $effect(() => {
    const stop = options.getChannel().observeViewport(controller.dispose, records => {
      for (const record of records) arrivals.add(record)
    })
    return () => { stop(); untrack(controller.dispose) }
  })
  $effect(() => options.bindPin(() => options.viewport.pinned))

  const rowCauses = $derived.by(() => controller.rowCauses(
    options.getRows().map(({ id, message }) => ({ id, messageId: message.id, live: arrivals.has(message) })),
    options.getPending().map(item => item.clientMessageId),
  ))
  // Read causes in the effect before pruning, so a settled row remains attributed.
  $effect(() => {
    const ids = new Set(rowCauses.keys())
    const messages = new Set(options.getRows().map(row => row.message.id))
    untrack(() => controller.prune(ids, messages))
  })
  return {
    submit: controller.submit,
    latest: controller.latest,
    get rowCauses() { return rowCauses },
  }
}
