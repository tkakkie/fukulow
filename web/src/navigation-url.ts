export type PanelTab = 'topics' | 'overview' | 'members'
export type PanelTarget = PanelTab | `reply:${string}`
export type MessageLinkTarget = {
  messageId: string
  createdSeq: number
  invalid?: true
}
export type NavigationTarget = {
  organizationId: string
  channelId: string | null
  topicId: string | null
  panel: PanelTarget | null
  saved?: true
  messageLink?: MessageLinkTarget
}

function isValidMessageId(id: string | null): id is string {
  return Boolean(id && !/[/\s\u0000-\u001f]/.test(id))
}

function parseCreatedSeq(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null
  const seq = Number(raw)
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null
}

/** URLs are hints only; identifiers are never evidence of API access. */
export function parseNavigation(url: string): NavigationTarget | null {
  try {
    const { pathname, searchParams } = new URL(url, 'https://navigation.invalid')
    const savedMatch = /^\/o\/([^/]+)\/saved\/?$/.exec(pathname)
    if (savedMatch) {
      const orgId = decodeURIComponent(savedMatch[1]!)
      if (!orgId || /[/\u0000-\u001f]/.test(orgId)) return null
      return {
        organizationId: orgId,
        channelId: null,
        topicId: null,
        panel: null,
        saved: true,
      }
    }
    const match = /^\/o\/([^/]+)(?:\/c\/([^/]+)(?:\/t\/([^/]+))?)?\/?$/.exec(pathname)
    if (!match) return null
    const ids = match.slice(1).map(id => id ? decodeURIComponent(id) : null)
    if (ids.some(id => id !== null && (!id || /[/\u0000-\u001f]/.test(id)))) return null
    const panel = searchParams.get('panel')
    const validPanel = panel === 'topics' || panel === 'overview' || panel === 'members' || /^reply:[^/\s]+$/.test(panel ?? '')
    const hasMessageLinkIntent = searchParams.has('m') || searchParams.has('s')
    const rawMessageId = searchParams.get('m')
    const createdSeq = parseCreatedSeq(searchParams.get('s'))
    const messageLink: MessageLinkTarget | undefined =
      ids[1] && isValidMessageId(rawMessageId) && createdSeq !== null
        ? { messageId: rawMessageId, createdSeq }
        : ids[1] && hasMessageLinkIntent
          ? { messageId: rawMessageId ?? '', createdSeq: createdSeq ?? 0, invalid: true }
          : undefined
    return {
      organizationId: ids[0]!,
      channelId: ids[1] ?? null,
      topicId: ids[2] ?? null,
      panel: ids[1] && validPanel ? panel as PanelTarget : null,
      ...(messageLink ? { messageLink } : {}),
    }
  } catch { return null }
}

/** Returns a parsed target only when `href` is a same-origin http(s) URL matching a valid app route. */
export function parseInAppUrl(href: string, currentOrigin: string): NavigationTarget | null {
  if (!currentOrigin || currentOrigin === 'null') return null
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.origin !== currentOrigin) return null
    const target = parseNavigation(parsed.href)
    if (!target) return null
    if (target.messageLink?.invalid) return null
    if (!target.channelId && (parsed.searchParams.has('m') || parsed.searchParams.has('s'))) return null
    return target
  } catch { return null }
}

export function serializeNavigation(target: NavigationTarget): string {
  let path = `/o/${encodeURIComponent(target.organizationId)}`
  if (target.saved && !target.channelId) return `${path}/saved`
  if (!target.channelId) return path
  path += `/c/${encodeURIComponent(target.channelId)}`
  if (target.topicId) path += `/t/${encodeURIComponent(target.topicId)}`
  const queryParts: string[] = []
  if (target.panel) {
    queryParts.push(`panel=${target.panel.startsWith('reply:') ? `reply:${encodeURIComponent(target.panel.slice(6))}` : target.panel}`)
  }
  if (target.messageLink && !target.messageLink.invalid && isValidMessageId(target.messageLink.messageId) &&
      Number.isSafeInteger(target.messageLink.createdSeq) && target.messageLink.createdSeq >= 1) {
    queryParts.push(`m=${encodeURIComponent(target.messageLink.messageId)}`)
    queryParts.push(`s=${target.messageLink.createdSeq}`)
  }
  if (queryParts.length > 0) path += `?${queryParts.join('&')}`
  return path
}
