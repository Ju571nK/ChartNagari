/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConnectionPanel, hasRememberedConnection, normalizeServer } from './Connections'
import { authenticatedFetch, connectionFetch, getServerOrigin, readRememberedConnection, rememberConnection, selectServer } from './apiAuth'
import i18n from './i18n'

beforeEach(async () => { selectServer('', ''); localStorage.clear(); sessionStorage.clear(); await i18n.changeLanguage('en') })
afterEach(() => { cleanup(); selectServer('', ''); sessionStorage.clear(); vi.restoreAllMocks() })

it('validates secure origins and rejects URL credentials, paths, queries and public HTTP', () => {
  expect(normalizeServer('https://server.example/')).toBe('https://server.example')
  expect(normalizeServer('http://localhost:8080')).toBe('http://localhost:8080')
  for (const value of ['http://192.168.1.2:8080', 'https://user:token@server.example', 'https://server.example/api', 'https://server.example/?token=secret', 'file:///tmp', 'https://server.example/#x']) expect(() => normalizeServer(value)).toThrow()
})

it('routes APIs and streams only to the chosen server, isolates credentials and aborts old requests', async () => {
  const base = vi.fn().mockImplementation(async () => new Response('{}'))
  const request = authenticatedFetch(base, window.location.origin)
  selectServer('https://one.example', 'one-token')
  await request('/api/calendar')
  const first = base.mock.calls[0]
  expect(first[0]).toBe('https://one.example/api/calendar')
  expect(first[1].credentials).toBe('omit')
  expect(new Headers(first[1].headers).get('Authorization')).toBe('Bearer one-token')
  selectServer('https://two.example', 'two-token')
  expect(first[1].signal.aborted).toBe(true)
  await request('/api/settings/config', { method: 'PUT', body: '{}' })
  expect(base.mock.calls[1][0]).toBe('https://two.example/api/settings/config')
  expect(new Headers(base.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer two-token')
  await request('https://outside.example/api/test')
  expect(base.mock.calls[2][1]).toBeUndefined()
  await connectionFetch(new URL('/api/connection', window.location.origin), { headers: { Authorization: 'Bearer local-token' } })
  expect(String(base.mock.calls[3][0])).toBe(window.location.origin + '/api/connection')
})

it('persists only profile names and origins after verification and confirmation', async () => {
  const base = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ application: 'ChartNagari', protocol: 1, remote_access: true, capabilities: { calendar: true } })))
  authenticatedFetch(base, window.location.origin)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} />)
  fireEvent.click(screen.getByText(/Server connections/, { selector: 'summary' }))
  fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: 'Home' } })
  fireEvent.change(screen.getByLabelText('Server origin'), { target: { value: 'https://home.example' } })
  fireEvent.change(screen.getByLabelText('Server administrator API token'), { target: { value: 'private-token' } })
  fireEvent.click(screen.getByRole('button', { name: 'Verify and connect' }))
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(getServerOrigin()).toBe('https://home.example')
  expect(localStorage.getItem('chartnagari.connections.v1')).not.toContain('private-token')
  expect(sessionStorage.getItem('chartnagari.selected-server')).toBe('https://home.example')
  expect(screen.getByLabelText('Server administrator API token')).toHaveValue('')
})

it('leaves the active connection unchanged on verification failure', async () => {
  authenticatedFetch(vi.fn().mockResolvedValue(new Response('', { status: 401 })), window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'Verify and connect' }))
  await screen.findByText(/Connection failed:/)
  expect(connected).not.toHaveBeenCalled()
  expect(getServerOrigin()).toBe(window.location.origin)
})

const remoteInfo = () => new Response(JSON.stringify({ application: 'ChartNagari', protocol: 1, remote_access: true, capabilities: { calendar: true } }))
const rememberedKey = 'chartnagari.remembered-connection.v1'

it('keeps the token in memory only unless remembering is opted in', async () => {
  authenticatedFetch(vi.fn().mockImplementation(async () => remoteInfo()), window.location.origin)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  fireEvent.change(screen.getByLabelText('Server origin'), { target: { value: 'https://home.example' } })
  fireEvent.change(screen.getByLabelText('Server administrator API token'), { target: { value: 'private-token' } })
  fireEvent.click(screen.getByRole('button', { name: 'Verify and connect' }))
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(localStorage.getItem(rememberedKey)).toBeNull()
  expect(JSON.stringify({ ...localStorage })).not.toContain('private-token')
})

it('remembers the token on this device when opted in, and disconnect forgets it', async () => {
  authenticatedFetch(vi.fn().mockImplementation(async () => remoteInfo()), window.location.origin)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const connected = vi.fn()
  const disconnected = vi.fn()
  const { rerender } = render(<ConnectionPanel onConnect={connected} connected={false} onDisconnect={disconnected} />)
  fireEvent.change(screen.getByLabelText('Server origin'), { target: { value: 'https://home.example' } })
  fireEvent.change(screen.getByLabelText('Server administrator API token'), { target: { value: 'private-token' } })
  fireEvent.click(screen.getByLabelText('Remember the token on this device'))
  expect(screen.getByText(/Anyone who can open this browser gets administrator access/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Verify and connect' }))
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(readRememberedConnection()).toEqual({ origin: 'https://home.example', token: 'private-token' })
  expect(screen.getByText('A token is saved on this device.')).toBeInTheDocument()
  rerender(<ConnectionPanel onConnect={connected} connected onDisconnect={disconnected} />)
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
  expect(disconnected).toHaveBeenCalledOnce()
  expect(localStorage.getItem(rememberedKey)).toBeNull()
})

it('reconnects automatically on load with a remembered token, without asking to confirm', async () => {
  rememberConnection('https://home.example', 'saved-token')
  const base = vi.fn().mockImplementation(async () => remoteInfo())
  const request = authenticatedFetch(base, window.location.origin)
  const confirm = vi.spyOn(window, 'confirm')
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(confirm).not.toHaveBeenCalled()
  expect(String(base.mock.calls[0][0])).toBe('https://home.example/api/connection')
  expect(new Headers(base.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer saved-token')
  expect(getServerOrigin()).toBe('https://home.example')
  await request('/api/calendar')
  expect(new Headers(base.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer saved-token')
})

it('drops a remembered token that the server rejects and shows the form again', async () => {
  rememberConnection('https://home.example', 'old-token')
  authenticatedFetch(vi.fn().mockResolvedValue(new Response('', { status: 401 })), window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await screen.findByText(/saved token was rejected/)
  expect(connected).not.toHaveBeenCalled()
  expect(readRememberedConnection()).toBeNull()
  expect(getServerOrigin()).toBe(window.location.origin)
  expect(screen.getByRole('button', { name: 'Verify and connect' })).toBeEnabled()
})

it('keeps a remembered token when the server is unreachable, until forgotten on this device', async () => {
  rememberConnection('https://home.example', 'saved-token')
  authenticatedFetch(vi.fn().mockRejectedValue(new TypeError('network down')), window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await screen.findByText(/Could not reach the saved server/)
  expect(connected).not.toHaveBeenCalled()
  expect(readRememberedConnection()).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Forget the token on this device' }))
  expect(readRememberedConnection()).toBeNull()
  expect(hasRememberedConnection()).toBe(false)
})

const identityInfo = (login = 'alice@github') => new Response(JSON.stringify({ application: 'ChartNagari', protocol: 1, remote_access: true, authentication_methods: ['admin_token', 'tailscale_identity'], identity: { provider: 'tailscale', login }, capabilities: { calendar: true } }))

it('connects with the Tailscale identity on load when the page server accepts it, without a token', async () => {
  sessionStorage.setItem('chartnagari.selected-server', window.location.origin)
  const base = vi.fn().mockImplementation(async () => identityInfo())
  const request = authenticatedFetch(base, window.location.origin)
  const confirm = vi.spyOn(window, 'confirm')
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(confirm).not.toHaveBeenCalled()
  expect(String(base.mock.calls[0][0])).toBe(window.location.origin + '/api/connection')
  expect(new Headers(base.mock.calls[0][1].headers).has('Authorization')).toBe(false)
  expect(getServerOrigin()).toBe(window.location.origin)
  await request('/api/calendar')
  expect(new Headers(base.mock.calls[1][1].headers).has('Authorization')).toBe(false)
})

it('shows the Tailscale account when the workspace is already open on the page server', async () => {
  authenticatedFetch(vi.fn().mockImplementation(async () => identityInfo()), window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} />)
  expect(await screen.findByText('alice@github')).toBeInTheDocument()
  expect(screen.getByText(/no token is needed/)).toBeInTheDocument()
  // The app was not waiting on a gate, so it is not reset.
  expect(connected).not.toHaveBeenCalled()
})

it('prefers the Tailscale identity over a token remembered for the same server, and keeps the token', async () => {
  rememberConnection(window.location.origin, 'saved-token')
  const base = vi.fn().mockImplementation(async () => identityInfo())
  authenticatedFetch(base, window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(base).toHaveBeenCalledOnce()
  expect(new Headers(base.mock.calls[0][1].headers).has('Authorization')).toBe(false)
  expect(readRememberedConnection()).toEqual({ origin: window.location.origin, token: 'saved-token' })
})

it('falls back to the remembered token when the page server does not accept an identity', async () => {
  rememberConnection(window.location.origin, 'saved-token')
  const base = vi.fn().mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Headers(init?.headers).get('Authorization') === 'Bearer saved-token' ? remoteInfo() : new Response('', { status: 401 }))
  authenticatedFetch(base, window.location.origin)
  const connected = vi.fn()
  render(<ConnectionPanel onConnect={connected} connected={false} />)
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  expect(base).toHaveBeenCalledTimes(2)
  expect(new Headers(base.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer saved-token')
  expect(readRememberedConnection()).not.toBeNull()
})

it('verifies a server with an empty token by identity alone', async () => {
  const base = vi.fn().mockImplementation(async () => identityInfo('bob@example.com'))
  authenticatedFetch(base, window.location.origin)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const connected = vi.fn()
  const { rerender } = render(<ConnectionPanel onConnect={connected} connected={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'Verify and connect' }))
  await waitFor(() => expect(connected).toHaveBeenCalledOnce())
  for (const call of base.mock.calls) expect(new Headers(call[1].headers).has('Authorization')).toBe(false)
  rerender(<ConnectionPanel onConnect={connected} connected />)
  expect(await screen.findByText('bob@example.com')).toBeInTheDocument()
})
