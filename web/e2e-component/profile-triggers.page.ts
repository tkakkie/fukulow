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
target.append(shortHost, longHost)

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
