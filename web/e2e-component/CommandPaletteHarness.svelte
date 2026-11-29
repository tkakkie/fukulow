<script lang="ts">
  import { tick } from 'svelte'
  import type { PaletteCommand } from '../src/command-palette'
  import CommandPalette from '../src/CommandPalette.svelte'
  import { focusTarget, type FocusableTarget } from '../src/focus-management'
  import { detectPlatform } from '../src/keymap'
  import { formatAriaLabelWithShortcut } from '../src/keymap-format'
  import ShortcutListDialog from '../src/ShortcutListDialog.svelte'
  import Button from '../src/ui/Button.svelte'
  import {
    buildWorkspacePaletteItems,
    dispatchWorkspacePaletteCommand,
    dispatchWorkspaceShortcut,
    type WorkspaceCommandActions,
    type WorkspaceCommandSnapshot,
  } from '../src/workspace-commands'

  const platform = detectPlatform()

  let channels = $state([
    { id: 'c1', name: 'general', unread: false },
    { id: 'c2', name: 'design', unread: true },
    { id: 'c3', name: 'random', unread: false },
  ])
  const topicsByChannel: Record<string, { topicId: string; name: string; unread: boolean }[]> = {
    c1: [
      { topicId: 't1', name: 'リリース準備', unread: false },
      { topicId: 't2', name: '障害対応', unread: true },
    ],
    c2: [],
    c3: [],
  }

  let selectedChannelId = $state('c1')
  let activeTopicId = $state<string | null>(null)
  let panelOpen = $state(false)
  let paletteOpen = $state(false)
  let paletteReturnFocusTarget = $state<FocusableTarget | null>(null)
  let shortcutListOpen = $state(false)
  let draft = $state('')
  let composerEl = $state<HTMLTextAreaElement | null>(null)
  let panelHeadingEl = $state<HTMLHeadingElement | null>(null)
  let paletteBtnEl = $state<HTMLButtonElement | null>(null)
  let panelOpenerEl: HTMLElement | null = null

  const selectedChannel = $derived(channels.find((c) => c.id === selectedChannelId) ?? channels[0])
  const currentTopics = $derived(topicsByChannel[selectedChannelId] ?? [])

  function openPalette(opener: FocusableTarget | null) {
    paletteReturnFocusTarget = opener
    paletteOpen = true
  }

  function closePalette() {
    paletteOpen = false
    paletteReturnFocusTarget = null
  }

  function selectChannel(channelId: string) {
    selectedChannelId = channelId
    activeTopicId = null
    void tick().then(() => focusTarget(composerEl))
  }

  function selectTopic(topicId: string) {
    activeTopicId = topicId
    void tick().then(() => focusTarget(composerEl))
  }

  function togglePanel() {
    if (panelOpen) {
      panelOpen = false
      void tick().then(() => {
        if (!focusTarget(panelOpenerEl)) focusTarget(composerEl)
      })
    } else {
      panelOpenerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
      panelOpen = true
      void tick().then(() => focusTarget(panelHeadingEl))
    }
  }

  function buildColumnNavContext(includeUnread: boolean) {
    return {
      organizationUnavailable: false,
      columnNav: {
        channels,
        selectedChannelId,
        selectedChannelTopics: currentTopics,
        ...(includeUnread
          ? {
              channelUnreadCount: (id: string) => (channels.find((c) => c.id === id)?.unread ? 1 : 0),
              topicUnreadCounts: Object.fromEntries(
                currentTopics.map((t) => [t.topicId, { unreadCount: t.unread ? 1 : 0 }]),
              ),
            }
          : {}),
      },
      currentTarget: { channelId: selectedChannelId, topicId: activeTopicId },
    }
  }

  function buildSnapshot(): WorkspaceCommandSnapshot {
    return {
      ...buildColumnNavContext(true),
      channels,
      topics: currentTopics.map((t) => ({
        topicId: t.topicId,
        name: t.name,
        channelName: selectedChannel.name,
        unread: t.unread,
      })),
      canTogglePanel: true,
      panelOpen,
      platform,
    }
  }

  const actions: WorkspaceCommandActions = {
    openPalette: () => openPalette(null),
    closePalette,
    openShortcuts: () => { shortcutListOpen = true },
    togglePanel,
    closePanel: () => { if (panelOpen) togglePanel() },
    closeDrawer: () => {},
    closeSearch: () => {},
    focusComposer: () => { focusTarget(composerEl) },
    selectChannel,
    selectTopic,
  }

  const paletteItems = $derived.by(() => {
    if (!paletteOpen) return []
    return buildWorkspacePaletteItems(buildSnapshot())
  })

  function runCommand(command: PaletteCommand) {
    dispatchWorkspacePaletteCommand(command, buildSnapshot(), actions)
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (document.querySelector('dialog:modal')) return
    if (
      dispatchWorkspaceShortcut(
        e,
        {
          platform,
          getColumnNav: buildColumnNavContext,
          canTogglePanel: () => true,
          getLayerState: () => ({
            drawerOpen: false,
            panelOpen,
            searchOpen: false,
            messageRowFocused: false,
            canFocusComposer: Boolean(composerEl),
          }),
        },
        actions,
      )
    ) {
      e.preventDefault()
    }
  }

  // Expose live Channel prepend hook for component E2E testing of stable active option IDs.
  if (typeof window !== 'undefined') {
    ;(window as unknown as Record<string, unknown>).__prependChannel = (id: string, name: string) => {
      channels = [{ id, name, unread: false }, ...channels]
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="harness" data-channel={selectedChannelId} data-topic={activeTopicId ?? ''} data-panel={panelOpen}>
  <nav aria-label="メインナビゲーション">
    <Button
      bind:buttonRef={paletteBtnEl}
      variant="icon"
      ariaLabel={formatAriaLabelWithShortcut('コマンドパレットを開く', 'open-palette', platform)}
      onclick={() => openPalette(paletteBtnEl)}
    >
      ⌕
    </Button>
  </nav>

  <main id="main-content">
    <header>
      <form role="search" aria-label="メッセージを検索" onsubmit={(e) => e.preventDefault()}>
        <input type="search" aria-label="メッセージを検索" placeholder="メッセージを検索" />
      </form>
      <Button
        variant="icon"
        ariaLabel={formatAriaLabelWithShortcut(panelOpen ? 'パネルを閉じる' : 'パネルを開く', 'toggle-panel', platform)}
        onclick={togglePanel}
      >
        ℹ
      </Button>
    </header>
    <h1>{activeTopicId ? (currentTopics.find((t) => t.topicId === activeTopicId)?.name ?? '') : selectedChannel.name}</h1>
    <textarea
      bind:this={composerEl}
      aria-label="メッセージ"
      bind:value={draft}
      placeholder="メッセージを入力"
    ></textarea>
  </main>

  {#if panelOpen}
    <aside id="panel-content" aria-label="詳細パネル">
      <h2 bind:this={panelHeadingEl} tabindex="-1"># {selectedChannel.name}</h2>
    </aside>
  {/if}

  <CommandPalette
    open={paletteOpen}
    items={paletteItems}
    {platform}
    returnFocusTarget={paletteReturnFocusTarget}
    returnFocusFallback={composerEl}
    onselect={runCommand}
    onclose={closePalette}
  />
  <ShortcutListDialog
    open={shortcutListOpen}
    {platform}
    returnFocusFallback={composerEl}
    onclose={() => { shortcutListOpen = false }}
  />
</div>
