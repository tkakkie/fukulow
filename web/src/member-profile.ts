import type { DisplayIdentity, Identity, Member } from './api'
import { senderName } from './authors'
import { roleNames } from './members'

export type MemberProfileResolution = {
  readonly memberId: string
  readonly displayName: string
  readonly deactivated: boolean
  readonly roleLabel: string | null
  readonly isSelf: boolean
  readonly canOpenDm: boolean
  readonly canMention: boolean
}

export type ResolveMemberProfileInput = {
  readonly memberId: string
  readonly directoryMembers: readonly Member[]
  readonly authorIdentities?: ReadonlyMap<string, DisplayIdentity>
  readonly fallbackName?: string
  readonly caller?: Identity | null
  readonly dmAvailable: boolean
  readonly composerDisabled: boolean
}

const DEACTIVATED_SUFFIX = '（無効）'

/**
 * Resolves Member profile display data and action visibility solely from already-loaded
 * directory and author-lookup data (no extra fetch by id).
 * Server-side permission controls remain authoritative on DM open (D4/B2.1) and Mention send (M2).
 */
export function resolveMemberProfile(input: ResolveMemberProfileInput): MemberProfileResolution {
  const { memberId, directoryMembers, authorIdentities, fallbackName, caller, dmAvailable, composerDisabled } = input
  const listed = directoryMembers.find((member) => member.id === memberId)
  const identity = authorIdentities?.get(memberId)
  const isSelf = Boolean(caller && caller.member.id === memberId)

  let displayName: string
  let deactivated: boolean
  if (listed) {
    displayName = listed.name
    deactivated = false
  } else if (identity) {
    displayName = senderName(identity)
    deactivated = Boolean(identity.deactivated)
  } else if (isSelf && caller) {
    displayName = caller.member.name
    deactivated = false
  } else if (fallbackName && fallbackName.trim().length > 0) {
    displayName = fallbackName
    deactivated = fallbackName.endsWith(DEACTIVATED_SUFFIX)
  } else {
    displayName = senderName(undefined)
    deactivated = false
  }

  // Role label is shown only when the already-loaded directory contains this Member.
  const roleLabel = listed ? roleNames[listed.role] : null

  // DM button: only for active Owner/Admin/Member callers, never for self, never for deactivated peer, never for Guests.
  const callerCanOpenDm = Boolean(caller && caller.member.role !== 'guest')
  const canOpenDm = Boolean(dmAvailable && callerCanOpenDm && !isSelf && !deactivated)

  // Mention button: hidden only where the current view's Composer is disabled.
  const canMention = !composerDisabled

  return {
    memberId,
    displayName,
    deactivated,
    roleLabel,
    isSelf,
    canOpenDm,
    canMention,
  }
}

/**
 * Inserts a `@{member:<id>} ` token at `caret` without replacing existing draft text.
 */
export function insertMentionTokenAtCaret(
  draft: string,
  memberId: string,
  caret?: number | null,
): { readonly body: string; readonly caret: number } {
  const pos =
    caret === null || caret === undefined || !Number.isFinite(caret)
      ? draft.length
      : Math.max(0, Math.min(draft.length, Math.trunc(caret)))
  const token = `@{member:${memberId}} `
  return {
    body: draft.slice(0, pos) + token + draft.slice(pos),
    caret: pos + token.length,
  }
}
