import { describe, expect, it, vi } from 'vitest'
import type { DisplayIdentity, Identity, Member } from './api'
import { insertMentionTokenAtCaret, resolveMemberProfile } from './member-profile'
import { applyMentionToComposer } from './member-profile-composer'

function makeIdentity(id: string, name: string, role: Identity['member']['role']): Identity {
  return {
    member: { id, name, role },
    organization: {
      organization_id: 'org-1',
      name: 'Org 1',
      capabilities: {
        can_create_channels: { allowed: role !== 'guest' },
        can_invite: { allowed: role === 'owner' || role === 'admin' },
        can_manage_roles: { allowed: role === 'owner' },
        can_deactivate_members: { allowed: role === 'owner' || role === 'admin' },
      },
    },
  }
}

describe('resolveMemberProfile (#1554)', () => {
  const aliceId = '00000000-0000-4000-8000-000000000001'
  const bobId = '00000000-0000-4000-8000-000000000002'
  const guestId = '00000000-0000-4000-8000-000000000003'
  const deactivatedId = '00000000-0000-4000-8000-000000000004'

  const directory: Member[] = [
    { id: aliceId, name: 'アリス', role: 'owner' },
    { id: bobId, name: 'ボブ', role: 'admin' },
    { id: guestId, name: 'ゲスト太郎', role: 'guest' },
  ]

  it('shows display name, Role label, DM button, and Mention button for an active Member caller viewing another active Member', () => {
    const caller = makeIdentity(aliceId, 'アリス', 'owner')
    const result = resolveMemberProfile({
      memberId: bobId,
      directoryMembers: directory,
      caller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(result).toEqual({
      memberId: bobId,
      displayName: 'ボブ',
      deactivated: false,
      roleLabel: '管理者',
      isSelf: false,
      canOpenDm: true,
      canMention: true,
    })
  })

  it('hides DM button for self while showing Role label only when present in the directory', () => {
    const caller = makeIdentity(aliceId, 'アリス', 'owner')
    const inDir = resolveMemberProfile({
      memberId: aliceId,
      directoryMembers: directory,
      caller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(inDir.isSelf).toBe(true)
    expect(inDir.roleLabel).toBe('オーナー')
    expect(inDir.canOpenDm).toBe(false)
    expect(inDir.canMention).toBe(true)

    const notInDir = resolveMemberProfile({
      memberId: aliceId,
      directoryMembers: [],
      caller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(notInDir.displayName).toBe('アリス')
    expect(notInDir.roleLabel).toBeNull()
    expect(notInDir.canOpenDm).toBe(false)
  })

  it('Guest without a shared grant sees name only (no Role and no DM button)', () => {
    const guestCaller = makeIdentity(guestId, 'ゲスト太郎', 'guest')
    const authorIdentities = new Map<string, DisplayIdentity>([
      [bobId, { id: bobId, name: 'ボブ', deactivated: false }],
    ])
    const result = resolveMemberProfile({
      memberId: bobId,
      directoryMembers: [{ id: guestId, name: 'ゲスト太郎', role: 'guest' }],
      authorIdentities,
      caller: guestCaller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(result).toEqual({
      memberId: bobId,
      displayName: 'ボブ',
      deactivated: false,
      roleLabel: null,
      isSelf: false,
      canOpenDm: false,
      canMention: true,
    })
  })

  it('Guest with a shared grant sees Role label from its directory but still no DM button', () => {
    const guestCaller = makeIdentity(guestId, 'ゲスト太郎', 'guest')
    const result = resolveMemberProfile({
      memberId: aliceId,
      directoryMembers: [
        { id: guestId, name: 'ゲスト太郎', role: 'guest' },
        { id: aliceId, name: 'アリス', role: 'owner' },
      ],
      caller: guestCaller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(result.displayName).toBe('アリス')
    expect(result.roleLabel).toBe('オーナー')
    expect(result.canOpenDm).toBe(false)
  })

  it('deactivated Member shows （無効） and hides DM button', () => {
    const caller = makeIdentity(aliceId, 'アリス', 'owner')
    const authorIdentities = new Map<string, DisplayIdentity>([
      [deactivatedId, { id: deactivatedId, name: '退職者', deactivated: true }],
    ])
    const result = resolveMemberProfile({
      memberId: deactivatedId,
      directoryMembers: directory,
      authorIdentities,
      caller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(result).toEqual({
      memberId: deactivatedId,
      displayName: '退職者（無効）',
      deactivated: true,
      roleLabel: null,
      isSelf: false,
      canOpenDm: false,
      canMention: true,
    })
  })

  it('hides DM button for a historical Mention target absent from both directory and author-identity caches', () => {
    const caller = makeIdentity(aliceId, 'アリス', 'owner')
    const unknownMentionId = '00000000-0000-4000-8000-000000000099'
    const result = resolveMemberProfile({
      memberId: unknownMentionId,
      directoryMembers: directory,
      authorIdentities: new Map<string, DisplayIdentity>(),
      fallbackName: '過去のメンバー',
      caller,
      dmAvailable: true,
      composerDisabled: false,
    })
    expect(result).toEqual({
      memberId: unknownMentionId,
      displayName: '過去のメンバー',
      deactivated: false,
      roleLabel: null,
      isSelf: false,
      canOpenDm: false,
      canMention: true,
    })
  })

  it('hides Mention button when Composer is disabled and hides DM button when DM is unavailable', () => {
    const caller = makeIdentity(aliceId, 'アリス', 'member')
    const result = resolveMemberProfile({
      memberId: bobId,
      directoryMembers: directory,
      caller,
      dmAvailable: false,
      composerDisabled: true,
    })
    expect(result.canOpenDm).toBe(false)
    expect(result.canMention).toBe(false)
  })
})

describe('insertMentionTokenAtCaret and applyMentionToComposer (#1554)', () => {
  const memberId = '00000000-0000-4000-8000-000000000077'

  it('inserts @{member:<id>} at caret without replacing existing draft text', () => {
    expect(insertMentionTokenAtCaret('こんにちは世界', memberId, 5)).toEqual({
      body: `こんにちは@{member:${memberId}} 世界`,
      caret: 5 + `@{member:${memberId}} `.length,
    })
    expect(insertMentionTokenAtCaret('末尾に追加', memberId, null)).toEqual({
      body: `末尾に追加@{member:${memberId}} `,
      caret: 5 + `@{member:${memberId}} `.length,
    })
  })

  it('fences draft update and post-update focus restoration', async () => {
    let draft = '先頭 '
    let current = true
    const focus = vi.fn()
    const setSelectionRange = vi.fn()
    const composer = { disabled: false, selectionStart: 3, focus, setSelectionRange }

    let resolveTick!: () => void
    const afterUpdate = () => new Promise<void>((r) => { resolveTick = r })

    const applied = applyMentionToComposer({
      memberId,
      getDraft: () => draft,
      setDraft: (next) => { draft = next },
      getComposer: () => composer,
      isCurrent: () => current,
      afterUpdate,
    })
    expect(applied).toBe(true)
    expect(draft).toBe(`先頭 @{member:${memberId}} `)

    // Fence trips before tick resolves: focus/caret must not be touched
    current = false
    resolveTick()
    await Promise.resolve()
    expect(focus).not.toHaveBeenCalled()
    expect(setSelectionRange).not.toHaveBeenCalled()

    // Already stale or disabled before call: no draft mutation
    const staleResult = applyMentionToComposer({
      memberId,
      getDraft: () => draft,
      setDraft: (next) => { draft = next },
      getComposer: () => composer,
      isCurrent: () => false,
      afterUpdate: async () => {},
    })
    expect(staleResult).toBe(false)
  })
})
