/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

import { afterEach, expect, it, vi } from 'vitest'
import { authenticatedFetch, readRememberedConnection, rememberConnection, selectServer, setSessionToken } from './apiAuth'

afterEach(() => { setSessionToken(''); selectServer('', ''); localStorage.clear() })
it('attaches tokens only to same-origin API calls and preserves explicit credentials', async () => {
  const base = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
  const request = authenticatedFetch(base, 'http://localhost:8080')
  setSessionToken('test-session')
  await request('/api/settings/config', { method: 'PUT', body: '{}' })
  expect(new Headers(base.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer test-session')
  expect(base.mock.calls[0][1].redirect).toBe('error')
  await request('https://external.example/api/save', { method: 'POST' })
  expect(base.mock.calls[1][1].headers).toBeUndefined()
  await request('/api/auth/check', { method: 'POST', headers: { Authorization: 'Bearer replacement' } })
  expect(new Headers(base.mock.calls[2][1].headers).get('Authorization')).toBe('Bearer replacement')
  setSessionToken('')
  await request('/api/settings/config')
  expect(new Headers(base.mock.calls[3][1].headers).has('Authorization')).toBe(false)
})

it('ignores malformed remembered connections', () => {
  for (const value of ['not json', '{"origin":"https://a.example/path","token":"x"}', '{"origin":"https://a.example","token":""}', '{"origin":1,"token":"x"}']) {
    localStorage.setItem('chartnagari.remembered-connection.v1', value)
    expect(readRememberedConnection()).toBeNull()
  }
  rememberConnection('https://a.example', '')
  expect(localStorage.getItem('chartnagari.remembered-connection.v1')).toBeNull()
})

it('forgets a remembered token once the server rejects it with 401', async () => {
  const base = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 })).mockResolvedValueOnce(new Response(null, { status: 401 }))
  const request = authenticatedFetch(base, 'http://localhost:8080')
  rememberConnection('https://home.example', 'saved-token')
  selectServer('https://home.example', 'saved-token')
  await request('/api/calendar')
  expect(readRememberedConnection()).not.toBeNull()
  await request('/api/calendar')
  expect(readRememberedConnection()).toBeNull()
})
