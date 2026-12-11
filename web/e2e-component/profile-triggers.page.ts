// Test page for e2e-component/profile-triggers.spec.ts (#1554): mounts real MessageRow
// (SenderName + MessageBody) with real app.css tokens and no server, database or wasm imports.
import { mount } from 'svelte'
import '../src/app.css'
import MessageRow from '../src/ui/MessageRow.svelte'

const target = document.getElementById('app')!
const shortHost = document.createElement('div')
shortHost.id = 'short-row'
const longHost = document.createElement('div')
longHost.id = 'long-row'
const adjacentHost = document.createElement('div')
adjacentHost.id = 'adjacent-rows'
target.append(shortHost, longHost, adjacentHost)

// Records every profile opened, so the adjacent-row spec can check which trigger a tap reached.
const opened: string[] = []
;(window as unknown as { __openedProfiles: string[] }).__openedProfiles = opened
const record = (memberId: string) => {
  opened.push(memberId)
}

const mentionTargetId = '00000000-0000-4000-8000-000000000002'

mount(MessageRow, {
  target: shortHost,
  props: {
    bodyId: 'short-msg',
    senderId: '00000000-0000-4000-8000-000000000001',
    senderName: 'A',
    createdAt: '2026-04-01T12:00:00Z',
    body: `前 @{member:${mentionTargetId}} 後`,
    mentions: [{ member_id: mentionTargetId, name: 'B' }],
    onopenprofile: () => {},
  },
})

mount(MessageRow, {
  target: longHost,
  props: {
    bodyId: 'long-msg',
    senderId: '00000000-0000-4000-8000-000000000003',
    senderName: 'とても長い表示名のメンバー太郎さんテスト用（無効）',
    createdAt: '2026-04-01T12:00:00Z',
    body: '確認',
    onopenprofile: () => {},
  },
})

// Adjacent Mentions (#1554 review): two different Mentions on consecutive lines of one body, then a
// next row whose sender and first-line Mention sit directly under them.
const adjacent = {
  upper: '00000000-0000-4000-8000-000000000011',
  lower: '00000000-0000-4000-8000-000000000012',
  nextSender: '00000000-0000-4000-8000-000000000013',
  next: '00000000-0000-4000-8000-000000000014',
}
mount(MessageRow, {
  target: adjacentHost,
  props: {
    bodyId: 'adjacent-msg-1',
    senderId: '00000000-0000-4000-8000-000000000010',
    senderName: 'C',
    createdAt: '2026-04-01T12:00:00Z',
    body: `@{member:${adjacent.upper}}\n@{member:${adjacent.lower}}`,
    mentions: [
      { member_id: adjacent.upper, name: '上' },
      { member_id: adjacent.lower, name: '下' },
    ],
    onopenprofile: record,
  },
})
mount(MessageRow, {
  target: adjacentHost,
  props: {
    bodyId: 'adjacent-msg-2',
    senderId: adjacent.nextSender,
    senderName: 'D',
    createdAt: '2026-04-01T12:01:00Z',
    body: `@{member:${adjacent.next}}`,
    mentions: [{ member_id: adjacent.next, name: '次' }],
    onopenprofile: record,
  },
})
