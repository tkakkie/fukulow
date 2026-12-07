import type { Result } from './api'

export type ReactionFailure = Extract<Result<unknown>, { ok: false }>

export const REACTION_LIMIT_MESSAGE = '1つのメッセージに追加できるリアクションは20種類までです。'
export const REACTION_RATE_LIMITED_MESSAGE = 'リアクションの操作が混み合っています。しばらくしてから再試行します。'
export const REACTION_WRITES_DISABLED_MESSAGE = '現在、リアクションの追加・取り消しはできません。'
export const REACTION_RETRY_EXPIRED_MESSAGE = 'リアクションを更新できませんでした。もう一度お試しください。'

export function reactionWriteErrorMessage(result: ReactionFailure): string {
  if (result.kind === 'network') {
    if (result.error === 'reaction_writes_disabled') return REACTION_WRITES_DISABLED_MESSAGE
    if (result.retryAfterMs !== undefined) return REACTION_RATE_LIMITED_MESSAGE
    return 'リアクションを更新できませんでした。通信状況を確認して、もう一度お試しください。'
  }
  switch (result.status) {
    case 403:
      return '他のメンバーのリアクションは変更できません。'
    case 404:
      return 'このメッセージにはリアクションできません。'
    case 409:
      switch (result.error) {
        case 'channel_archived':
          return 'このチャンネルはアーカイブされているため、リアクションできません。'
        case 'message_deleted':
          return 'このメッセージは削除されているため、リアクションできません。'
        case 'dm_peer_deactivated':
          return 'このメンバーは無効化されているため、リアクションを追加できません。'
        case 'dm_peer_access_lapsed':
          return 'このダイレクトメッセージには現在リアクションを追加できません。'
        case 'history_generation_changed':
          return '最新の状態を読み込み直しています。もう一度お試しください。'
        case 'operation_conflict':
          return 'リアクションの更新が競合しました。もう一度お試しください。'
        default:
          return 'リアクションを更新できませんでした。もう一度お試しください。'
      }
    case 422:
      if (result.error === 'reaction_limit') return REACTION_LIMIT_MESSAGE
      if (result.error === 'emoji_unknown') return 'この絵文字は使用できません。'
      return 'リアクションを更新できませんでした。'
    case 429:
      return REACTION_RATE_LIMITED_MESSAGE
    default:
      return 'リアクションを更新できませんでした。もう一度お試しください。'
  }
}

export function reactorListError(result: ReactionFailure): { message: string; retryable: boolean } {
  if (result.kind === 'network') {
    return {
      message: 'リアクションしたメンバーを読み込めませんでした。通信状況を確認して、もう一度お試しください。',
      retryable: true,
    }
  }
  switch (result.status) {
    case 404:
      return { message: 'このメッセージは利用できません。', retryable: false }
    case 409:
      if (result.error === 'message_deleted') {
        return { message: 'このメッセージは削除されています。', retryable: false }
      }
      return { message: 'リアクションしたメンバーを読み込めませんでした。', retryable: false }
    case 422:
      return { message: 'この絵文字は利用できません。', retryable: false }
    default:
      return {
        message: 'リアクションしたメンバーを読み込めませんでした。通信状況を確認して、もう一度お試しください。',
        retryable: result.status >= 500 || result.status === 408 || result.status === 429,
      }
  }
}
