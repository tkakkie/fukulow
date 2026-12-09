import type { Channel, DmDiscovery, Message, Role } from './api'

export type DeleteAnyRightsInput = {
  channel: Channel | DmDiscovery | undefined
  role?: Role
  archived?: boolean
  archiveStatePending?: boolean
  unavailable?: boolean
}

/**
 * True when the viewer is known to hold any-chain Move rights in this active ordinary Channel
 * (Owner/Admin or usable manager of that private Channel). In DMs only the sender deletes.
 * Unsynced server changes (stale role/manager/archive state) fall back to the server's 403/409.
 */
export function canDeleteAnyMessage(input: DeleteAnyRightsInput): boolean {
  const { channel, role, archived = false, archiveStatePending = false, unavailable = false } = input
  if (!channel || channel.kind !== 'channel' || archived || archiveStatePending || unavailable) return false
  if (role === 'guest') return false
  if (role === 'owner' || role === 'admin') return true
  return (
    channel.capabilities.can_manage_managers.allowed ||
    channel.capabilities.can_archive.allowed ||
    channel.capabilities.can_rename.allowed
  )
}

export type EditRightsInput = {
  writesEnabled: boolean
  message: Pick<Message, 'sender' | 'deleted'>
  selfId: string
  archived?: boolean
  archiveStatePending?: boolean
  unavailable?: boolean
  dmSendDisabled?: boolean
}

/** Own confirmed non-deleted Messages in an active available Channel; disabled with an inactive/lapsed DM peer. */
export function canEditMessage(input: EditRightsInput): boolean {
  const {
    writesEnabled,
    message,
    selfId,
    archived = false,
    archiveStatePending = false,
    unavailable = false,
    dmSendDisabled = false,
  } = input
  if (!writesEnabled || message.deleted || !selfId || message.sender !== selfId) return false
  return !archived && !archiveStatePending && !unavailable && !dmSendDisabled
}

export type DeleteRightsInput = {
  writesEnabled: boolean
  message: Pick<Message, 'sender' | 'deleted'>
  selfId: string
  canDeleteAny?: boolean
  archived?: boolean
  archiveStatePending?: boolean
  unavailable?: boolean
}

/** Own confirmed non-deleted Messages (including with an inactive DM peer), or any Message when `canDeleteAny`. */
export function canDeleteMessage(input: DeleteRightsInput): boolean {
  const {
    writesEnabled,
    message,
    selfId,
    canDeleteAny = false,
    archived = false,
    archiveStatePending = false,
    unavailable = false,
  } = input
  if (!writesEnabled || message.deleted || !selfId) return false
  if (archived || archiveStatePending || unavailable) return false
  return message.sender === selfId || canDeleteAny
}
