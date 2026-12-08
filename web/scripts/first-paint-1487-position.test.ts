import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { positionScript, type Position } from './first-paint-1487-position.ts'

const box = (top: number, bottom: number) => ({ top, bottom, left: 20, right: 200 })
const element = (top: number, bottom: number, blocked = false) => ({
  closest: () => blocked ? {} : null,
  checkVisibility: () => true,
  getBoundingClientRect: () => box(top, bottom),
})
const row = (id: string, top: number, bottom: number, marker: ReturnType<typeof element> | null, blocked = false) => ({
  ...element(top, bottom, blocked),
  getAttribute: () => id, querySelector: () => marker,
})

function frames() {
  let next: () => void
  let now = 0
  let rows: ReturnType<typeof row>[] = []
  const samples: Position[] = []
  const port = {
    getBoundingClientRect: () => box(100, 700),
    querySelectorAll: () => rows,
    clientLeft: 0, clientTop: 0, clientWidth: 180,
    scrollHeight: 1200, clientHeight: 600, scrollTop: 600,
  }
  const window = { top: undefined as unknown, __fp1487Position: async (sample: Position) => { samples.push({ ...sample }) } }
  window.top = window
  runInNewContext(positionScript({ expectedMessage: 'expected', latestMessage: 'latest' }, 20_000), {
    window, document: { querySelector: () => port }, innerWidth: 1280, innerHeight: 800,
    requestAnimationFrame: (fn: () => void) => { next = fn }, performance: { now: () => now },
  })
  return {
    samples, frame: (at: number, visibleRows: typeof rows) => { now = at; rows = visibleRows; next() },
  }
}

it('requires Message and expected marker visibility inside the scrollport', () => {
  const { frame, samples } = frames()
  frame(10, [row('expected', 50, 900, element(55, 90), true)])
  frame(20, [row('expected', 710, 760, element(711, 720))])
  expect(samples).toEqual([])
  frame(30, [row('latest', 600, 680, element(620, 630))])
  frame(40, [row('expected', 120, 160, element(90, 99))])
  frame(50, [row('expected', 120, 160, element(120, 130))])
  expect(samples).toEqual([
    { firstRowMs: 30, opening: 'bottom', correctPositionMs: null },
    { firstRowMs: 30, opening: 'bottom', correctPositionMs: 50 },
  ])
})

it('classifies a different opening and censors a marker that appears after the cap', () => {
  const { frame, samples } = frames()
  frame(18, [row('other', 600, 680, element(610, 620))])
  frame(20_001, [row('expected', 200, 240, element(210, 220))])
  expect(samples).toEqual([{ firstRowMs: 18, opening: 'other', correctPositionMs: null }])
})
