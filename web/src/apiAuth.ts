/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

// Tokens live in memory by default. The only exception is an explicit, per-device
// opt-in ("remember on this device"), stored in localStorage under rememberedKey.
// Never put API tokens in session storage or URLs.
let sessionToken = ''
export function setSessionToken(token: string) { sessionToken = token }

export type RememberedConnection = { origin: string; token: string }
const rememberedKey = 'chartnagari.remembered-connection.v1'
export function readRememberedConnection(): RememberedConnection | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(rememberedKey) || 'null')
    if (!value || typeof value !== 'object') return null
    const { origin, token } = value as Record<string, unknown>
    if (typeof origin !== 'string' || typeof token !== 'string' || !token || token.length > 4096) return null
    if (new URL(origin).origin !== origin) return null
    return { origin, token }
  } catch { return null }
}
export function rememberConnection(origin: string, token: string) {
  if (!token) { forgetRememberedConnection(); return }
  localStorage.setItem(rememberedKey, JSON.stringify({ origin, token }))
}
export function forgetRememberedConnection() { localStorage.removeItem(rememberedKey) }
// A remembered token the server now rejects must not be replayed on the next load.
function dropRememberedIfRejected(origin: string, token: string) {
  const remembered = readRememberedConnection()
  if (remembered && remembered.origin === origin && remembered.token === token) forgetRememberedConnection()
}

let serverOrigin = ''
let transport: typeof fetch | undefined
export function connectionFetch(input: RequestInfo | URL, init?: RequestInit) { return (transport ?? fetch)(input, init) }
let generation = 0
let connectionAbort = new AbortController()
const serverListeners = new Set<() => void>()
export function subscribeServerChange(listener: () => void) {
  serverListeners.add(listener)
  return () => { serverListeners.delete(listener) }
}
export function getServerOrigin() { return serverOrigin || window.location.origin }
export function selectServer(origin: string, token: string) {
  sessionStorage.setItem('chartnagari.selected-server', origin)
  connectionAbort.abort()
  connectionAbort = new AbortController()
  generation++
  serverOrigin = origin
  sessionToken = token
  serverListeners.forEach(listener => listener())
}
export function serverWebSocketURL() {
  const url = new URL('/ws', getServerOrigin())
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

export function authenticatedFetch(baseFetch: typeof fetch, origin: string): typeof fetch {
  transport = baseFetch
  return (input, init) => {
    const rawURL = input instanceof Request ? input.url : String(input)
    const url = new URL(rawURL, origin)
    if (url.origin !== origin || !url.pathname.startsWith('/api/')) {
      return baseFetch(input, init)
    }
    const target = serverOrigin || origin
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (sessionToken && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${sessionToken}`)
    const sourceSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const signal = sourceSignal ? AbortSignal.any([connectionAbort.signal, sourceSignal]) : connectionAbort.signal
    const epoch = generation
    const destination = new URL(url.pathname + url.search, target).href
    const request = input instanceof Request ? new Request(destination, input) : destination
    const sentToken = headers.get('Authorization')?.replace(/^Bearer /, '') ?? ''
    return baseFetch(request, { ...init, headers, signal, credentials: target === origin ? init?.credentials : 'omit', redirect: 'error' })
      .then(response => {
        if (response.status === 401 && sentToken) dropRememberedIfRejected(target, sentToken)
        if (epoch !== generation) throw new DOMException('Server changed', 'AbortError')
        return response
      })
  }
}

export async function createServerSocket(): Promise<WebSocket> {
  const epoch = generation
  const address = serverWebSocketURL()
  const response = await fetch('/api/connection/ws-ticket', { method: 'POST' })
  if (!response.ok) {
    if ((response.status === 404 || response.status === 401) && getServerOrigin() === window.location.origin && epoch === generation) return new WebSocket(address)
    throw new Error('WebSocket authentication unavailable')
  }
  const { ticket } = await response.json()
  if (epoch !== generation) throw new DOMException('Server changed', 'AbortError')
  if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) throw new Error('Invalid WebSocket ticket')
  return new WebSocket(address, ['chartnagari.browser.v1', `ticket.${ticket}`])
}

export async function downloadAPI(path: string) {
  const epoch = generation
  const response = await fetch(path)
  if (!response.ok) throw new Error(`Download failed (${response.status})`)
  const blob = await response.blob()
  if (epoch !== generation) throw new DOMException('Server changed', 'AbortError')
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = response.headers.get('Content-Disposition')?.match(/filename="?([^";]+)/)?.[1] || path.split('/').pop()?.split('?')[0] || 'download'
  a.click()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}
