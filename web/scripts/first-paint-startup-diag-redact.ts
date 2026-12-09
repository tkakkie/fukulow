// Keep only fixture-relevant path shapes. Never serialize an event, URL, header bag or body wholesale.
export function diagnosticPath(raw: string): string {
  try {
    const url = new URL(raw, 'https://localhost')
    const path = url.pathname
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
    const bits = path.split('/')
    if (path === '/' || path === '/api/v1/me' || path === '/api/v1/health') return path
    if (bits.length === 5 && bits[1] === 'o' && bits[3] === 'c' && uuid.test(bits[2]) && uuid.test(bits[4])) return path
    if (/^\/assets\/[\w.-]+\.(?:js|css|wasm)$/.test(path)) return path
    if (bits[1] !== 'api' || bits[2] !== 'v1' || bits[3] !== 'orgs' || !uuid.test(bits[4])) return '/other'
    const base = bits.slice(0, 5).join('/')
    const endpoint = bits[5] ?? ''
    if (bits.length === 6 && ['me', 'startup', 'initial-timeline'].includes(endpoint)) {
      const query = new URLSearchParams()
      if (url.searchParams.get('timeline') === 'false') query.set('timeline', 'false')
      const channel = url.searchParams.get('channel_id')
      if (channel && uuid.test(channel)) query.set('channel_id', channel)
      if (url.searchParams.has('history_generation')) query.set('history_generation', 'present')
      return `${base}/${endpoint}${query.size ? '?' + query : ''}`
    }
    if (bits.length === 8 && bits[5] === 'channels' && uuid.test(bits[6]) && ['sync', 'timeline'].includes(bits[7])) return path
    return `${base}/${['channels', 'sync', 'ws', 'sections', 'members', 'message-authors', 'dm-list', 'dm-changes', 'topics'].includes(endpoint) ? endpoint : 'other'}`
  } catch {
    return '/other'
  }
}

const textHeaders = {
  accept: /^[\w*.+/;,= -]+$/,
  'accept-language': /^[\w*.,;= -]+$/,
  'accept-encoding': /^[\w*,;= .-]+$/,
  'user-agent': /^Mozilla\/5\.0 \([\w .;:/()-]+\) [\w .;:/()-]+$/,
  'sec-fetch-site': /^(same-origin|same-site|cross-site|none)$/,
  'sec-fetch-mode': /^(cors|navigate|no-cors|same-origin|websocket)$/,
  'sec-fetch-dest': /^[a-z-]{1,32}$/,
  'sec-fetch-user': /^\?1$/,
  'cache-control': /^[\w=, -]+$/,
  pragma: /^no-cache$/,
  'content-type': /^[\w+/.;= -]+$/,
  'content-encoding': /^(?:gzip|br|zstd|deflate|identity)(?:, (?:gzip|br|zstd|deflate|identity))*$/,
  'content-length': /^\d+$/,
} as const

export function diagnosticHeaders(headers: Record<string, unknown>, origin?: string) {
  const safe: Record<string, string> = {}
  for (const [rawName, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || value.length > 512) continue
    const name = rawName.toLowerCase()
    if (name === 'referer' || name === 'origin') {
      try {
        const url = new URL(value)
        if (url.origin === origin) safe[name] = name === 'origin' ? '<origin>' : `<origin>${diagnosticPath(url.pathname)}`
      } catch { /* Omit malformed values. */ }
    } else if (Object.hasOwn(textHeaders, name) && textHeaders[name as keyof typeof textHeaders].test(value)) {
      safe[name] = value
    }
  }
  return safe
}

export const diagnosticMethod = (method: string) => /^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/.test(method) ? method : 'OTHER'
