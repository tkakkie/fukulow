import { expect, it } from 'vitest'
import { composerLengthHint, LENGTH_HINT_FROM } from './composer-length-hint'
import { MESSAGE_BODY_MAX, messageBodyError, messageBodyLength } from './message-rules'

it('counts Unicode scalar values, so a surrogate pair is one', () => {
  expect(messageBodyLength('')).toBe(0)
  expect(messageBodyLength('あ😀a')).toBe(3)
  expect(messageBodyLength('\uD800')).toBe(1)
})

it('starts at 3,600 and counts down to the limit', () => {
  expect(LENGTH_HINT_FROM).toBe(3600)
  expect(composerLengthHint('a'.repeat(3599))).toBeNull()
  expect(composerLengthHint('a'.repeat(3600))).toEqual({ over: false, text: '残り400文字' })
  expect(composerLengthHint('😀'.repeat(3999))).toEqual({ over: false, text: '残り1文字' })
  expect(composerLengthHint('a'.repeat(MESSAGE_BODY_MAX))).toEqual({ over: false, text: '残り0文字' })
})

it('states the excess over the limit, agreeing with the submit rule', () => {
  const over = 'a'.repeat(MESSAGE_BODY_MAX + 1)
  expect(composerLengthHint(over)).toEqual({ over: true, text: '上限を1文字超えています。4000文字以内にしてください。' })
  expect(messageBodyError(over)).toMatch(/4000/)
  expect(messageBodyError('a'.repeat(MESSAGE_BODY_MAX))).toBeNull()
})
