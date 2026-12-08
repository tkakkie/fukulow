import type { Result } from './api'

export type MutationFailure = Extract<Result<unknown>, { ok: false }>

export const MESSAGE_DELETED_WHILE_EDITING = 'このメッセージは削除されました。入力中のテキストはコピーできます。'
export const MESSAGE_ALREADY_DELETED = 'このメッセージはすでに削除されています。'
export const MESSAGE_UPDATED_WHILE_EDITING = 'このメッセージは別の場所で更新されました。現在の内容を確認してから、もう一度保存してください。'
export const MESSAGE_UPDATED_WHILE_DELETING = 'このメッセージは更新されました。最新の内容を確認してから、もう一度削除してください。'
export const MESSAGE_HISTORY_RESET_WHILE_EDITING = '履歴が更新されたため、この編集は保存できません。入力中のテキストはコピーできます。'
export const MESSAGE_CONFLICT_FETCH_FAILED = '最新のメッセージ内容を取得できませんでした。しばらくしてから、もう一度お試しください。'
export const CHANNEL_ARCHIVED_EDIT_ERROR = 'このチャンネルはアーカイブされているため、編集できません。'
export const CHANNEL_ARCHIVED_DELETE_ERROR = 'このチャンネルはアーカイブされているため、削除できません。'

export function editErrorMessage(result: MutationFailure): string {
  if (result.kind === 'network') {
    if (result.error === 'message_writes_disabled') return '現在、メッセージの編集はできません。'
    if (result.retryAfterMs !== undefined) return '現在、メッセージを保存できません。しばらくしてから、もう一度お試しください。'
    return '編集を保存できませんでした。通信状況を確認して、もう一度お試しください。'
  }
  switch (result.status) {
    case 400:
      return 'メッセージの内容を確認して、もう一度お試しください。'
    case 403:
      return 'このメッセージを編集する権限がありません。'
    case 404:
      return 'このメッセージは利用できません。'
    case 409:
      switch (result.error) {
        case 'channel_archived':
          return 'このチャンネルはアーカイブされているため、編集できません。'
        case 'message_deleted':
          return MESSAGE_DELETED_WHILE_EDITING
        case 'version_conflict':
          return MESSAGE_UPDATED_WHILE_EDITING
        case 'operation_conflict':
          return '編集の操作が競合しました。もう一度お試しください。'
        case 'dm_peer_deactivated':
          return 'このメンバーは無効化されているため、編集できません。'
        case 'dm_peer_access_lapsed':
          return 'このダイレクトメッセージでは現在編集できません。'
        case 'history_generation_changed':
          return '最新の状態を読み込み直しています。もう一度お試しください。'
        default:
          return '編集を保存できませんでした。もう一度お試しください。'
      }
    case 413:
      return 'メッセージが長すぎます。文字数を減らして、もう一度お試しください。'
    case 429:
      return '操作が混み合っています。しばらくしてから、もう一度お試しください。'
    default:
      return '編集を保存できませんでした。もう一度お試しください。'
  }
}

export function deleteErrorMessage(result: MutationFailure): string {
  if (result.kind === 'network') {
    if (result.error === 'message_writes_disabled') return '現在、メッセージの削除はできません。'
    if (result.retryAfterMs !== undefined) return '現在、メッセージを削除できません。しばらくしてから、もう一度お試しください。'
    return 'メッセージを削除できませんでした。通信状況を確認して、もう一度お試しください。'
  }
  switch (result.status) {
    case 403:
      return 'このメッセージを削除する権限がありません。'
    case 404:
      return 'このメッセージは利用できません。'
    case 409:
      switch (result.error) {
        case 'channel_archived':
          return 'このチャンネルはアーカイブされているため、削除できません。'
        case 'message_deleted':
          return MESSAGE_ALREADY_DELETED
        case 'version_conflict':
          return MESSAGE_UPDATED_WHILE_DELETING
        case 'operation_conflict':
          return '削除の操作が競合しました。もう一度お試しください。'
        case 'history_generation_changed':
          return '最新の状態を読み込み直しています。もう一度お試しください。'
        default:
          return 'メッセージを削除できませんでした。もう一度お試しください。'
      }
    case 429:
      return '操作が混み合っています。しばらくしてから、もう一度お試しください。'
    default:
      return 'メッセージを削除できませんでした。もう一度お試しください。'
  }
}
