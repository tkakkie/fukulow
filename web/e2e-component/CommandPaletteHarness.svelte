<script lang="ts">
  import { tick } from 'svelte'
  import { buildColumnNavItems, stepColumnNav } from '../src/column-navigation'
  import { buildPaletteItems, type PaletteCommand } from '../src/command-palette'
  import CommandPalette from '../src/CommandPalette.svelte'
  import { focusTarget } from '../src/focus-management'
  import { detectPlatform, formatAriaLabelWithShortcut, matchGlobalShortcut } from '../src/keymap'
  import ShortcutListDialog from '../src/ShortcutListDialog.svelte'
  import Button from '../src/ui/Button.svelte'

  const platform = detectPlatform()

  const channels = [
    { id: 'c1', name: 'general', unread: false },
    { id: 'c2', name: 'design', unread: true },
    { id: 'c3', name: 'random', unread: false },
  ]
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
  let shortcutListOpen = $state(false)
  let draft = $state('')
  let composerEl = $state<HTMLTextAreaElement | null>(null)
  let panelHeadingEl = $state<HTMLHeadingElement | null>(null)
  let paletteBtnEl = $state<HTMLButtonElement | null>(null)
  let panelOpenerEl: HTMLElement | null = null

  const selectedChannel = $derived(channels.find((c) => c.id === selectedChannelId) ?? channels[0])
  const currentTopics = $derived(topicsByChannel[selectedChannelId] ?? [])

  const paletteItems = $derived.by(() => {
    if (!paletteOpen) return []
    return buildPaletteItems({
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
    })
  })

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

  function stepColumn(direction: 'prev' | 'next', unreadOnly: boolean) {
    const items = buildColumnNavItems({
      channels,
      selectedChannelId,
      selectedChannelTopics: currentTopics,
      channelUnreadCount: (id) => (channels.find((c) => c.id === id)?.unread ? 1 : 0),
      topicUnreadCounts: Object.fromEntries(currentTopics.map((t) => [t.topicId, { unreadCount: t.unread ? 1 : 0 }])),
    })
    const target = stepColumnNav(
      items,
      { channelId: selectedChannelId, topicId: activeTopicId },
      direction,
      unreadOnly,
    )
    if (!target) return
    if (target.kind === 'topic') selectTopic(target.topicId)
    else selectChannel(target.channelId)
  }

  function runCommand(command: PaletteCommand) {
    paletteOpen = false
    switch (command.kind) {
      case 'select-channel':
        selectChannel(command.channelId)
        break
      case 'select-topic':
        selectTopic(command.topicId)
        break
      case 'toggle-panel':
        togglePanel()
        break
      case 'open-shortcuts':
        shortcutListOpen = true
        break
      case 'nav-prev':
        stepColumn('prev', false)
        break
      case 'nav-next':
        stepColumn('next', false)
        break
      case 'nav-prev-unread':
        stepColumn('prev', true)
        break
      case 'nav-next-unread':
        stepColumn('next', true)
        break
    }
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (document.querySelector('dialog:modal')) return
    const shortcut = matchGlobalShortcut(e, platform)
    if (!shortcut) return
    switch (shortcut) {
      case 'open-palette':
        e.preventDefault()
        paletteOpen = true
        return
      case 'open-shortcuts':
        e.preventDefault()
        shortcutListOpen = true
        return
      case 'toggle-panel':
        e.preventDefault()
        togglePanel()
        return
      case 'nav-prev':
        e.preventDefault()
        stepColumn('prev', false)
        return
      case 'nav-next':
        e.preventDefault()
        stepColumn('next', false)
        return
      case 'nav-prev-unread':
        e.preventDefault()
        stepColumn('prev', true)
        return
      case 'nav-next-unread':
        e.preventDefault()
        stepColumn('next', true)
        return
      case 'close-layer':
        if (panelOpen) {
          e.preventDefault()
          togglePanel()
        }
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
      onclick={() => { paletteOpen = true }}
    >
      ⌕
    </Button>
  </nav>

  <main id="main-content">
    <form role="search" aria-label="メッセージを検索" onsubmit={(e) => e.preventDefault()}>
      <input type="search" aria-label="メッセージを検索" placeholder="メッセージを検索" />
    </form>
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
    returnFocusFallback={composerEl}
    onselect={runCommand}
    onclose={() => { paletteOpen = false }}
  />
  <ShortcutListDialog
    open={shortcutListOpen}
    {platform}
    returnFocusFallback={composerEl}
    onclose={() => { shortcutListOpen = false }}
  />
</div>
