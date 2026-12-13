<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import { resolvePendingFocusTargets } from './channel-list-focus-plan'
  import { channelListSectionsAdapter, findAuthorizedChannel } from './channel-list-sections.svelte'
  import type { Channel } from './channels.svelte'
  import {
    COLUMN_RECENT_TOPICS_MAX,
    orderVisibleSectionGroups,
    sectionGroupKey,
  } from './column-navigation'
  import type { FocusableTarget } from './focus-management'
  import SectionDialogs, { type SectionDialogMode } from './SectionDialogs.svelte'
  import { OTHER_CHANNELS_LABEL } from './section-ui'
  import type { SectionGroup, SectionsAdapter } from './sections.svelte'
  import type { TopicLine } from './topic-selectors'
  import Button from './ui/Button.svelte'
  import ListRow from './ui/ListRow.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  /** Maximum number of recent Topics shown under the open Channel (`docs/ui.md` §3). */
  const RECENT_TOPICS_MAX = COLUMN_RECENT_TOPICS_MAX

  let {
    channels,
    selectedId,
    activeTopicId = null,
    topics = [],
    allTopicsKnown = false,
    channelUnreadCount,
    channelMentionUnreadCount,
    topicUnreadCounts = {},
    sections,
    collapsedSections = $bindable<Record<string, boolean>>({}),
    disabled = false,
    channelListHeading = null,
    onselect,
    onselecttopic,
    onopenalltopics,
  }: {
    channels: Channel[]
    selectedId: string | null
    activeTopicId?: string | null
    topics?: readonly TopicLine[]
    allTopicsKnown?: boolean
    channelUnreadCount?: (channelId: string) => number | null
    topicUnreadCounts?: Readonly<Record<string, { readonly unreadCount: number | null; readonly mentionUnreadCount?: number | null }>>
    channelMentionUnreadCount?: (channelId: string) => number | null
    sections?: SectionsAdapter
    collapsedSections?: Record<string, boolean>
    disabled?: boolean
    channelListHeading?: FocusableTarget | null
    onselect: (id: string) => void
    onselecttopic?: (topicId: string) => void
    onopenalltopics?: (opener: HTMLElement | null) => void
  } = $props()

  const uid = $props.id()
  const recentTopics = $derived([...topics].reverse().slice(0, RECENT_TOPICS_MAX))
  const allTopicsLabel = $derived(
    allTopicsKnown ? `すべてのトピック(${topics.length})›` : 'すべてのトピック›',
  )
  let allTopicsBtn = $state<HTMLButtonElement | null>(null)
  let containerEl = $state<HTMLElement | null>(null)

  const sectionsState = $derived(sections?.state)
  const groups = $derived(sectionsState?.groups ?? [])
  const customGroups = $derived(
    groups.filter((g): g is Extract<SectionGroup, { id: string }> => g.id !== null),
  )
  const visibleGroups = $derived<readonly SectionGroup[]>(orderVisibleSectionGroups(groups))
  const writing = $derived(Boolean(sectionsState?.writing))
  const reconnecting = $derived(Boolean(sectionsState?.reconnecting))
  const controlsDisabled = $derived(disabled || writing || reconnecting)

  // Collapse state is local memory only: no synchronization or web storage (docs/spec/sections.md).
  const dialogFocusFallback = $derived.by<FocusableTarget | null>(() => {
    if (channelListHeading) return channelListHeading
    return (
      containerEl?.querySelector<HTMLElement>('[data-section-heading]') ??
      containerEl?.querySelector<HTMLElement>('.section-channel-list__toolbar button') ??
      null
    )
  })

  const editing = channelListSectionsAdapter({
    getSections: () => sections,
    getCustomGroups: () => customGroups,
    getWriting: () => writing,
    getControlsDisabled: () => controlsDisabled,
    getLayoutRevision: () => sections?.state.layoutRevision ?? 0,
    getDialogFocusFallback: () => dialogFocusFallback,
    resolvePendingFocus: (intent, layout) =>
      resolvePendingFocusTargets(intent, layout, () => containerEl, () => channelListHeading),
    expandSection: (key) => {
      if (collapsedSections[key]) collapsedSections[key] = false
    },
    waitTick: tick,
  })
  const dialogMode = $derived(editing.state.dialogMode)
  const dialogError = $derived(editing.state.dialogError)
  const inlineError = $derived(editing.state.inlineError)
  const pendingFocusTrigger = $derived(editing.state.pendingFocusTrigger)

  const resolvedDialogMode = $derived.by<SectionDialogMode>(() => {
    if (!dialogMode) return null
    if (dialogMode.kind === 'move') {
      const entry = findAuthorizedChannel(groups, dialogMode.channelId)
      if (!entry) return null
      return {
        kind: 'move',
        channelId: entry.channel.id,
        channelName: entry.channel.name,
        currentSectionId: entry.sectionId,
      }
    }
    return dialogMode
  })

  $effect(() => {
    if (dialogMode?.kind === 'move' && !findAuthorizedChannel(groups, dialogMode.channelId)) {
      editing.clearDialog()
    }
  })

  function groupKeyOf(id: string | null): string {
    return sectionGroupKey(id)
  }

  onDestroy(() => {
    editing.destroy()
  })

  function toggleCollapse(key: string) {
    collapsedSections[key] = !collapsedSections[key]
  }

  $effect(() => {
    void pendingFocusTrigger
    editing.syncPendingFocus({
      layoutRevision: sectionsState?.layoutRevision ?? 0,
      writing,
      dialogOpen: resolvedDialogMode !== null,
      customGroupIds: customGroups.map((g) => g.id),
      otherIsVisible: visibleGroups.some((g) => g.id === null),
    })
  })
</script>

{#snippet channelRow(c: Channel)}
  {@const isExpanded = c.id === selectedId && recentTopics.length > 0}
  {@const muted = sectionsState?.mutedChannelIds.has(c.id) ?? false}
  {@const channelUnread = channelUnreadCount?.(c.id) ?? null}
  <ListRow
    kind="channel"
    prefix={c.visibility === 'private' ? '🔒' : '#'}
    name={c.name}
    {muted}
    selected={c.id === selectedId && !activeTopicId}
    unreadCount={channelUnread !== null && channelUnread > 0 ? channelUnread : 0}
    mentionUnreadCount={channelMentionUnreadCount?.(c.id) ?? 0}
    expanded={isExpanded ? true : undefined}
    onclick={() => onselect(c.id)}
  >
    {#snippet children()}
      {#each recentTopics as t (t.topicId)}
        {@const topicUnread = topicUnreadCounts[t.topicId]?.unreadCount ?? null}
        <ListRow
          kind="topic"
          name={t.baseline?.summary.name ?? 'トピック'}
          selected={activeTopicId === t.topicId}
          unreadCount={topicUnread !== null && topicUnread > 0 ? topicUnread : 0}
          mentionUnreadCount={topicUnreadCounts[t.topicId]?.mentionUnreadCount ?? 0}
          onclick={() => onselecttopic?.(t.topicId)}
        />
      {/each}
      {#if onopenalltopics}
        <div class="channel-list__all-topics">
          <Button
            bind:buttonRef={allTopicsBtn}
            variant="quiet"
            onclick={() => onopenalltopics(allTopicsBtn)}
          >
            {allTopicsLabel}
          </Button>
        </div>
      {/if}
    {/snippet}
  </ListRow>
{/snippet}

{#if sections && sectionsState}
  <div class="section-channel-list" bind:this={containerEl} aria-busy={writing ? 'true' : undefined}>
    {#if !disabled}
      <div class="section-channel-list__toolbar">
        <Button variant="secondary" disabled={controlsDisabled} onclick={() => editing.openDialog({ kind: 'create' })}>
          セクションを作成
        </Button>
      </div>
    {/if}

    {#if !disabled && reconnecting}
      <StatusBanner tone="info" message="再接続中" />
    {:else if !disabled && sectionsState.error}
      <StatusBanner
        tone="danger"
        role="alert"
        message="セクションを読み込めませんでした。"
        detail="通信状況を確認して、もう一度お試しください。"
        actionLabel="再試行"
        onaction={() => sections.retry()}
      />
    {/if}

    {#if inlineError}
      <StatusBanner
        tone="danger"
        role="alert"
        message={inlineError}
        actionLabel="閉じる"
        onaction={editing.clearInlineError}
      />
    {/if}

    {#if !disabled && !reconnecting && !sectionsState.error && sectionsState.generation === undefined && channels.length > 0}
      <Skeleton rows={3} label="セクションを読み込み中" />
    {:else}
      {#each visibleGroups as group, groupIndex (groupKeyOf(group.id))}
        {@const key = groupKeyOf(group.id)}
        {@const isCollapsed = Boolean(collapsedSections[key])}
        {@const groupLabel = group.id === null ? OTHER_CHANNELS_LABEL : group.name}
        {@const bodyId = `${uid}-section-${key}`}
        <section class="section-group" aria-label={groupLabel} data-section-id={key}>
          <div class="section-group__header">
            <button
              type="button"
              class="section-group__heading"
              aria-expanded={!isCollapsed}
              aria-controls={bodyId}
              data-section-heading={key}
              onclick={() => toggleCollapse(key)}
            >
              <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
              <span class="section-group__title">{groupLabel}</span>
            </button>
            {#if group.id !== null}
              <div class="section-group__actions">
                <Button
                  variant="icon"
                  ariaLabel="上へ移動"
                  testid={`section-move-up-${group.id}`}
                  disabled={controlsDisabled || groupIndex === 0}
                  onclick={() => editing.reorderSection(group.id, groupIndex, 'up')}
                >
                  ↑
                </Button>
                <Button
                  variant="icon"
                  ariaLabel="下へ移動"
                  testid={`section-move-down-${group.id}`}
                  disabled={controlsDisabled || groupIndex === customGroups.length - 1}
                  onclick={() => editing.reorderSection(group.id, groupIndex, 'down')}
                >
                  ↓
                </Button>
                <Button
                  variant="icon"
                  ariaLabel="名前を変更"
                  disabled={controlsDisabled}
                  onclick={() => editing.openDialog({ kind: 'rename', sectionId: group.id, currentName: group.name })}
                >
                  ✎
                </Button>
                <Button
                  variant="icon"
                  ariaLabel="セクションを削除"
                  disabled={controlsDisabled}
                  onclick={() => editing.openDialog({ kind: 'delete', sectionId: group.id, sectionName: group.name })}
                >
                  ×
                </Button>
              </div>
            {/if}
          </div>

          {#if !isCollapsed}
            <div id={bodyId} class="section-group__body">
              {#if group.channels.length > 0}
                <ul class="channel-list">
                  {#each group.channels as c, channelIndex (c.id)}
                    <li class="channel-list__item" data-channel-id={c.id}>
                      <div class="channel-list__row">
                        <div class="channel-list__row-main">
                          {@render channelRow(c)}
                        </div>
                        <div class="channel-list__row-actions">
                          <Button
                            variant="icon"
                            ariaLabel="上へ移動"
                            testid={`channel-move-up-${c.id}`}
                            disabled={controlsDisabled || channelIndex === 0}
                            onclick={() => editing.reorderChannel(group.id, group.channels, channelIndex, 'up')}
                          >
                            ↑
                          </Button>
                          <Button
                            variant="icon"
                            ariaLabel="下へ移動"
                            testid={`channel-move-down-${c.id}`}
                            disabled={controlsDisabled || channelIndex === group.channels.length - 1}
                            onclick={() => editing.reorderChannel(group.id, group.channels, channelIndex, 'down')}
                          >
                            ↓
                          </Button>
                          <Button
                            variant="icon"
                            ariaLabel="チャンネルを移動"
                            disabled={controlsDisabled}
                            onclick={() => editing.openDialog({ kind: 'move', channelId: c.id })}
                          >
                            ⇄
                          </Button>
                        </div>
                      </div>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}
        </section>
      {/each}
    {/if}

    <SectionDialogs
      mode={resolvedDialogMode}
      busy={writing}
      error={dialogError}
      customSections={customGroups}
      returnFocusFallback={dialogFocusFallback}
      oncreate={editing.createSection}
      onrename={editing.renameSection}
      ondelete={editing.deleteSection}
      onmove={editing.moveChannel}
      onclose={editing.closeDialog}
      oninputchange={editing.clearDialogError}
    />
  </div>
{:else}
  <ul class="channel-list">
    {#each channels as c (c.id)}
      <li class="channel-list__item" data-channel-id={c.id}>
        {@render channelRow(c)}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .section-channel-list {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .section-channel-list__toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-8);
    min-width: 0;
  }

  .section-group {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .section-group__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    min-width: 0;
  }

  .section-group__heading {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex: 1 1 6rem;
    min-width: 0;
    min-height: var(--touch-target);
    padding: var(--space-4) var(--space-8);
    background-color: transparent;
    color: var(--text);
    border: 1px solid transparent;
    border-radius: var(--radius-8);
    font-family: var(--font-sans);
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-semibold);
    text-align: left;
    cursor: pointer;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .section-group__heading:hover {
    background-color: var(--hover);
  }

  .section-group__title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .section-group__actions {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-4);
    flex-shrink: 0;
  }

  .section-group__body {
    min-width: 0;
  }

  .channel-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .channel-list__item {
    min-width: 0;
  }

  .channel-list__row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: var(--space-4);
    min-width: 0;
  }

  .channel-list__row-main {
    flex: 1 1 8rem;
    min-width: 0;
  }

  .channel-list__row-actions {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-4);
    flex-shrink: 0;
  }

  .channel-list__all-topics {
    padding-left: var(--space-16);
    min-width: 0;
  }
</style>
