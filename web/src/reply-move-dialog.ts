import { topicNameError } from './message-rules'
import type { MoveDestination, MoveResult } from './move-chain'
import type { Topics } from './topics'

export type MoveTopicItem = ReturnType<Topics['get']>['topics'][number]
export type MoveTopicsState = ReturnType<Topics['get']>
export type MoveRetryState = { destination: MoveDestination; retry: () => Promise<MoveResult> }

export type MoveTopicsLoader = {
  loadList: () => Promise<unknown>
  ensureSummary: (topicId: string) => Promise<unknown>
}

export function formatMoveFailure(result: Exclude<MoveResult, { kind: 'moved' }>): string {
  switch (result.kind) {
    case 'unknown':
      return '移動を確認できませんでした。通信状況を確認して、もう一度お試しください。'
    case 'conflict':
      return result.refreshed
        ? '返信のつながりが更新されました。最新の状態を読み込みましたので、もう一度お試しください。'
        : '返信のつながりが更新されましたが、最新の状態を読み込めませんでした。通信状況を確認して、再読み込みしてください。'
    case 'too_large':
      return 'メッセージが1,000件を超える返信のつながりは移動できません。'
    case 'archived':
      return result.message
    case 'denied':
      return 'この返信のつながりをトピックに移動する権限がありません。'
    case 'not_found':
      return '移動対象の返信のつながりまたは移動先のトピックが見つかりません。'
    case 'snapshot_expired':
      return '表示していた情報が古くなりました。もう一度お試しください。'
    case 'history_generation_changed':
      return '履歴が更新されました。読み込み直してから、もう一度お試しください。'
    case 'baseline_unavailable':
      return '返信のつながりを読み込んでから、もう一度お試しください。'
    case 'superseded':
      return '移動対象が変更されたため、移動を中断しました。もう一度お試しください。'
    case 'failed':
      return 'トピックに移動できませんでした。入力内容を確認して、もう一度お試しください。'
  }
}

export type ReplyMoveControllerOptions = {
  getOpen: () => boolean
  setOpen: (open: boolean) => void
  getBusy: () => boolean
  setBusy: (busy: boolean) => void
  setMode: (mode: 'existing' | 'new') => void
  setTopic: (topic: MoveTopicItem | null) => void
  setTopicName: (name: string) => void
  setError: (error: string | null) => void
  setRetry: (retry: MoveRetryState | null) => void
  getRefreshFailed: () => boolean
  setRefreshFailed: (failed: boolean) => void
  getDestination: () => MoveDestination
  getDisplayedRetry: () => MoveRetryState | null
  getSubmitDisabled: () => boolean
  getTargetUnavailable: () => boolean
  getChainLoading: () => boolean
  getHasChainVersion: () => boolean
  getEffectiveTopicId: () => string | null
  getSelectableTopics: () => readonly MoveTopicItem[]
  getTopics: () => MoveTopicsLoader | null
  getTopicsState: () => MoveTopicsState | null
  executeMove: (destination: MoveDestination) => Promise<MoveResult>
  reloadChain: () => Promise<boolean>
  onMoved: (message: string) => void
  focusStableControl: () => boolean
  afterUpdate: () => Promise<void>
}

/**
 * Layer-3 controller for the Reply chain Move dialog: owns request staleness guards,
 * Move/retry/reload orchestration, Topic list loading and pagination focus preservation.
 */
export function createReplyMoveController(options: ReplyMoveControllerOptions) {
  let generation = 0
  let dialogOpening = 0

  function reset(): void {
    generation++
    dialogOpening++
    options.setOpen(false)
    options.setBusy(false)
    options.setError(null)
    options.setRetry(null)
    options.setRefreshFailed(false)
  }

  function open(): boolean {
    if (!options.getTopics() || options.getTargetUnavailable()) return false
    dialogOpening++
    options.setError(null)
    options.setRetry(null)
    options.setRefreshFailed(false)
    const selectable = options.getSelectableTopics()
    const effectiveTopicId = options.getEffectiveTopicId()
    const initialTopic = selectable.find((t) => t.topicId !== effectiveTopicId) ?? selectable[0] ?? null
    options.setTopic(initialTopic)
    options.setMode(initialTopic ? 'existing' : 'new')
    options.setTopicName('')
    options.setOpen(true)
    return true
  }

  function close(): void {
    if (options.getBusy()) return
    dialogOpening++
    options.setOpen(false)
    options.setError(null)
    options.setRetry(null)
    options.setRefreshFailed(false)
  }

  function ensureTopicsLoaded(): void {
    if (!options.getOpen()) return
    const topics = options.getTopics()
    if (!topics) return
    const tState = options.getTopicsState()
    if (!tState || options.getTargetUnavailable() || tState.unavailable) return
    if (tState.list.asOfSeq === undefined && !tState.list.loading && !tState.list.error) {
      void topics.loadList().catch(console.error)
    }
    for (const topic of tState.topics) {
      if (topic.baseline === null && topic.summaryError === null) {
        void topics.ensureSummary(topic.topicId).catch(console.error)
      }
    }
  }

  async function runAttempt(destination: MoveDestination, action: () => Promise<MoveResult>): Promise<void> {
    if (options.getBusy()) return
    const gen = ++generation
    options.setBusy(true)
    options.setError(null)
    options.setRefreshFailed(false)
    try {
      const result = await action()
      if (gen !== generation) return
      if (result.kind === 'moved') {
        dialogOpening++
        options.setRetry(null)
        options.setRefreshFailed(false)
        options.setOpen(false)
        options.onMoved('トピックに移動しました。')
        return
      }
      options.setRetry(result.kind === 'unknown' ? { destination, retry: result.retry } : null)
      options.setRefreshFailed(result.kind === 'conflict' && !result.refreshed)
      options.setError(formatMoveFailure(result))
    } catch (err) {
      console.error(err)
      if (gen !== generation) return
      options.setError('移動を確認できませんでした。通信状況を確認して、もう一度お試しください。')
    } finally {
      if (gen === generation) options.setBusy(false)
    }
  }

  async function retry(): Promise<void> {
    const currentRetry = options.getDisplayedRetry()
    if (!currentRetry || options.getBusy()) return
    await runAttempt(currentRetry.destination, currentRetry.retry)
  }

  async function submit(): Promise<void> {
    if (options.getSubmitDisabled()) return
    if (options.getDisplayedRetry()) {
      await retry()
      return
    }
    const destination = options.getDestination()
    if (destination.topicName !== undefined) {
      const nameError = topicNameError(destination.topicName)
      if (nameError !== null) {
        options.setError(nameError)
        return
      }
    }
    await runAttempt(destination, () => options.executeMove(destination))
  }

  async function reloadChain(): Promise<void> {
    if (options.getBusy() || options.getChainLoading() || options.getTargetUnavailable()) return
    const gen = generation
    const reloaded = await options.reloadChain()
    if (!reloaded || gen !== generation || !options.getRefreshFailed() || !options.getHasChainVersion()) return
    options.setError(null)
    options.setRefreshFailed(false)
  }

  async function loadMoreTopics(): Promise<void> {
    const topics = options.getTopics()
    const tState = options.getTopicsState()
    if (!topics || options.getBusy() || tState?.list.loading) return
    const gen = generation
    const opening = dialogOpening
    options.focusStableControl()
    await topics.loadList().catch(console.error)
    await options.afterUpdate()
    if (gen !== generation || opening !== dialogOpening || !options.getOpen()) return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active instanceof HTMLElement &&
        (!active.isConnected || ('disabled' in active && Boolean((active as HTMLButtonElement).disabled))))
    if (!focusLost) return
    options.focusStableControl()
  }

  return {
    reset,
    open,
    close,
    ensureTopicsLoaded,
    submit,
    retry,
    reloadChain,
    loadMoreTopics,
  }
}
