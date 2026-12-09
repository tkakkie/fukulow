import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SendObserver } from './send-observers'
import { createTimelineSendController, type TimelineSearchVisit } from './timeline-send'
import { viewportFixture } from './viewport-test-helpers'

const events = ['H', 'W', 'U', 'P', 'X', 'V'] as const
type Event = typeof events[number]

function permutations(input: readonly Event[]): Event[][] {
  if (!input.length) return [[]]
  return input.flatMap(event => permutations(input.filter(other => other !== event)).map(rest => [event, ...rest]))
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('only the first proof can place a send in every Search event order', async () => {
  const full = permutations(events)
  expect(full).toHaveLength(720)
  for (const steps of [...full, ...permutations(['H', 'W', 'U', 'P'])]) {
    for (const immediateFrame of [false, true]) {
      const viewport = viewportFixture()
      const { root, controller } = viewport
      let target = 'A'
      let search: TimelineSearchVisit | undefined
      let exits = 0, placements = 0
      const visit = Symbol()
      search = {
        visit,
        isCurrent: () => search?.visit === visit,
        exit() {
          if (!this.isCurrent()) return false
          exits++
          search = undefined
          return true
        },
      }
      const timeline = createTimelineSendController({
        viewport: controller,
        getTarget: () => target,
        getSearch: () => search,
        onPlacement: () => { placements++ },
        afterUpdate: async () => {},
        hasNewer: () => false,
        loadLatest: async () => {},
      })
      let observer: SendObserver | undefined
      timeline.submit(listener => {
        observer = listener
        return { status: 'queued', client_message_id: 'M', dispose: () => { observer = undefined } }
      })
      let wantedExit = false, firstProof = false, superseded = false, placed = false
      for (const step of steps) {
        switch (step) {
          case 'H':
          case 'W': {
            if (firstProof) break
            firstProof = true
            wantedExit = !superseded
            const deliver = observer
            observer = undefined
            deliver?.({ channel_id: 'A', client_message_id: 'M', confirmation: 'confirmed',
              admission: 'admitted', message_id: 'own' })
            break
          }
          case 'U':
            superseded = true
            viewport.wheel()
            root.scrollTop = 199
            viewport.emit('scroll')
            break
          case 'P':
            viewport.emit('scroll')
            break
          case 'X':
            superseded = true
            search = undefined
            timeline.setScope(target)
            break
          case 'V':
            superseded = true
            target = 'B'
            search = undefined
            timeline.setScope(target)
            root.scrollTop = 100
            break
        }
        await vi.advanceTimersByTimeAsync(immediateFrame ? 48 : 0)
        if (immediateFrame && wantedExit && !superseded) placed = true
        expect(exits, steps.join('')).toBe(Number(wantedExit))
        expect(placements, steps.join('')).toBe(Number(wantedExit))
        expect(root.scrollTo, steps.join('')).toHaveBeenCalledTimes(Number(placed))
      }
      await vi.advanceTimersByTimeAsync(48)
      expect(root.scrollTo, steps.join('')).toHaveBeenCalledTimes(Number(placed || (wantedExit && !superseded)))
      timeline.dispose()
      viewport.detach()
    }
  }
})
