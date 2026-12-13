/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { connectionFetch, forgetRememberedConnection, getServerOrigin, readRememberedConnection, rememberConnection, selectServer } from './apiAuth'

export function normalizeServer(value: string): string {
  const url = new URL(value.trim())
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new Error('Use an HTTPS server origin without a path, query or credentials. HTTP is allowed only for localhost.')
  return url.origin
}

type ConnectionInfo = { application?: unknown; protocol?: unknown; remote_access?: unknown; capabilities?: Record<string, unknown>; identity?: { provider?: unknown; login?: unknown } }
type VerifyFailure = 'unauthorized' | 'noRemote' | 'failed'
class VerifyError extends Error { constructor(readonly reason: VerifyFailure) { super(reason) } }

// verifyServer probes an explicit endpoint: never send the active server's token.
// An empty token sends no Authorization header, so a server that accepts the
// browser's Tailscale identity can still verify the connection.
export async function verifyServer(target: string, token: string): Promise<ConnectionInfo> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
  const response = await connectionFetch(new URL('/api/connection', target), { headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000) })
  if (response.status === 401 || response.status === 403) throw new VerifyError('unauthorized')
  if (!response.ok) throw new VerifyError('failed')
  const info: ConnectionInfo = await response.json()
  if (info.application !== 'ChartNagari' || info.protocol !== 1 || (target !== window.location.origin && info.remote_access !== true)) throw new VerifyError('noRemote')
  return info
}
const failureOf = (error: unknown): VerifyFailure => error instanceof VerifyError ? error.reason : 'failed'
// tailscaleLogin returns the login when the server authenticated this request by
// its Tailscale Serve identity instead of the admin token.
export function tailscaleLogin(info: ConnectionInfo): string {
  const id = info.identity
  return id && id.provider === 'tailscale' && typeof id.login === 'string' ? id.login.slice(0, 256) : ''
}
const enabledCapabilities = (info: ConnectionInfo) => Object.entries(info.capabilities || {}).filter(([, enabled]) => enabled === true).map(([key]) => key)

// A remembered connection makes the app wait for the restore attempt instead of
// rendering the workspace with unauthenticated requests.
export function hasRememberedConnection() { return readRememberedConnection() !== null }

type Profile = { name: string; origin: string }
const profileKey = 'chartnagari.connections.v1'
function readProfiles(): Profile[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(profileKey) || '[]')
    if (!Array.isArray(value)) return []
    return value.slice(0, 20).flatMap(p => {
      try { return typeof p.name === 'string' && typeof p.origin === 'string' ? [{ name: p.name.slice(0, 80), origin: normalizeServer(p.origin) }] : [] } catch { return [] }
    })
  } catch { return [] }
}
const copy = {
  ko: { title: '서버 연결', current: '현재 서버', local: '현재 웹 서버 사용', name: '연결 이름', url: '서버 주소', token: '서버 관리자 API 토큰', connect: '확인 후 연결', remove: '삭제', confirm: '서버를 전환하면 미저장 입력과 현재 화면이 초기화됩니다. 이미 서버가 받은 작업은 취소되지 않습니다. 계속할까요?', help: '토큰은 메모리에만 유지되며 새로고침하면 잊습니다. 단, "이 기기에서 토큰 기억"을 체크하면 이 브라우저에 저장합니다. 연결 이름과 주소는 이 브라우저에 저장합니다. 원격 서버에서 원격 접근을 활성화하고 이 앱의 주소를 허용해야 합니다. 로컬 LLM은 연결된 서버 기준입니다.', checking: '인증·지원 기능 확인 중…', failed: '연결 실패: 주소, HTTPS 인증서, 토큰, 원격 접근 설정 및 허용된 앱 주소를 확인하세요.', active: '연결 확인됨', noRemote: '원격 연결을 지원하도록 설정된 서버가 아닙니다.', forget: '연결 해제', again: '새로고침 후에는 연결을 다시 선택·인증하세요.', remember: '이 기기에서 토큰 기억', rememberHelp: '체크하면 토큰을 이 브라우저에 저장하고 다음부터 자동으로 연결합니다. 이 브라우저를 열 수 있는 사람은 누구나 관리자 권한을 갖게 되니 본인 기기에서만 쓰세요.', remembered: '이 기기에 토큰이 저장되어 있습니다.', forgetDevice: '이 기기에서 토큰 잊기', restoring: '저장된 토큰으로 다시 연결하는 중…', rejected: '저장된 토큰이 거부되어 이 기기에서 지웠습니다. 토큰을 다시 입력하세요.', restoreFailed: '저장된 서버에 연결하지 못했습니다. 새로고침해서 다시 시도하거나, 저장된 토큰을 잊으세요.', identity: 'Tailscale 계정으로 연결됨', identityHelp: '이 서버는 허용된 Tailscale 계정을 확인했으므로 토큰이 필요 없습니다.', identityChecking: 'Tailscale 계정 확인 중…' },
  en: { title: 'Server connections', current: 'Current server', local: 'Use this web server', name: 'Connection name', url: 'Server origin', token: 'Server administrator API token', connect: 'Verify and connect', remove: 'Remove', confirm: 'Switching servers discards unsaved inputs and resets the workspace. Operations already received by a server are not cancelled. Continue?', help: 'Tokens stay in memory and are forgotten on reload, unless you choose to remember the token on this device. Names and addresses are saved in this browser. Enable remote access on the target server and allow this app’s origin. Local LLM means local to the connected server.', checking: 'Checking authentication and capabilities…', failed: 'Connection failed: check address, HTTPS certificate, token, remote access and allowed app origin.', active: 'Connection verified', noRemote: 'This server is not configured for remote connections.', forget: 'Disconnect', again: 'After reloading, select and authenticate the connection again.', remember: 'Remember the token on this device', rememberHelp: 'When checked, the token is saved in this browser and used to reconnect automatically. Anyone who can open this browser gets administrator access, so use it only on your own device.', remembered: 'A token is saved on this device.', forgetDevice: 'Forget the token on this device', restoring: 'Reconnecting with the saved token…', rejected: 'The saved token was rejected and has been removed from this device. Enter the token again.', restoreFailed: 'Could not reach the saved server. Reload to try again, or forget the saved token.', identity: 'Connected with Tailscale account', identityHelp: 'This server verified an allowed Tailscale account, so no token is needed.', identityChecking: 'Checking Tailscale account…' },
  ja: { title: 'サーバー接続', current: '現在のサーバー', local: 'このWebサーバーを使用', name: '接続名', url: 'サーバーアドレス', token: 'サーバー管理者APIトークン', connect: '確認して接続', remove: '削除', confirm: '切り替えると未保存の入力と画面がリセットされます。受信済みの処理は取り消されません。続行しますか？', help: 'トークンはメモリ内のみで保持され、再読み込みで消去されます。「この端末でトークンを記憶」をオンにした場合のみこのブラウザに保存します。名前とアドレスは保存します。接続先でリモートアクセスを有効にし、このアプリのオリジンを許可してください。ローカルLLMは接続先サーバー基準です。', checking: '認証と機能を確認中…', failed: '接続失敗。アドレス、HTTPS証明書、トークン、リモートアクセス、許可オリジンを確認してください。', active: '接続確認済み', noRemote: 'リモート接続が設定されていません。', forget: '切断', again: '再読み込み後は接続先を選択し、再認証してください。', remember: 'この端末でトークンを記憶', rememberHelp: 'オンにするとトークンをこのブラウザに保存し、次回から自動で接続します。このブラウザを開ける人は誰でも管理者権限を持つため、自分の端末でのみ使用してください。', remembered: 'この端末にトークンが保存されています。', forgetDevice: 'この端末のトークンを削除', restoring: '保存したトークンで再接続中…', rejected: '保存したトークンが拒否されたため、この端末から削除しました。トークンを再入力してください。', restoreFailed: '保存したサーバーに接続できませんでした。再読み込みして再試行するか、保存したトークンを削除してください。', identity: 'Tailscaleアカウントで接続済み', identityHelp: 'このサーバーは許可されたTailscaleアカウントを確認したため、トークンは不要です。', identityChecking: 'Tailscaleアカウントを確認中…' },
}

type Message = '' | 'checking' | 'active' | 'failed' | 'noRemote' | 'restoring' | 'rejected' | 'restoreFailed' | 'identityChecking'

export function ConnectionPanel({ onConnect, connected = true, onDisconnect }: { onConnect: () => void; connected?: boolean; onDisconnect?: () => void }) {
  const { i18n } = useTranslation()
  const t = copy[i18n.language.startsWith('ko') ? 'ko' : i18n.language.startsWith('ja') ? 'ja' : 'en']
  const [profiles, setProfiles] = useState(readProfiles)
  const [name, setName] = useState('')
  const [origin, setOrigin] = useState(() => readRememberedConnection()?.origin || sessionStorage.getItem('chartnagari.selected-server') || window.location.origin)
  const [token, setToken] = useState('')
  const [remember, setRemember] = useState(false)
  const [rememberedExists, setRememberedExists] = useState(hasRememberedConnection)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message>('')
  const [capabilities, setCapabilities] = useState<string[]>([])
  const [identity, setIdentity] = useState('')
  // Set once the user starts a manual connect, so the background identity probe
  // never overrides their choice or their status message.
  const userActed = useRef(false)
  const onConnectRef = useRef(onConnect)
  onConnectRef.current = onConnect
  const persist = (next: Profile[]) => { localStorage.setItem(profileKey, JSON.stringify(next)); setProfiles(next) }
  const forgetDevice = () => { forgetRememberedConnection(); setRememberedExists(false) }

  // On load: if this page's own server accepts the browser's Tailscale identity,
  // connect with it (no token). Otherwise restore an opted-in remembered token.
  // No confirmation: nothing is unsaved yet.
  useEffect(() => {
    const saved = readRememberedConnection()
    const here = window.location.origin
    const selected = sessionStorage.getItem('chartnagari.selected-server')
    const tryIdentity = (!saved || saved.origin === here) && (!selected || selected === here)
    let cancelled = false
    const restore = () => {
      if (!saved) return
      let target: string
      try { target = normalizeServer(saved.origin) } catch { forgetDevice(); return }
      setBusy(true); setMessage('restoring')
      return verifyServer(target, saved.token).then(info => {
        if (cancelled) return
        selectServer(target, saved.token)
        setCapabilities(enabledCapabilities(info))
        setMessage('active')
        onConnectRef.current()
      }).catch(error => {
        if (cancelled) return
        const reason = failureOf(error)
        // A rejected token or a server no longer in remote mode will not recover on retry.
        if (reason === 'failed') { setMessage('restoreFailed'); return }
        forgetDevice(); setMessage('rejected')
      }).finally(() => { if (!cancelled) setBusy(false) })
    }
    if (!tryIdentity) { restore(); return () => { cancelled = true } }
    // The probe does not disable the form: a user may still connect manually.
    setMessage('identityChecking')
    verifyServer(here, '').then(info => {
      if (cancelled || userActed.current) return
      const login = tailscaleLogin(info)
      if (!login) throw new Error('no identity')
      // The App waits (connection gate) only when a server was selected or a token remembered.
      if (saved || selected) selectServer(here, '')
      setIdentity(login)
      setCapabilities(enabledCapabilities(info))
      setMessage('active')
      if (saved || selected) onConnectRef.current()
    }).catch(() => {
      if (cancelled || userActed.current) return
      setMessage('')
      restore()
    })
    return () => { cancelled = true }
  }, [])

  const connect = async () => {
    userActed.current = true
    setBusy(true); setMessage('checking')
    try {
      const target = normalizeServer(origin)
      const info = await verifyServer(target, token)
      if (!window.confirm(t.confirm)) { setMessage(''); return }
      if (target !== window.location.origin) persist([...profiles.filter(p => p.origin !== target), { name: name.trim().slice(0, 80) || profiles.find(p => p.origin === target)?.name || target, origin: target }].slice(-20))
      selectServer(target, token)
      if (remember && token) { rememberConnection(target, token); setRememberedExists(true) } else forgetDevice()
      setCapabilities(enabledCapabilities(info))
      setIdentity(tailscaleLogin(info))
      window.history.replaceState(null, '', window.location.pathname)
      setToken(''); setRemember(false); setMessage('active')
      onConnect()
    } catch (error) { setMessage(failureOf(error) === 'noRemote' ? 'noRemote' : 'failed') }
    finally { setBusy(false) }
  }
  return <details className="connection-panel" open={connected ? undefined : true}><summary>{t.title} · {connected ? getServerOrigin() : t.again}</summary>
    {connected && <p>{t.current}: {getServerOrigin()}</p>}<p>{t.help}</p>
    {connected && identity && <p className="connection-identity">{t.identity}: <strong>{identity}</strong> · {t.identityHelp}</p>}
    {connected && capabilities.length > 0 && <p>API v1 · {capabilities.join(' · ')}</p>}
    {rememberedExists && <p>{t.remembered} <button disabled={busy} onClick={forgetDevice}>{t.forgetDevice}</button></p>}
    {connected && onDisconnect && <button disabled={busy} onClick={() => { if (window.confirm(t.confirm)) { selectServer(getServerOrigin(), ''); forgetDevice(); setIdentity(''); setToken(''); setMessage(''); onDisconnect() } }}>{t.forget}</button>}
    <button disabled={busy} onClick={() => { setOrigin(window.location.origin); setToken(''); setName('') }}>{t.local}</button>
    {profiles.map(p => <div key={p.origin}><button disabled={busy} onClick={() => { setName(p.name); setOrigin(p.origin); setToken(''); setMessage('') }}>{p.name} · {p.origin}</button><button disabled={busy} aria-label={`${t.remove} ${p.name}`} onClick={() => persist(profiles.filter(x => x.origin !== p.origin))}>{t.remove}</button></div>)}
    <label>{t.name}<input disabled={busy} value={name} onChange={e => setName(e.target.value)} maxLength={80} /></label>
    <label>{t.url}<input disabled={busy} value={origin} onChange={e => { setOrigin(e.target.value); setToken('') }} type="url" autoCapitalize="none" spellCheck={false} /></label>
    <label>{t.token}<input disabled={busy} value={token} onChange={e => setToken(e.target.value)} type="password" autoComplete="off" /></label>
    <label className="connection-remember"><input disabled={busy} type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />{t.remember}</label>
    {remember && <small>{t.rememberHelp}</small>}
    <button disabled={busy} onClick={() => void connect()}>{busy && message !== 'restoring' && message !== 'identityChecking' ? t.checking : t.connect}</button>
    <p role="status">{message ? t[message] : ''}</p><small>{t.again}</small>
  </details>
}
