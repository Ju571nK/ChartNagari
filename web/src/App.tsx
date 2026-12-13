/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense, Component, Fragment } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from './i18n'
import { SymbolOverrideEditor } from './SymbolOverrideEditor'
import { SymbolMessageTemplateEditor } from './SymbolMessageTemplateEditor'
import { WorkspaceProvider, useWorkspace, type Timeframe } from './Workspace'
import { Forex15MCollection, useForexTimeframe } from './ForexTimeframe'
import { WorkspaceNav, pageKeys } from './WorkspaceNav'
import { MarketDataStatus, useMarketData } from './MarketDataStatus'
import { AlertDropsPanel } from './AlertDropsPanel'
import { chartPatterns } from './chartPatterns'
import { ChartGuide, ExperienceMode, loadUIMode, UI_MODE_KEY, type UIMode } from './ExperienceMode'
import { BacktestPreparation, useBacktestPreparation } from './BacktestPreparation'
import { useUXCopy, readableRule, signalRange } from './uxCopy'
import { OnboardingModal, ONBOARDING_DONE_KEY } from './OnboardingModal'
import { setSessionToken, createServerSocket, forgetRememberedConnection } from './apiAuth'
import { ConnectionPanel, hasRememberedConnection } from './Connections'
import { CalendarCollectionStatus, SettingsRuntimeStatus, SettingsSavedNotice } from './RuntimeStatus'
import { FX_PRESETS, formatPrice, formatPips, instrument, isForexSymbol, pipDistance, visibleSession } from './forex'
import { DxyPanel, MetalSourceNote, SessionOverlay, SourceNote, StrengthMeter } from './ForexPanels'

// Lazy-loaded tab panels: split out of the initial bundle since they only
// render when their tab/section is opened. AnalysisTab in particular pulls in
// marked + dompurify, which would otherwise ship on first paint.
const AnalysisTab = lazy(() => import('./AnalysisTab').then((m) => ({ default: m.AnalysisTab })))
const MyTradesTab = lazy(() => import('./MyTradesTab').then((m) => ({ default: m.MyTradesTab })))
const ExecutionTab = lazy(() => import('./ExecutionTab'))
const MCPSettings = lazy(() => import('./MCPSettings'))
const AISetupWizard = lazy(() => import('./AISetupWizard'))

// A hash-named chunk can 404 after a redeploy (old tab open across releases)
// or be blocked by an ad-blocker; without a boundary, a failed lazy() import
// white-screens the whole app. Reload restores the new chunk names.
class ChunkErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (this.state.failed) {
      return (
        <div style={{ padding: '2rem', textAlign: 'center' }}>
          <p style={{ color: 'var(--muted)' }}>Failed to load this view — the app may have been updated.</p>
          <button className="run-btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )
    }
    return this.props.children
  }
}
import { DEMO_STATIC } from './demoApi'
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  LineSeries,
  HistogramSeries,
  CrosshairMode,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts'

// ── types ─────────────────────────────────────────────────────────────────────

type Tab = 'symbols' | 'rules' | 'status' | 'chart' | 'backtest' | 'paper' | 'report' | 'history' | 'alert' | 'performance' | 'analysis' | 'settings' | 'price-alerts' | 'calendar' | 'execution' | 'my-trades'


interface OHLCVBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

interface SignalBar {
  symbol: string
  timeframe: string
  time: number
  direction: string
  rule: string
  score: number
  message: string
  message_key?: string
  message_params?: Record<string, string>
  ai_interpretation: string
  zone_low?: number
  zone_high?: number
  entry_price?: number
  tp?: number
  sl?: number
  tp_pips?: number
  sl_pips?: number
  data_proxy?: boolean
  data_provider?: string
  provider_symbol?: string
  source_identity?: string
  volume_unconfirmed?: boolean
  forward_return_5d?: number
  forward_return_10d?: number
  forward_return_20d?: number
  forward_return_40d?: number
}

interface SymbolItem {
  symbol: string
  type: 'crypto' | 'stock' | 'forex' | 'index'
  exchange: string
  enabled: boolean
}

interface WyckoffEvent {
  type: string
  time: number
  bar_index: number
  price: number
  volume_rel: number
}

interface WyckoffPhaseZone {
  phase: string
  start_time: number
  end_time: number
  price_low: number
  price_high: number
}

interface WyckoffAnalysis {
  symbol: string
  timeframe: string
  phase: string
  swing_high: number
  swing_low: number
  ema_50: number
  events: WyckoffEvent[]
  phase_zones: WyckoffPhaseZone[]
}

interface RuleItem {
  name: string
  enabled: boolean
  methodology: string
}

interface StatusData {
  phase: string
  symbols: number
  rules: number
  uptime_sec: number
  last_signal_unix: number
  data_sources: string[]
}

interface CoiledData {
  is_coiled: boolean
  realized_vol: number
  implied_vol: number
  ratio: number
}

interface VIXData {
  current: number
  avg_20d: number
  trend: string // "rising" | "falling"
  available: boolean
  coiled?: CoiledData
}

interface PriceAlert {
  ID: number
  Symbol: string
  Target: number
  Condition: 'above' | 'below'
  Note: string
  Triggered: boolean
  CreatedAt: string
  TriggeredAt?: string
}

// ── API client ────────────────────────────────────────────────────────────────

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch('/api' + path, options)
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
  if (res.status === 204) return null as T
  return res.json() as Promise<T>
}

async function putJSON(path: string, body: unknown): Promise<void> {
  await apiFetch<null>(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// ── helpers ───────────────────────────────────────────────────────────────────

// abbreviateRule converts a full rule name to a short chart label.
const RULE_ABBR: Record<string, string> = {
  rsi_overbought_oversold:       'RSI',
  rsi_divergence:                'DIV',
  ema_cross:                     'EMA',
  support_resistance_breakout:   'S/R',
  fibonacci_confluence:          'FIB',
  volume_spike:                  'VOL',
  ict_order_block:               'OB',
  ict_fair_value_gap:            'FVG',
  ict_liquidity_sweep:           'LQD',
  ict_breaker_block:             'BB',
  ict_kill_zone:                 'KZ',
  wyckoff_accumulation:          'ACC',
  wyckoff_distribution:          'DIST',
  wyckoff_spring:                'SPR',
  wyckoff_upthrust:              'UP',
  wyckoff_volume_anomaly:        'VANOM',
  smc_bos:                       'BOS',
  smc_choch:                     'CHoCH',
}

// Signal category groups for chart filter UI
const SIGNAL_CATEGORIES: Record<string, { label: string; rules: string[] }> = {
  ict: {
    label: 'ICT',
    rules: ['ict_order_block', 'ict_fair_value_gap', 'ict_liquidity_sweep', 'ict_breaker_block', 'ict_kill_zone'],
  },
  wyckoff: {
    label: 'Wyckoff',
    rules: ['wyckoff_accumulation', 'wyckoff_distribution', 'wyckoff_spring', 'wyckoff_upthrust', 'wyckoff_volume_anomaly'],
  },
  smc: {
    label: 'SMC',
    rules: ['smc_bos', 'smc_choch'],
  },
  ta: {
    label: 'TA',
    rules: ['rsi_overbought_oversold', 'rsi_divergence', 'ema_cross', 'support_resistance_breakout', 'fibonacci_confluence', 'volume_spike'],
  },
}

const CHART_FILTER_STORAGE_KEY = 'chartnagari_chart_signal_filter'

function loadSignalFilter(): Set<string> {
  try {
    const stored = localStorage.getItem(CHART_FILTER_STORAGE_KEY)
    if (stored) return new Set(JSON.parse(stored))
  } catch { /* ignore */ }
  // Default: all categories enabled
  const all = new Set<string>()
  for (const cat of Object.keys(SIGNAL_CATEGORIES)) all.add(cat)
  return all
}

function saveSignalFilter(enabled: Set<string>) {
  localStorage.setItem(CHART_FILTER_STORAGE_KEY, JSON.stringify([...enabled]))
}

const CHART_OVERLAY_STORAGE_KEY = 'chartnagari_chart_overlays'

type OverlayType = 'fvg' | 'ob' | 'zones' | 'vix'

function loadOverlayToggles(): Set<OverlayType> {
  try {
    const stored = localStorage.getItem(CHART_OVERLAY_STORAGE_KEY)
    if (stored) return new Set(JSON.parse(stored) as OverlayType[])
  } catch { /* ignore */ }
  return new Set<OverlayType>()
}

function saveOverlayToggles(enabled: Set<OverlayType>) {
  localStorage.setItem(CHART_OVERLAY_STORAGE_KEY, JSON.stringify([...enabled]))
}

function abbreviateRule(rule: string): string {
  return RULE_ABBR[rule] ?? rule.slice(0, 6).toUpperCase()
}

// ── signal quality helpers ────────────────────────────────────────────────────

function scoreColor(score: number): string {
  if (score >= 0.7) return 'var(--safe)'
  if (score >= 0.4) return 'var(--warning)'
  return 'var(--danger)'
}

function scoreLabel(score: number): string {
  if (score >= 0.7) return 'HIGH'
  if (score >= 0.4) return 'MED'
  return 'LOW'
}

function scoreAlpha(score: number): number {
  if (score >= 0.7) return 1.0
  if (score >= 0.4) return 0.7
  return 0.4
}

// ── rule descriptions ─────────────────────────────────────────────────────────

const RULE_DESC_KEYS: Record<string, string> = {
  rsi_overbought_oversold:     'rule_desc_rsi_overbought_oversold',
  rsi_divergence:              'rule_desc_rsi_divergence',
  ema_cross:                   'rule_desc_ema_cross',
  support_resistance_breakout: 'rule_desc_support_resistance_breakout',
  fibonacci_confluence:        'rule_desc_fibonacci_confluence',
  volume_spike:                'rule_desc_volume_spike',
  ict_order_block:             'rule_desc_ict_order_block',
  ict_fair_value_gap:          'rule_desc_ict_fair_value_gap',
  ict_liquidity_sweep:         'rule_desc_ict_liquidity_sweep',
  ict_breaker_block:           'rule_desc_ict_breaker_block',
  ict_kill_zone:               'rule_desc_ict_kill_zone',
  wyckoff_accumulation:        'rule_desc_wyckoff_accumulation',
  wyckoff_distribution:        'rule_desc_wyckoff_distribution',
  wyckoff_spring:              'rule_desc_wyckoff_spring',
  wyckoff_upthrust:            'rule_desc_wyckoff_upthrust',
  wyckoff_volume_anomaly:      'rule_desc_wyckoff_volume_anomaly',
  smc_bos:                     'rule_desc_smc_bos',
  smc_choch:                   'rule_desc_smc_choch',
}

// ── sub-components ────────────────────────────────────────────────────────────

function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="slider" />
    </label>
  )
}

interface ProfileInfo {
  name: string
  allowed_methodologies: string[]
  blocked_methodologies: string[]
  allowed_rules: string[]
  alert_limit_per_day: number
  cooldown_hours: number
  score_threshold: number
}

interface SymbolProfileData {
  symbol: string
  profile: string
}

export function SymbolsTab() {
  const { t } = useTranslation()
  const { navigate, setSymbol } = useWorkspace()
  const [addedSymbol, setAddedSymbol] = useState('')
  const [dataRevision, setDataRevision] = useState(0)
  const addedData = useMarketData(addedSymbol, '1H', dataRevision)
  const [symbols, setSymbols] = useState<SymbolItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [newSymbol, setNewSymbol] = useState('')
  const [newType, setNewType] = useState<'crypto' | 'stock' | 'forex'>('stock')
  const [newExchange, setNewExchange] = useState('')
  const [adding, setAdding] = useState(false)
  const [marketFilter, setMarketFilter] = useState('all')
  const [validateStatus, setValidateStatus] = useState<'idle' | 'loading' | 'found' | 'not_found' | 'error'>('idle')
  const [validatedName, setValidatedName] = useState('')
  const [profiles, setProfiles] = useState<ProfileInfo[]>([])
  const [symbolProfiles, setSymbolProfiles] = useState<Record<string, string>>({})
  const [profileUpdating, setProfileUpdating] = useState<string | null>(null)
  const [expandedSymbol, setExpandedSymbol] = useState<string | null>(null)
  const [presetBusy, setPresetBusy] = useState(false)

  const markets = useMemo(() => {
    const seen = new Set<string>()
    symbols.forEach(s => {
      if (s.type === 'crypto' || s.type === 'forex') seen.add(s.type)
      else if (s.exchange) seen.add(s.exchange.toUpperCase())
    })
    return ['all', ...Array.from(seen).sort()]
  }, [symbols])

  const marketCounts = useMemo(() => {
    const counts: Record<string, number> = { all: symbols.length }
    symbols.forEach(s => {
      if (s.type === 'crypto' || s.type === 'forex') counts[s.type] = (counts[s.type] ?? 0) + 1
      else if (s.exchange) {
        const key = s.exchange.toUpperCase()
        counts[key] = (counts[key] ?? 0) + 1
      }
    })
    return counts
  }, [symbols])

  const filteredSymbols = useMemo(() => {
    if (marketFilter === 'all') return symbols
    if (marketFilter === 'crypto') return symbols.filter(s => s.type === 'crypto')
    if (marketFilter === 'forex') return symbols.filter(s => s.type === 'forex')
    return symbols.filter(s => s.type === 'stock' && s.exchange.toUpperCase() === marketFilter)
  }, [symbols, marketFilter])

  const reload = useCallback(() => {
    apiFetch<SymbolItem[]>('/symbols')
      .then(setSymbols)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { reload() }, [reload])

  // Load available profiles
  useEffect(() => {
    apiFetch<ProfileInfo[]>('/profiles')
      .then(setProfiles)
      .catch(() => { /* profiles endpoint may not be available */ })
  }, [])

  // Load per-symbol profile assignments after symbols are loaded
  useEffect(() => {
    if (symbols.length === 0 || profiles.length === 0) return
    Promise.all(
      symbols.map(s =>
        apiFetch<SymbolProfileData>(`/profiles/${encodeURIComponent(s.symbol)}`)
          .then(data => ({ symbol: s.symbol, profile: data.profile }))
          .catch(() => ({ symbol: s.symbol, profile: '' }))
      )
    ).then(results => {
      const map: Record<string, string> = {}
      results.forEach(r => { map[r.symbol] = r.profile })
      setSymbolProfiles(map)
    })
  }, [symbols, profiles])

  const changeProfile = useCallback(async (symbol: string, profile: string) => {
    setProfileUpdating(symbol)
    try {
      await putJSON(`/profiles/${encodeURIComponent(symbol)}`, { profile })
      setSymbolProfiles(prev => ({ ...prev, [symbol]: profile }))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('unknown_error'))
    } finally {
      setProfileUpdating(null)
    }
  }, [t])

  // Debounced symbol validation against external APIs
  useEffect(() => {
    const sym = newSymbol.trim()
    if (!sym) {
      setValidateStatus('idle')
      setValidatedName('')
      return
    }
    if (newType === 'forex') {
      setNewExchange('FX')
      setValidatedName(isForexSymbol(sym) ? `${sym.slice(0, 3)}/${sym.slice(3)}` : '')
      setValidateStatus(isForexSymbol(sym) ? 'found' : 'not_found')
      return
    }
    setValidateStatus('loading')
    setNewExchange('')
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const result = await apiFetch<{ found: boolean; type?: string; exchange?: string; name?: string }>(
          `/symbols/validate?symbol=${encodeURIComponent(sym)}`, { signal: controller.signal }
        )
        if (controller.signal.aborted) return
        if (result.found && result.type && result.exchange) {
          setNewType(result.type as 'crypto' | 'stock')
          setNewExchange(result.exchange)
          setValidatedName(result.name ?? '')
          setValidateStatus('found')
        } else {
          setValidateStatus('not_found')
          setValidatedName('')
        }
      } catch {
        if (controller.signal.aborted) return
        setValidateStatus('error')
        setValidatedName('')
      }
    }, 600)
    return () => { clearTimeout(timer); controller.abort() }
  }, [newSymbol, newType])

  const addPreset = useCallback(async (preset: keyof typeof FX_PRESETS) => {
    setPresetBusy(true)
    setError('')
    try {
      for (const symbol of FX_PRESETS[preset]) {
        const existing = symbols.find(item => item.symbol === symbol)
        if (existing?.enabled) continue
        if (existing) { await putJSON(`/symbols/${encodeURIComponent(symbol)}`, { enabled: true }); continue }
        await apiFetch<null>('/symbols', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol, type: 'forex', exchange: 'FX' }) })
      }
      reload()
    } catch (e) { setError(e instanceof Error ? e.message : t('unknown_error')); reload() }
    finally { setPresetBusy(false) }
  }, [symbols, reload, t])

  const toggle = useCallback(async (sym: SymbolItem, enabled: boolean) => {
    try {
      await putJSON(`/symbols/${encodeURIComponent(sym.symbol)}`, { enabled })
      setSymbols((prev) => prev.map((s) => (s.symbol === sym.symbol ? { ...s, enabled } : s)))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('unknown_error'))
    }
  }, [t])

  const remove = useCallback(async (sym: SymbolItem) => {
    if (!confirm(t('confirm_delete', { symbol: sym.symbol }))) return
    try {
      await apiFetch<null>(`/symbols/${encodeURIComponent(sym.symbol)}`, { method: 'DELETE' })
      setSymbols((prev) => prev.filter((s) => s.symbol !== sym.symbol))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('delete_failed'))
    }
  }, [t])

  const add = useCallback(async () => {
    if (!newSymbol.trim() || adding || validateStatus !== 'found' || !newExchange.trim()) return
    if (symbols.some(item => item.symbol.toUpperCase() === newSymbol.trim().toUpperCase())) { setError(t('symbolFlow.duplicate')); return }
    setError('')
    setAdding(true)
    try {
      await apiFetch<null>('/symbols', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: newSymbol.trim().toUpperCase(), type: newType, exchange: newExchange.trim() }),
      })
      setAddedSymbol(newSymbol.trim().toUpperCase())
      setNewSymbol('')
      setNewExchange('')
      setValidateStatus('idle')
      setValidatedName('')
      reload()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('add_failed'))
    } finally {
      setAdding(false)
    }
  }, [newSymbol, newType, newExchange, reload, t, adding, validateStatus, symbols])

  if (loading) return <p className="loading">{t('loading')}</p>
  return (
    <>
      <p className="section-title">{t('symbol_management')}</p>
      {error && <p role="alert" className="error-msg">{error}</p>}
      {addedSymbol && <div>
        <p role="status">{t('symbolFlow.registered', { symbol: addedSymbol })}</p>
        <MarketDataStatus data={addedData} symbol={addedSymbol} timeframe="1H" onRetry={() => setDataRevision(n => n + 1)} onManage={() => setAddedSymbol('')} />
        <button onClick={() => { setSymbol(addedSymbol); navigate('chart') }}>{t('chart')}</button>
      </div>}
      {markets.length > 1 && (
        <div className="tab-group" style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
          {markets.map(m => (
            <button
              key={m}
              className={`tab-btn${marketFilter === m ? ' active' : ''}`}
              onClick={() => setMarketFilter(m)}
            >
              {m === 'all' ? t('all') : m}
              {marketCounts[m] !== undefined && (
                <span style={{ marginLeft: 4, opacity: 0.6, fontSize: '0.8em' }}>({marketCounts[m]})</span>
              )}
            </button>
          ))}
        </div>
      )}
      {filteredSymbols.map((sym) => (
        <div key={sym.symbol}>
          <div className="item">
            <div>
              <div className="item-name">
                <span className={`badge badge-${sym.type}`}>{sym.type}</span>
                {sym.symbol}
              </div>
              <div className="item-meta">{sym.exchange}</div>
              <MetalSourceNote symbol={sym.symbol} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {profiles.length > 0 && (
                <select
                  className="chart-select"
                  style={{ fontSize: '0.8rem', padding: '2px 6px', minWidth: 120 }}
                  value={symbolProfiles[sym.symbol] ?? ''}
                  onChange={(e) => changeProfile(sym.symbol, e.target.value)}
                  disabled={profileUpdating === sym.symbol}
                  title={t('profile')}
                >
                  {profiles.map(p => (
                    <option key={p.name} value={p.name}>{t(`profile_${p.name}`, p.name)}</option>
                  ))}
                </select>
              )}
              <Toggle checked={sym.enabled} onChange={(v) => toggle(sym, v)} />
              <button
                onClick={() => setExpandedSymbol(prev => prev === sym.symbol ? null : sym.symbol)}
                style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--muted)', fontSize: '1rem', padding: '0 4px' }}
                title={t('messageTemplate.expand')}
                aria-expanded={expandedSymbol === sym.symbol}
                aria-label={expandedSymbol === sym.symbol ? t('messageTemplate.collapse') : t('messageTemplate.expand')}
              >
                {expandedSymbol === sym.symbol ? '▼' : '▶'}
              </button>
              <button className="remove-btn" onClick={() => remove(sym)} title={t('delete')}>✕</button>
            </div>
          </div>
          {expandedSymbol === sym.symbol && (() => {
            const profileName = symbolProfiles[sym.symbol] ?? ''
            const profileObj = profiles.find(p => p.name === profileName)
            return (
              <div style={{ padding: '8px 16px 16px' }}>
                {profileObj && <SymbolOverrideEditor symbol={sym.symbol} symbolType={sym.type} profile={profileObj} />}
                <SymbolMessageTemplateEditor key={sym.symbol} symbol={sym.symbol} />
              </div>
            )
          })()}
        </div>
      ))}
      {filteredSymbols.length === 0 && <p className="loading">{t('no_symbols')}</p>}

      <section className="forex-presets" aria-label={t('forex.presets')}>
        <p className="section-title">{t('forex.presets')}</p>
        <div className="tab-group">
          <button className="tab-btn" disabled={presetBusy} onClick={() => addPreset('majors')}>{t('forex.majors')}</button>
          <button className="tab-btn" disabled={presetBusy} onClick={() => addPreset('majorsGold')}>{t('forex.majorsGold')}</button>
          <button className="tab-btn" disabled={presetBusy} onClick={() => addPreset('all28')}>{t('forex.all28')}</button>
        </div>
        <p className="item-meta">{t('forex.all28Hint')}</p>
      </section>

      <p className="section-title" style={{ marginTop: 24 }}>{t('add_symbol')}</p>
      <div className="add-symbol-form">
        <select
          className="chart-select"
          value={newType}
          disabled={adding || validateStatus === 'found'}
          onChange={(e) => setNewType(e.target.value as 'crypto' | 'stock' | 'forex')}
        >
          <option value="stock">{t('stock')}</option>
          <option value="crypto">{t('crypto')}</option>
          <option value="forex">{t('forex.type')}</option>
        </select>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}>
          <input
            className="symbol-input"
            style={{ width: '100%' }}
            placeholder={t('symbol_placeholder_nvda')}
            value={newSymbol}
            onChange={(e) => { setValidateStatus('idle'); setNewSymbol(e.target.value.toUpperCase()) }}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
          {validateStatus === 'loading' && (
            <span className="item-meta" style={{ color: 'var(--muted)' }}>{t('validating')}</span>
          )}
          {validateStatus === 'found' && validatedName && (
            <span className="item-meta" style={{ color: 'var(--safe)' }}>✓ {validatedName}</span>
          )}
          {validateStatus === 'not_found' && (
            <span role="status" className="item-meta">{t('symbolFlow.notFound')}</span>
          )}
          {validateStatus === 'error' && <span role="alert">{t('symbolFlow.validationError')}</span>}
        </div>
        {newType === 'crypto' || newType === 'forex' ? (
          <input
            className="symbol-input"
            value={newType === 'forex' ? 'FX' : 'binance'}
            readOnly
            style={{ opacity: 0.5, cursor: 'default' }}
          />
        ) : (
          <input
            className="symbol-input"
            placeholder={t('exchange_placeholder')}
            value={newExchange}
            readOnly={validateStatus === 'found'}
            onChange={(e) => setNewExchange(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
        )}
        <button className="run-btn" onClick={add} disabled={adding || validateStatus !== 'found' || !newSymbol.trim() || !newExchange.trim()}>
          {adding ? '...' : t('add')}
        </button>
      </div>
      <p className="item-meta" style={{ marginTop: 8 }}>
        {t('symbolFlow.runtimeHelp')}
      </p>
    </>
  )
}

function RulesTab() {
  const { t } = useTranslation()
  const [rules, setRules] = useState<RuleItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    apiFetch<RuleItem[]>('/rules')
      .then(setRules)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  const toggle = useCallback(async (rule: RuleItem, enabled: boolean) => {
    try {
      await putJSON(`/rules/${encodeURIComponent(rule.name)}`, { enabled })
      setRules((prev) => prev.map((r) => (r.name === rule.name ? { ...r, enabled } : r)))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('unknown_error'))
    }
  }, [t])

  if (loading) return <p className="loading">{t('loading')}</p>
  if (error) return <p className="error-msg">{t('error')}: {error}</p>

  const grouped = rules.reduce<Record<string, RuleItem[]>>((acc, r) => {
    ;(acc[r.methodology] ??= []).push(r)
    return acc
  }, {})

  return (
    <>
      {Object.entries(grouped).map(([method, items]) => (
        <div key={method}>
          <p className="section-title">{method.replace('_', ' ')}</p>
          {items.map((rule) => (
            <div key={rule.name} className="item">
              <div>
                <div className="item-name">
                  <span className={`badge badge-${rule.methodology}`}>{rule.methodology}</span>
                  {rule.name}
                </div>
                {RULE_DESC_KEYS[rule.name] && (
                  <div className="item-meta">{t(RULE_DESC_KEYS[rule.name])}</div>
                )}
              </div>
              <Toggle checked={rule.enabled} onChange={(v) => toggle(rule, v)} />
            </div>
          ))}
        </div>
      ))}
      {rules.length === 0 && <p className="loading">{t('no_rules')}</p>}
    </>
  )
}

function fmtUptime(sec: number | undefined): string {
  if (!sec || isNaN(sec)) return i18n.t('calculating')
  if (sec < 60) return i18n.t('uptime_seconds', { n: sec })
  if (sec < 3600) return i18n.t('uptime_minutes', { n: Math.floor(sec / 60) })
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return i18n.t('uptime_hours_minutes', { h, m })
}

function fmtRelTime(unix: number): string {
  if (!unix) return i18n.t('no_signals')
  const diff = Math.floor(Date.now() / 1000 - unix)
  if (diff < 60) return i18n.t('seconds_ago', { n: diff })
  if (diff < 3600) return i18n.t('minutes_ago', { n: Math.floor(diff / 60) })
  if (diff < 86400) return i18n.t('hours_ago', { n: Math.floor(diff / 3600) })
  return i18n.t('days_ago', { n: Math.floor(diff / 86400) })
}

function vixStatusLabel(vix: number, t: (k: string) => string): { label: string; color: string } {
  if (vix < 15) return { label: t('vix_low'), color: 'var(--safe)' }
  if (vix <= 25) return { label: t('vix_normal'), color: 'var(--text)' }
  if (vix <= 35) return { label: t('vix_elevated'), color: 'var(--warning)' }
  return { label: t('vix_high'), color: 'var(--danger)' }
}

function StatusTab() {
  const { t } = useTranslation()
  const { symbol, timeframe, navigate } = useWorkspace()
  const [dataRevision, setDataRevision] = useState(0)
  const marketData = useMarketData(symbol, timeframe, dataRevision)
  const [status, setStatus] = useState<StatusData | null>(null)
  const [vix, setVix] = useState<VIXData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [tick, setTick] = useState(0)

  useEffect(() => {
    Promise.all([
      apiFetch<StatusData>('/status'),
      apiFetch<VIXData>('/vix/current').catch(() => null),
    ])
      .then(([s, v]) => {
        setStatus(s)
        if (v) setVix(v)
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  // Refresh uptime and last-signal display every 30s.
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])
  void tick // used to trigger re-render

  if (loading) return <p className="loading">{t('loading')}</p>
  if (error) return <p className="error-msg">{t('error')}: {error}</p>
  if (!status) return null

  return (
    <>
      <div className="status-banner">
        <span className="status-dot" />
        <span>{t('pipeline_running')}</span>
        <span className="status-uptime">{t('uptime_label', { time: fmtUptime(status.uptime_sec) })}</span>
      </div>

      <MarketDataStatus data={marketData} symbol={symbol} timeframe={timeframe} onRetry={() => setDataRevision(n => n + 1)} onManage={() => navigate('symbols')} />

      {vix && vix.available && (() => {
        const { label, color } = vixStatusLabel(vix.current, t)
        const arrow = vix.trend === 'rising' ? '\u2191' : '\u2193'
        return (
          <>
            <p className="section-title">{t('market_volatility')}</p>
            <div className="status-grid">
              <div className="stat-card">
                <div className="stat-value" style={{ color }}>
                  {vix.current.toFixed(1)} {arrow}
                </div>
                <div className="stat-label">{t('vix_current')}</div>
              </div>
              <div className="stat-card">
                <div className="stat-value">{vix.avg_20d.toFixed(1)}</div>
                <div className="stat-label">{t('vix_average')}</div>
              </div>
              <div className="stat-card" style={{ gridColumn: 'span 2' }}>
                <div className="stat-value" style={{ color }}>{label}</div>
                <div className="stat-label">{t('status')}</div>
              </div>
              {vix.coiled && (
                <>
                  <div className="stat-card">
                    <div className="stat-value">{vix.coiled.realized_vol.toFixed(1)}</div>
                    <div className="stat-label">{t('realized_vol')}</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-value">{vix.coiled.ratio.toFixed(2)}</div>
                    <div className="stat-label">Ratio</div>
                  </div>
                  <div className="stat-card" style={{
                    gridColumn: 'span 2',
                    background: vix.coiled.is_coiled ? 'var(--warning-bg, rgba(255,193,7,0.12))' : undefined,
                  }}>
                    <div className="stat-value" style={{
                      color: vix.coiled.is_coiled ? 'var(--warning)' : 'var(--text)',
                    }}>
                      {vix.coiled.is_coiled ? t('coiled_status') : t('not_coiled')}
                    </div>
                    <div className="stat-label">{t('coiled_market')}</div>
                  </div>
                </>
              )}
            </div>
          </>
        )
      })()}

      <p className="section-title">{t('data_sources')}</p>
      <p className="market-data-note">{t('marketData.sourcesNote')}</p>
      <div className="source-list">
        {(status.data_sources ?? []).map((src) => (
          <div key={src} className="source-item">
            <span className="source-dot" aria-hidden="true">•</span>
            <span>{src}</span>
          </div>
        ))}
      </div>

      <p className="section-title">{t('analysis_status')}</p>
      <div className="status-grid">
        <div className="stat-card">
          <div className="stat-value">{status.symbols}</div>
          <div className="stat-label">{t('monitoring_symbols')}</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{status.rules}</div>
          <div className="stat-label">{t('active_rules')}</div>
        </div>
        <div className="stat-card" style={{ gridColumn: 'span 2' }}>
          <div className="stat-value" style={{ fontSize: '1.2rem' }}>
            {fmtRelTime(status.last_signal_unix)}
          </div>
          <div className="stat-label">{t('last_signal_detected')}</div>
        </div>
      </div>

      <p className="phase-info" style={{ marginTop: 16 }}>{status.phase}</p>
      <AlertDropsPanel symbol={symbol} refreshToken={tick} />
    </>
  )
}

// ── Chart Tab ─────────────────────────────────────────────────────────────────

const TFS = ['1H', '4H', '1D', '1W'] as const
type TF = Timeframe

const isSessionContextSignal = (signal: SignalBar) =>
  signal.timeframe === 'ALL' && signal.direction === 'NEUTRAL' && signal.rule === 'ict_kill_zone'

const PHASE_COLORS: Record<string, string> = {
  accumulation: '#5B9279',
  markup:       '#8FCB9B',
  distribution: '#B47B4A',
  markdown:     '#8F8073',
  ranging:      '#5A5A5A',
}

const PHASE_LABELS: Record<string, string> = {
  accumulation: 'Accumulation',
  markup:       'Markup ↑',
  distribution: 'Distribution',
  markdown:     'Markdown ↓',
  ranging:      'Ranging',
}

export function ChartTab({ uiMode }: { uiMode: UIMode }) {
  const { t } = useTranslation()
  const { symbol, setSymbol, timeframe: tf, setTimeframe: setTf, navigate } = useWorkspace()
  const [symbols, setSymbols] = useState<SymbolItem[]>([])
  const selectedIsForex = symbols.some(item => item.symbol === symbol && item.type === 'forex')
  useForexTimeframe(symbol, tf, setTf, symbols)
  const [marketFilter, setMarketFilter] = useState('all')
  const [sessionsEnabled, setSessionsEnabled] = useState(() => localStorage.getItem('chartnagari_fx_sessions') !== 'false')
  const [chartReady, setChartReady] = useState(0)
  const [error, setError] = useState('')
  const [signalLoading, setSignalLoading] = useState(false)
  const [signalError, setSignalError] = useState('')
  const [signals, setSignals] = useState<SignalBar[]>([])
  const [enabledCategories, setEnabledCategories] = useState<Set<string>>(loadSignalFilter)
  const [wyckoffEnabled, setWyckoffEnabled] = useState(false)
  const [wyckoffData, setWyckoffData] = useState<WyckoffAnalysis | null>(null)
  const [wyckoffStatus, setWyckoffStatus] = useState('')
  const [vixStatus, setVixStatus] = useState('')
  const [enabledOverlays, setEnabledOverlays] = useState<Set<OverlayType>>(() => uiMode === 'expert' ? loadOverlayToggles() : new Set())
  useEffect(() => {
    setEnabledOverlays(uiMode === 'expert' ? loadOverlayToggles() : new Set())
    if (uiMode === 'beginner') setWyckoffEnabled(false)
  }, [uiMode])
  const [overrideModalOpen, setOverrideModalOpen] = useState(false)
  const [profilesForChart, setProfilesForChart] = useState<ProfileInfo[]>([])
  const [selectedSignal, setSelectedSignal] = useState(0)
  const [reload, setReload] = useState(0)
  const marketData = useMarketData(symbol, tf, reload)
  const chartSignals = useMemo(
    () => signals.filter(s => s.timeframe === tf || isSessionContextSignal(s)),
    [signals, tf],
  )
  const patterns = useMemo(() => chartPatterns(marketData.bars), [marketData.bars])
  const zonesEnabled = enabledOverlays.has('zones')
  const loading = marketData.phase === 'loading'
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volRef = useRef<ISeriesApi<'Histogram'> | null>(null)
  const vixSeriesRef = useRef<ISeriesApi<'Line'> | null>(null)
  const swingHighLineRef = useRef<ReturnType<ISeriesApi<'Candlestick'>['createPriceLine']> | null>(null)
  const swingLowLineRef = useRef<ReturnType<ISeriesApi<'Candlestick'>['createPriceLine']> | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const markersPluginRef = useRef<any>(null)
  type PriceLineRef = ReturnType<ISeriesApi<'Candlestick'>['createPriceLine']>
  const overlayLinesRef = useRef<PriceLineRef[]>([])

  // Load enabled symbols for the selector
  useEffect(() => {
    let cancelled = false
    apiFetch<SymbolItem[]>('/symbols').then((items) => {
      if (cancelled) return
      const enabled = items.filter((i) => i.enabled)
      setSymbols(enabled)
      if (!symbol && enabled.length > 0) setSymbol(enabled[0].symbol)
      if (!symbol) setError('')
    }).catch((e: Error) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [reload])

  useEffect(() => {
    apiFetch<ProfileInfo[]>('/profiles').then(setProfilesForChart).catch(() => {})
  }, [])

  const markets = useMemo(() => {
    const seen = new Set<string>()
    symbols.forEach(s => {
      if (s.type === 'crypto' || s.type === 'forex') seen.add(s.type)
      else if (s.exchange) seen.add(s.exchange.toUpperCase())
    })
    return ['all', ...Array.from(seen).sort()]
  }, [symbols])

  const marketCounts = useMemo(() => {
    const counts: Record<string, number> = { all: symbols.length }
    symbols.forEach(s => {
      if (s.type === 'crypto' || s.type === 'forex') counts[s.type] = (counts[s.type] ?? 0) + 1
      else if (s.exchange) {
        const key = s.exchange.toUpperCase()
        counts[key] = (counts[key] ?? 0) + 1
      }
    })
    return counts
  }, [symbols])

  const filteredSymbols = useMemo(() => {
    if (marketFilter === 'all') return symbols
    if (marketFilter === 'crypto') return symbols.filter(s => s.type === 'crypto')
    if (marketFilter === 'forex') return symbols.filter(s => s.type === 'forex')
    return symbols.filter(s => s.type === 'stock' && s.exchange.toUpperCase() === marketFilter)
  }, [symbols, marketFilter])

  // Create the chart instance once on mount
  useEffect(() => {
    if (!containerRef.current) return
    const chart = createChart(containerRef.current, {
      layout: {
        background: { color: '#12130F' },
        textColor: '#8F8073',
      },
      grid: {
        vertLines: { color: 'rgba(234,230,229,0.06)' },
        horzLines: { color: 'rgba(234,230,229,0.06)' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      width: containerRef.current.clientWidth,
      height: 480,
      timeScale: { borderColor: 'rgba(91,146,121,0.25)' },
      rightPriceScale: { borderColor: 'rgba(91,146,121,0.25)' },
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#8FCB9B',
      downColor: 'rgba(143,128,115,0.7)',
      borderUpColor: '#8FCB9B',
      borderDownColor: 'rgba(143,128,115,0.7)',
      wickUpColor: '#8FCB9B',
      wickDownColor: 'rgba(143,128,115,0.7)',
    })
    // Candlestick uses top 78% of chart, leaving bottom 22% for volume.
    series.priceScale().applyOptions({ scaleMargins: { top: 0.05, bottom: 0.22 } })

    const vol = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'vol',
    })
    chart.priceScale('vol').applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
      visible: false,
    })

    chartRef.current = chart
    setChartReady(v => v + 1)
    seriesRef.current = series
    volRef.current = vol

    const onResize = () => {
      if (containerRef.current) chart.applyOptions({ width: containerRef.current.clientWidth })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (markersPluginRef.current) {
        markersPluginRef.current.detach()
        markersPluginRef.current = null
      }
      overlayLinesRef.current = []
      vixSeriesRef.current = null
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
      volRef.current = null
    }
  }, [])

  // Price and signal requests have independent readiness and error states.
  useEffect(() => {
    if (!seriesRef.current) return
    const controller = new AbortController()
    setSelectedSignal(0)
    setSignalLoading(!!symbol)
    setSignalError('')
    // Detach old markers plugin before loading new data
    if (markersPluginRef.current) {
      markersPluginRef.current.detach()
      markersPluginRef.current = null
    }
    // Remove overlay price lines before loading new data
    for (const line of overlayLinesRef.current) {
      try { seriesRef.current.removePriceLine(line) } catch { /* already removed */ }
    }
    overlayLinesRef.current = []
    // Clear previous symbol's candles/volume/signals to avoid stale display during fetch
    seriesRef.current.setData([])
    volRef.current?.setData([])
    setSignals([])

    if (!symbol) return () => controller.abort()
    apiFetch<SignalBar[]>(`/signals?symbol=${encodeURIComponent(symbol)}&limit=50`, { signal: controller.signal })
      .then((sigs) => {
        if (!controller.signal.aborted) setSignals(sigs)
      })
      .catch((e: Error) => { if (!controller.signal.aborted) setSignalError(e.message) })
      .finally(() => { if (!controller.signal.aborted) setSignalLoading(false) })
    return () => controller.abort()
  }, [symbol, tf, reload])

  useEffect(() => {
    const bars = marketData.bars
    seriesRef.current?.applyOptions({ priceFormat: isForexSymbol(symbol) ? { type: 'price', precision: instrument(symbol).precision, minMove: 10 ** -instrument(symbol).precision } : { type: 'price', precision: 2, minMove: 0.01 } })
    seriesRef.current?.setData(bars.map(b => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })))
    volRef.current?.setData(bars.map(b => ({ time: b.time as UTCTimestamp, value: b.volume, color: b.close >= b.open ? 'rgba(143,203,155,0.35)' : 'rgba(143,128,115,0.35)' })))
    if (bars.length) {
      chartRef.current?.timeScale().fitContent()
      if (isForexSymbol(symbol) && visibleSession(tf) && bars.length > 80) chartRef.current?.timeScale().setVisibleLogicalRange({ from: bars.length - 80, to: bars.length - 1 })
    }
  }, [marketData.bars, symbol, tf])

  // Build filtered signal markers (shared between signal and wyckoff effects)
  const buildFilteredMarkers = useCallback(() => {
    const enabledRules = new Set<string>()
    for (const [cat, def] of Object.entries(SIGNAL_CATEGORIES)) {
      if (enabledCategories.has(cat)) {
        for (const r of def.rules) enabledRules.add(r)
      }
    }
    const bestByKey = new Map<string, SignalBar>()
    for (const s of signals) {
      if (s.timeframe !== tf) continue
      if (signalRange(s.time, marketData.bars, tf) !== 'inRange') continue
      if (s.direction === 'NEUTRAL') continue
      if (!enabledRules.has(s.rule)) continue
      const key = `${s.time}:${s.direction}`
      const prev = bestByKey.get(key)
      if (!prev || s.score > prev.score) {
        bestByKey.set(key, s)
      }
    }
    return Array.from(bestByKey.values()).map((s) => ({
      time: s.time as UTCTimestamp,
      position: s.direction === 'LONG' ? ('belowBar' as const) : ('aboveBar' as const),
      color: s.direction === 'LONG'
        ? `rgba(143,203,155,${scoreAlpha(s.score)})`
        : `rgba(143,128,115,${scoreAlpha(s.score)})`,
      shape: s.direction === 'LONG' ? ('arrowUp' as const) : ('arrowDown' as const),
      text: abbreviateRule(s.rule),
    }))
  }, [signals, enabledCategories, tf, marketData.bars])

  // Single unified marker effect: merges filtered signals + wyckoff events
  useEffect(() => {
    if (!seriesRef.current) return
    const signalMarkers = buildFilteredMarkers()
    const wyckoffMarkers = (wyckoffEnabled && wyckoffData?.events || [])
      .filter((e: WyckoffEvent) => e.type === 'spring' || e.type === 'upthrust')
      .map((e: WyckoffEvent) => ({
        time: e.time as UTCTimestamp,
        position: e.type === 'spring' ? ('belowBar' as const) : ('aboveBar' as const),
        color: e.type === 'spring' ? '#8FCB9B' : '#B47B4A',
        shape: 'circle' as const,
        text: e.type === 'spring' ? 'Sp' : 'Ut',
      }))
    const allMarkers = [...signalMarkers, ...wyckoffMarkers].sort((a, b) =>
      (a.time as number) - (b.time as number)
    )
    // Reuse existing plugin instance or create new one; setMarkers replaces all markers
    if (markersPluginRef.current) {
      markersPluginRef.current.setMarkers(allMarkers)
    } else {
      markersPluginRef.current = createSeriesMarkers(seriesRef.current, allMarkers)
    }
  }, [signals, enabledCategories, buildFilteredMarkers, wyckoffEnabled, wyckoffData])

  // Remove Wyckoff overlays when disabled or symbol/tf changes
  useEffect(() => {
    if (!seriesRef.current) return
    if (swingHighLineRef.current) {
      seriesRef.current.removePriceLine(swingHighLineRef.current)
      swingHighLineRef.current = null
    }
    if (swingLowLineRef.current) {
      seriesRef.current.removePriceLine(swingLowLineRef.current)
      swingLowLineRef.current = null
    }
    if (!wyckoffEnabled && !zonesEnabled) {
      setWyckoffData(null)
      return
    }
    if (!symbol) return
    // Clear stale phase badge/events while fetching the new symbol's Wyckoff analysis
    setWyckoffData(null)
    setWyckoffStatus('loading')

    const controller = new AbortController()
    apiFetch<WyckoffAnalysis>(`/wyckoff/${encodeURIComponent(symbol)}/${tf}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return
        setWyckoffData(data)
        setWyckoffStatus('ready')
        if (!seriesRef.current) return
        if (wyckoffEnabled && data.swing_high > 0) {
          swingHighLineRef.current = seriesRef.current.createPriceLine({
            price: data.swing_high,
            color: 'rgba(143,203,155,0.7)',
            lineWidth: 1,
            lineStyle: 2, // dashed
            axisLabelVisible: true,
            title: 'Swing H',
          })
        }
        if (wyckoffEnabled && data.swing_low > 0) {
          swingLowLineRef.current = seriesRef.current.createPriceLine({
            price: data.swing_low,
            color: 'rgba(143,128,115,0.7)',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: 'Swing L',
          })
        }
        // Markers are rendered by the unified marker effect above via wyckoffData state
      })
      .catch(() => { if (!controller.signal.aborted) setWyckoffStatus('error') })
    return () => controller.abort()
  }, [wyckoffEnabled, zonesEnabled, symbol, tf, reload])

  // Selected-candle FVG / OB ranges and independently loaded Wyckoff phase zones.
  useEffect(() => {
    if (!seriesRef.current) return

    // Remove previous overlay lines
    for (const line of overlayLinesRef.current) {
      try { seriesRef.current.removePriceLine(line) } catch { /* already removed */ }
    }
    overlayLinesRef.current = []

    const lines: PriceLineRef[] = []

    // Time-bounded formation ranges from this chart, independent of saved signals.
    const chart = chartRef.current
    const patternSeries: ISeriesApi<'Line'>[] = []
    if (chart) for (const p of patterns) {
      if (!enabledOverlays.has(p.kind)) continue
      for (const price of [p.low, p.high]) {
        const line = chart.addSeries(LineSeries, {
          color: p.kind === 'fvg' ? '#63C5DA' : '#E6AB62',
          lineWidth: 2, lineStyle: p.direction === 'bull' ? 0 : 2,
          priceLineVisible: false, lastValueVisible: true,
          crosshairMarkerVisible: false,
          title: `${p.kind.toUpperCase()} ${p.direction === 'bull' ? '↑' : '↓'}`,
        })
        line.setData([{ time: p.from as UTCTimestamp, value: price }, { time: p.to as UTCTimestamp, value: price }])
        patternSeries.push(line)
      }
    }

    // Wyckoff phase zone overlays
    if (enabledOverlays.has('zones') && wyckoffData?.phase_zones) {
      const phaseColors: Record<string, string> = {
        accumulation: 'rgba(34,197,94,0.7)',
        markup:       'rgba(143,203,155,0.7)',
        distribution: 'rgba(245,158,11,0.7)',
        markdown:     'rgba(239,68,68,0.7)',
      }
      for (const zone of wyckoffData.phase_zones) {
        const color = phaseColors[zone.phase] ?? 'rgba(143,128,115,0.1)'
        lines.push(seriesRef.current.createPriceLine({
          price: zone.price_low,
          color,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: false,
          title: zone.phase.slice(0, 3).toUpperCase(),
        }))
        lines.push(seriesRef.current.createPriceLine({
          price: zone.price_high,
          color,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: false,
          title: '',
        }))
      }
    }

    overlayLinesRef.current = lines
    return () => {
      if (chartRef.current === chart) for (const line of patternSeries) chart?.removeSeries(line)
    }
  }, [patterns, enabledOverlays, wyckoffData])

  // VIX overlay: load and display as a separate line series on chart bottom 20%
  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return

    // Remove existing VIX series whenever toggled off or dependencies change
    if (vixSeriesRef.current) {
      try { chart.removeSeries(vixSeriesRef.current) } catch { /* already removed */ }
      vixSeriesRef.current = null
    }

    if (!enabledOverlays.has('vix')) return
    setVixStatus('loading')

    const controller = new AbortController()
    apiFetch<OHLCVBar[]>(`/ohlcv/${encodeURIComponent('^VIX')}/1D?limit=200`, { signal: controller.signal })
      .then((bars) => {
        if (controller.signal.aborted || !chartRef.current || !enabledOverlays.has('vix')) return
        setVixStatus(bars.length ? 'ready' : 'empty')
        if (!bars.length) return
        const vixSeries = chartRef.current.addSeries(LineSeries, {
          color: '#94a3b8',
          lineWidth: 1,
          priceScaleId: 'vix',
          priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
        })
        chartRef.current.priceScale('vix').applyOptions({
          scaleMargins: { top: 0.8, bottom: 0.0 },
          borderVisible: false,
        })
        vixSeries.setData(
          bars.map((b) => ({
            time: b.time as UTCTimestamp,
            value: b.close,
          }))
        )
        vixSeriesRef.current = vixSeries
      })
      .catch(() => { if (!controller.signal.aborted) setVixStatus('error') })
    return () => controller.abort()
  }, [enabledOverlays, symbol, tf, reload])

  return (
    <>
      <div className="chart-controls">
        {markets.length > 1 && (
          <div className="tab-group" style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
            {markets.map(m => (
              <button
                key={m}
                className={`tab-btn${marketFilter === m ? ' active' : ''}`}
                onClick={() => setMarketFilter(m)}
              >
                {m === 'all' ? t('all') : m}
                {marketCounts[m] !== undefined && (
                  <span style={{ marginLeft: 4, opacity: 0.6, fontSize: '0.8em' }}>({marketCounts[m]})</span>
                )}
              </button>
            ))}
          </div>
        )}
        <select
          className="chart-select"
          aria-label={t('symbol_col')}
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
        >
          {filteredSymbols.length === 0 && <option value="">{t('no_symbols_chart')}</option>}
          {symbol && !filteredSymbols.some(i => i.symbol === symbol) && <option value={symbol}>{symbol}</option>}
          {filteredSymbols.map((i) => (
            <option key={i.symbol} value={i.symbol}>
              {i.symbol}
            </option>
          ))}
        </select>
        <button
          onClick={() => setOverrideModalOpen(true)}
          disabled={!symbol || profilesForChart.length === 0}
          title="Alert override"
          aria-label="Open alert override settings"
          style={{
            background: 'transparent',
            border: '1px solid rgba(91,146,121,0.3)',
            borderRadius: 4,
            padding: '2px 8px',
            cursor: 'pointer',
            color: 'var(--muted)',
            marginLeft: 4,
          }}
        >⚙</button>
        <Forex15MCollection visible={selectedIsForex && tf === '15M'} onEnabled={() => setReload(n => n + 1)} />
        <div className="tf-group">
          {(selectedIsForex ? ['15M', ...TFS] as const : TFS).map((t) => (
            <button
              key={t}
              className={`tf-btn${tf === t ? ' active' : ''}`}
              onClick={() => setTf(t)}
            >
              {t}
            </button>
          ))}
        </div>
        <button className={`tf-btn${sessionsEnabled ? ' active' : ''}`} aria-pressed={sessionsEnabled} onClick={() => setSessionsEnabled(v => { localStorage.setItem('chartnagari_fx_sessions', String(!v)); return !v })}>{t('forex.sessions')}</button>
        {uiMode === 'expert' && (
          <div className="chart-overlays">
            <button
              className={`tf-btn${wyckoffEnabled ? ' active' : ''}`}
              aria-pressed={wyckoffEnabled}
              onClick={() => setWyckoffEnabled((v) => !v)}
              title="Toggle Wyckoff phase overlay (swing levels + spring/upthrust markers)"
              style={{ marginLeft: 8, fontSize: '0.78rem', letterSpacing: '0.02em' }}
            >
              W.Phase
            </button>
            <span style={{ width: 1, height: 16, background: 'var(--muted)', opacity: 0.2, margin: '0 4px' }} />
            {Object.entries(SIGNAL_CATEGORIES).map(([cat, def]) => (
              <button
                key={cat}
                className={`tf-btn${enabledCategories.has(cat) ? ' active' : ''}`}
                aria-pressed={enabledCategories.has(cat)}
                onClick={() => {
                  setEnabledCategories(prev => {
                    const next = new Set(prev)
                    if (next.has(cat)) next.delete(cat)
                    else next.add(cat)
                    saveSignalFilter(next)
                    return next
                  })
                }}
                style={{ fontSize: '0.72rem', letterSpacing: '0.02em' }}
                title={`${def.rules.map(r => RULE_ABBR[r] ?? r).join(', ')}`}
              >
                {def.label}
              </button>
            ))}
            <span style={{ width: 1, height: 16, background: 'var(--muted)', opacity: 0.2, margin: '0 4px' }} />
            {(['fvg', 'ob', 'zones'] as OverlayType[]).map((ov) => (
              <button
                key={ov}
                className={`tf-btn${enabledOverlays.has(ov) ? ' active' : ''}`}
                aria-pressed={enabledOverlays.has(ov)}
                onClick={() => {
                  setEnabledOverlays(prev => {
                    const next = new Set(prev)
                    if (next.has(ov)) next.delete(ov)
                    else next.add(ov)
                    saveOverlayToggles(next)
                    return next
                  })
                }}
                style={{ fontSize: '0.72rem', letterSpacing: '0.02em' }}
                title={ov === 'fvg' ? 'Fair Value Gap zone overlay' : ov === 'ob' ? 'Order Block zone overlay' : 'Wyckoff phase zone overlay'}
              >
                {t(`overlay_${ov}`)}
              </button>
            ))}
            <button
              className={`tf-btn${enabledOverlays.has('vix') ? ' active' : ''}`}
              aria-pressed={enabledOverlays.has('vix')}
              onClick={() => {
                setEnabledOverlays(prev => {
                  const next = new Set(prev)
                  if (next.has('vix')) next.delete('vix')
                  else next.add('vix')
                  saveOverlayToggles(next)
                  return next
                })
              }}
              style={{ fontSize: '0.72rem', letterSpacing: '0.02em' }}
              title="VIX volatility index overlay"
            >
              {t('overlay_vix')}
            </button>
          </div>
        )}
      </div>
      {uiMode === 'expert' && <div className="item-meta" role="status" style={{ marginBottom: 12 }}>
        <p>{t('patternOverlay.filters')}</p>
        {(['fvg', 'ob'] as const).filter(kind => enabledOverlays.has(kind)).map(kind => <p key={kind}>
          {kind.toUpperCase()}: {marketData.phase === 'ready'
            ? t(patterns.some(p => p.kind === kind) ? 'patternOverlay.count' : 'patternOverlay.none', { count: patterns.filter(p => p.kind === kind).length })
            : t('patternOverlay.wait')}
        </p>)}
        {(enabledOverlays.has('fvg') || enabledOverlays.has('ob')) && <p>{t('patternOverlay.help')}</p>}
        {wyckoffEnabled && <p>W.Phase: {t(`patternOverlay.${wyckoffStatus || 'loading'}`)}</p>}
        {zonesEnabled && <p>Zones: {t(`patternOverlay.${wyckoffStatus === 'ready' ? (wyckoffData?.phase_zones?.length ? 'ready' : 'none') : wyckoffStatus || 'loading'}`)}</p>}
        {enabledOverlays.has('vix') && <p>VIX: {t(`patternOverlay.${vixStatus || 'loading'}`)}</p>}
      </div>}
      {wyckoffEnabled && wyckoffData && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
          <span
            style={{
              padding: '2px 10px',
              borderRadius: 4,
              fontSize: '0.78rem',
              fontWeight: 600,
              background: `${PHASE_COLORS[wyckoffData.phase] ?? '#5A5A5A'}22`,
              color: PHASE_COLORS[wyckoffData.phase] ?? '#8F8073',
              border: `1px solid ${PHASE_COLORS[wyckoffData.phase] ?? '#5A5A5A'}55`,
            }}
          >
            {PHASE_LABELS[wyckoffData.phase] ?? wyckoffData.phase}
          </span>
          {wyckoffData.events.filter((e) => e.type === 'spring' || e.type === 'upthrust').slice(-3).map((e, i) => (
            <span
              key={i}
              style={{
                padding: '2px 8px',
                borderRadius: 4,
                fontSize: '0.72rem',
                background: e.type === 'spring' ? 'rgba(143,203,155,0.1)' : 'rgba(180,123,74,0.1)',
                color: e.type === 'spring' ? '#8FCB9B' : '#B47B4A',
                border: `1px solid ${e.type === 'spring' ? '#8FCB9B' : '#B47B4A'}55`,
              }}
            >
              {e.type === 'spring' ? '↑ Spring' : '↓ Upthrust'}
            </span>
          ))}
        </div>
      )}
      <div className="chart-workspace">
        <section className="chart-surface" aria-label={t('chart')} aria-busy={loading}>
          <div className="surface-heading"><strong>{symbol || t('workspace.chooseSymbol')}{DEMO_STATIC && isForexSymbol(symbol) && <small className="demo-sample"> · {t('forex.demoSample')}</small>}</strong><span>{tf}</span></div>
          <MarketDataStatus data={marketData} symbol={symbol} timeframe={tf} onRetry={() => setReload(n => n + 1)} onManage={() => navigate('symbols')} />
          {error && <div className="state-message" role="alert"><p>{t('no_data_error', { error })}</p><button onClick={() => setReload(n => n + 1)}>{t('workspace.retry')}</button></div>}
          <div className="chart-overlay-container" style={{ visibility: marketData.phase === 'ready' ? 'visible' : 'hidden', height: marketData.phase === 'ready' ? undefined : 0 }}>
            <div ref={containerRef} className="chart-area" aria-hidden={marketData.phase !== 'ready'} />
            {chartReady > 0 && marketData.phase === 'ready' && <SessionOverlay symbol={symbol} timeframe={tf} bars={marketData.bars} chart={chartRef.current} series={seriesRef.current} enabled={sessionsEnabled} revision={reload} />}
          </div>
        </section>
        <aside className="signal-inspector" aria-label={t('workspace.signals')}>
          {isForexSymbol(symbol) && <StrengthMeter compact revision={reload} />}
          <DxyPanel symbol={symbol} revision={reload} />
          <SignalHistoryHeading />
          {signalLoading && <p className="state-message" role="status">{t('marketData.signalsLoading')}</p>}
          {signalError && <div className="state-message" role="alert"><p>{t('marketData.signalsError')}</p><button onClick={() => setReload(n => n + 1)}>{t('workspace.retry')}</button></div>}
          {!signalLoading && !signalError && marketData.phase === 'ready' && chartSignals.length === 0 && <p className="state-message">{t('workspace.noSignals')}</p>}
          <div className="signal-list">
            {chartSignals.map((s, index) => <button key={s.time + s.rule + s.direction} className={'signal-row' + (index === selectedSignal ? ' selected' : '')} aria-pressed={index === selectedSignal} onClick={() => setSelectedSignal(index)}>
              <span className={s.direction === 'LONG' ? 'dir-long' : s.direction === 'SHORT' ? 'dir-short' : ''}>{isSessionContextSignal(s) ? t('workspace.sessionContext') : s.direction}</span>
              <span>{readableRule(s.rule, i18n.language)}<small>{new Date(s.time * 1000).toLocaleString(i18n.language)}</small>{isSessionContextSignal(s) ? <small>{t('workspace.allTimeframes')}</small> : <SignalRangeBadge time={s.time} bars={marketData.bars} timeframe={tf} />}</span>
              <strong>{s.score.toFixed(1)}</strong>
            </button>)}
          </div>
          {(() => {
            const signal = chartSignals[selectedSignal]
            if (!signal) return null
            return <div className="signal-detail">
              <h2>{t('workspace.signalDetail')}</h2>
              {isSessionContextSignal(signal) && <p>{t('workspace.sessionContext')} · {t('workspace.allTimeframes')}</p>}
              <OriginalSignal message={signal.message_key && i18n.exists(signal.message_key) ? t(signal.message_key, {
                ...signal.message_params,
                session: signal.message_params?.session
                  ? t(`signal.ict.sessions.${signal.message_params.session}`, { defaultValue: signal.message_params.session })
                  : undefined,
              }) : signal.message || signal.rule} />
              {isForexSymbol(signal.symbol) && signal.entry_price != null && signal.entry_price > 0 && <div className="forex-signal-levels">
                <p>{t('entry_price')}: {formatPrice(signal.symbol, signal.entry_price)}</p>
                {signal.tp != null && signal.tp > 0 && <p>{t('tp')}: {formatPrice(signal.symbol, signal.tp)} ({formatPips(signal.tp_pips ?? Math.abs(pipDistance(signal.symbol, signal.entry_price, signal.tp)))} {t('forex.pips')})</p>}
                {signal.sl != null && signal.sl > 0 && <p>{t('sl')}: {formatPrice(signal.symbol, signal.sl)} ({formatPips(-(signal.sl_pips ?? Math.abs(pipDistance(signal.symbol, signal.entry_price, signal.sl))))} {t('forex.pips')})</p>}
              </div>}
              {isForexSymbol(signal.symbol) && <p><SourceNote source={signal} /></p>}
              {signal.volume_unconfirmed && <p className="forex-proxy">{t('forex.volumeUnconfirmed')}</p>}
              {signal.ai_interpretation && <><h3>{t('ai_interpretation')}</h3><p>{signal.ai_interpretation}</p></>}
            </div>
          })()}
          <div className="inspector-actions">
            <button disabled={!symbol} onClick={() => navigate('analysis')}>{t('workspace.analyzeSymbol')}</button>
            <button disabled={!symbol} onClick={() => navigate('backtest')}>{t('workspace.testSymbol')}</button>
            <button disabled={!symbol} onClick={() => navigate('price-alerts')}>{t('price_alerts')}</button>
          </div>
        </aside>
      </div>
      <ChartGuide mode={uiMode} />
      {overrideModalOpen && (() => {
        const profileObj = profilesForChart[0] ?? null
        if (!profileObj) return null
        return (
          <div
            onClick={() => setOverrideModalOpen(false)}
            role="presentation"
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.55)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 100,
            }}
          >
            <div
              onClick={e => e.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-label={`Alert override: ${symbol}`}
              style={{
                background: 'var(--bg)',
                border: '1px solid var(--mint)',
                borderRadius: 8,
                padding: 20,
                minWidth: 400,
                maxWidth: 600,
                maxHeight: '80vh',
                overflow: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <strong>{symbol}</strong>
                <button
                  onClick={() => setOverrideModalOpen(false)}
                  aria-label="Close"
                  style={{ background: 'transparent', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '1.2rem' }}
                >✕</button>
              </div>
              <SymbolOverrideEditor symbol={symbol} symbolType={symbols.find(item => item.symbol === symbol)?.type} profile={profileObj} />
            </div>
          </div>
        )
      })()}
    </>
  )
}

// ── Backtest Tab ──────────────────────────────────────────────────────────────

interface BacktestStats {
  win_rate: number
  avg_rr: number
  profit_factor: number
  max_drawdown: number
  sharpe: number
  total_return_pct: number
  max_consec_losses: number
  net_pips?: number
  avg_pips?: number
}

interface TradeOutcome {
  entry_time: string
  entry_price: number
  direction: string
  rule: string
  score: number
  tp: number
  sl: number
  exit_price: number
  exit_bars: number
  win: boolean
  pnl_pct: number
  pips?: number
  pnl_pips?: number
}

interface RegimeStats {
  regime: string
  trades: number
  win_rate: number
  avg_rr: number
  profit_factor: number
  total_return_pct: number
}

interface EquityPoint {
  time: number
  value: number
}

interface FilterStage {
  name: string
  signals_before: number
  signals_after: number
}

interface BacktestResult {
  symbol: string
  timeframe: string
  bars: number
  trades: number
  stats: BacktestStats
  outcomes: TradeOutcome[]
  regime_stats?: RegimeStats[]
  equity_curve?: EquityPoint[]
  filter_impact?: FilterStage[]
}

interface RuleStats {
  rule: string
  trades: number
  win_rate: number
  avg_rr: number
  profit_factor: number
  max_drawdown: number
  total_return_pct: number
}

function fmt2(n: number) { return n.toFixed(2) }
function fmtPct(n: number) { return (n >= 0 ? '+' : '') + n.toFixed(2) + '%' }

export function BacktestTab({ uiMode }: { uiMode: UIMode }) {
  const { t } = useTranslation()
  const ux = useUXCopy()
  const { symbol, setSymbol, timeframe: tf, setTimeframe: setTf } = useWorkspace()
  const [symbols, setSymbols] = useState<SymbolItem[]>([])
  const selectedIsForex = symbols.some(item => item.symbol === symbol && item.type === 'forex')
  useForexTimeframe(symbol, tf, setTf, symbols)
  const [marketFilter, setMarketFilter] = useState('all')
  const [rules, setRules] = useState<string[]>([])
  const [ruleFilter, setRuleFilter] = useState('')
  const [tpMult, setTpMult] = useState(2.0)
  const [slMult, setSlMult] = useState(1.0)
  const [preparationRevision, setPreparationRevision] = useState(0)
  const preparation = useBacktestPreparation(symbol, tf, preparationRevision)
  const canRun = preparation.data?.ready === true && Number.isFinite(tpMult) && Number.isFinite(slMult) && tpMult >= 0.5 && tpMult <= 10 && slMult >= 0.5 && slMult <= 10
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BacktestResult | null>(null)
  const [ruleStats, setRuleStats] = useState<RuleStats[] | null>(null)
  const [rulesLoading, setRulesLoading] = useState(false)
  const runController = useRef<AbortController | null>(null)
  useEffect(() => {
    setResult(null)
    setRuleStats(null)
    setError('')
    setLoading(false)
    setRulesLoading(false)
    return () => runController.current?.abort()
  }, [symbol, tf, ruleFilter, tpMult, slMult])
  const [selectedTrade, setSelectedTrade] = useState<number | null>(null)
  const btContainerRef = useRef<HTMLDivElement>(null)
  const btChartRef = useRef<IChartApi | null>(null)
  const btSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)

  useEffect(() => {
    apiFetch<SymbolItem[]>('/symbols').then((items) => {
      const enabled = items.filter((i) => i.enabled)
      setSymbols(enabled)
      if (!symbol && enabled.length > 0) setSymbol(enabled[0].symbol)
    }).catch((e: Error) => setError(e.message))

    apiFetch<RuleItem[]>('/rules').then((items) => {
      setRules(items.filter((r) => r.enabled).map((r) => r.name))
    }).catch(() => {/* silently ignore */})
  }, [])

  const btMarkets = useMemo(() => {
    const seen = new Set<string>()
    symbols.forEach(s => {
      if (s.type === 'crypto') seen.add('crypto')
      else if (s.exchange) seen.add(s.exchange.toUpperCase())
    })
    return ['all', ...Array.from(seen).sort()]
  }, [symbols])

  const btMarketCounts = useMemo(() => {
    const counts: Record<string, number> = { all: symbols.length }
    symbols.forEach(s => {
      if (s.type === 'crypto') counts['crypto'] = (counts['crypto'] ?? 0) + 1
      else if (s.exchange) {
        const key = s.exchange.toUpperCase()
        counts[key] = (counts[key] ?? 0) + 1
      }
    })
    return counts
  }, [symbols])

  const btFilteredSymbols = useMemo(() => {
    if (marketFilter === 'all') return symbols
    if (marketFilter === 'crypto') return symbols.filter(s => s.type === 'crypto')
    return symbols.filter(s => s.type === 'stock' && s.exchange.toUpperCase() === marketFilter)
  }, [symbols, marketFilter])

  const run = useCallback(async () => {
    if (!symbol || !canRun) return
    runController.current?.abort()
    const controller = new AbortController()
    runController.current = controller
    setLoading(true)
    setError('')
    setResult(null)
    try {
      const r = await apiFetch<BacktestResult>('/backtest', {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, timeframe: tf, rule: ruleFilter, tp_mult: tpMult, sl_mult: slMult }),
      })
      if (!controller.signal.aborted) setResult(r)
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : t('unknown_error'))
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [symbol, tf, ruleFilter, tpMult, slMult, t, canRun])

  const runPerRule = useCallback(async () => {
    if (!symbol || !canRun) return
    runController.current?.abort()
    const controller = new AbortController()
    runController.current = controller
    setError('')
    setRulesLoading(true)
    setRuleStats(null)
    try {
      const stats = await apiFetch<RuleStats[]>(
        `/backtest/rules?symbol=${encodeURIComponent(symbol)}&timeframe=${tf}&tp_mult=${tpMult}&sl_mult=${slMult}`, { signal: controller.signal }
      )
      if (!controller.signal.aborted) setRuleStats(stats)
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : t('unknown_error'))
    } finally {
      if (!controller.signal.aborted) setRulesLoading(false)
    }
  }, [symbol, tf, tpMult, slMult, t, canRun])

  // Create backtest chart once the result container is rendered
  useEffect(() => {
    if (!result || !btContainerRef.current) return

    // Destroy previous chart instance if result changed
    if (btChartRef.current) {
      btChartRef.current.remove()
      btChartRef.current = null
      btSeriesRef.current = null
    }

    const chart = createChart(btContainerRef.current, {
      layout: {
        background: { color: '#0E0F0C' },
        textColor: '#8F8073',
      },
      grid: {
        vertLines: { color: 'rgba(234,230,229,0.04)' },
        horzLines: { color: 'rgba(234,230,229,0.04)' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      width: btContainerRef.current.clientWidth,
      height: 320,
      timeScale: { borderColor: 'rgba(91,146,121,0.2)' },
      rightPriceScale: { borderColor: 'rgba(91,146,121,0.2)' },
    })

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#8FCB9B',
      downColor: 'rgba(143,128,115,0.6)',
      priceFormat: isForexSymbol(result.symbol) ? { type: 'price', precision: instrument(result.symbol).precision, minMove: 10 ** -instrument(result.symbol).precision } : { type: 'price', precision: 2, minMove: 0.01 },
      borderUpColor: '#8FCB9B',
      borderDownColor: 'rgba(143,128,115,0.6)',
      wickUpColor: '#8FCB9B',
      wickDownColor: 'rgba(143,128,115,0.6)',
    })
    series.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.08 } })

    btChartRef.current = chart
    btSeriesRef.current = series

    // Fetch OHLCV bars for the backtested symbol/tf
    apiFetch<OHLCVBar[]>(`/ohlcv/${encodeURIComponent(result.symbol)}/${result.timeframe}?limit=500`)
      .then((bars) => {
        series.setData(
          bars.map((b) => ({
            time: b.time as UTCTimestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          }))
        )

        // Build entry + exit markers from trade outcomes
        if (result.outcomes && result.outcomes.length > 0) {
          type MarkerItem = {
            time: UTCTimestamp
            position: 'belowBar' | 'aboveBar'
            color: string
            shape: 'arrowUp' | 'arrowDown' | 'circle'
            text: string
          }
          const markers: MarkerItem[] = []
          for (const o of result.outcomes) {
            const entryTimeSec = Math.floor(new Date(o.entry_time).getTime() / 1000) as UTCTimestamp
            // Entry marker
            markers.push({
              time: entryTimeSec,
              position: o.direction === 'LONG' ? 'belowBar' : 'aboveBar',
              color: o.direction === 'LONG' ? '#8FCB9B' : '#B47B4A',
              shape: o.direction === 'LONG' ? 'arrowUp' : 'arrowDown',
              text: o.win ? '✓' : '✗',
            })
            // Exit marker — approximate via exit_bars * tf seconds offset
            const tfSeconds: Record<string, number> = { '15M': 900, '1H': 3600, '4H': 14400, '1D': 86400, '1W': 604800 }
            const exitTimeSec = (entryTimeSec + o.exit_bars * (tfSeconds[result.timeframe] ?? 3600)) as UTCTimestamp
            markers.push({
              time: exitTimeSec,
              position: o.direction === 'LONG' ? 'aboveBar' : 'belowBar',
              color: o.win ? 'rgba(143,203,155,0.6)' : 'rgba(143,128,115,0.6)',
              shape: 'circle',
              text: '',
            })
          }
          markers.sort((a, b) => (a.time as number) - (b.time as number))
          createSeriesMarkers(series, markers)
        }

        // Fit chart to show all bars initially
        chart.timeScale().fitContent()
      })
      .catch(() => {/* silently ignore */})

    const onResize = () => {
      if (btContainerRef.current) chart.applyOptions({ width: btContainerRef.current.clientWidth })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      chart.remove()
      btChartRef.current = null
      btSeriesRef.current = null
    }
  }, [result]) // re-create chart whenever result changes

  // Scroll chart to selected trade when row is clicked
  useEffect(() => {
    if (selectedTrade === null || !result || !btChartRef.current) return
    const o = result.outcomes[selectedTrade]
    if (!o) return
    const entryTimeSec = Math.floor(new Date(o.entry_time).getTime() / 1000) as UTCTimestamp
    btChartRef.current.timeScale().scrollToPosition(0, false)
    btChartRef.current.timeScale().scrollToRealTime()
    // Set visible range to ±20 bars around the entry
    const tfSeconds: Record<string, number> = { '15M': 900, '1H': 3600, '4H': 14400, '1D': 86400, '1W': 604800 }
    const pad = 20 * (tfSeconds[tf] ?? 3600)
    btChartRef.current.timeScale().setVisibleRange({
      from: (entryTimeSec - pad) as UTCTimestamp,
      to: (entryTimeSec + pad) as UTCTimestamp,
    })
  }, [selectedTrade, result, tf])

  return (
    <>
      <p className="section-title">{t('backtest_settings')}</p>
      {btMarkets.length > 1 && (
        <div className="tab-group" style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
          {btMarkets.map(m => (
            <button
              key={m}
              className={`tab-btn${marketFilter === m ? ' active' : ''}`}
              onClick={() => setMarketFilter(m)}
            >
              {m === 'all' ? t('all') : m}
              {btMarketCounts[m] !== undefined && (
                <span style={{ marginLeft: 4, opacity: 0.6, fontSize: '0.8em' }}>({btMarketCounts[m]})</span>
              )}
            </button>
          ))}
        </div>
      )}
      <div className="backtest-controls">
        <select
          className="chart-select"
          aria-label={t('symbol_col')}
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
          disabled={loading}
        >
          {btFilteredSymbols.length === 0 && <option value="">{t('no_symbols_chart')}</option>}
          {symbol && !btFilteredSymbols.some(s => s.symbol === symbol) && <option value={symbol}>{symbol}</option>}
          {btFilteredSymbols.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol}</option>)}
        </select>

        <Forex15MCollection visible={selectedIsForex && tf === '15M'} onEnabled={() => setPreparationRevision(n => n + 1)} />
        <div className="tf-group">
          {(selectedIsForex ? ['15M', ...TFS] as const : TFS).map((t) => (
            <button
              key={t}
              className={`tf-btn${tf === t ? ' active' : ''}`}
              onClick={() => setTf(t)}
              disabled={loading}
            >
              {t}
            </button>
          ))}
        </div>

        <select
          className="chart-select"
          value={ruleFilter}
          aria-label={ux.strategy}
          onChange={(e) => setRuleFilter(e.target.value)}
          disabled={loading}
        >
          <option value="">{t('all_rules')}</option>
          {rules.map((r) => <option key={r} value={r}>{readableRule(r, i18n.language)}</option>)}
        </select>

        <details className="backtest-advanced" open={uiMode === 'expert'}><summary>{ux.advanced} · {ux.risk}</summary><div className="backtest-risk-fields">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="item-meta">TP×</span>
          <input
            aria-label={t('backtestPrep.tp')}
            className="symbol-input"
            type="number"
            step="0.5"
            min="0.5"
            max="10"
            value={tpMult}
            onChange={(e) => setTpMult(Number(e.target.value))}
            disabled={loading}
            style={{ width: 72 }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="item-meta">SL×</span>
          <input
            aria-label={t('backtestPrep.sl')}
            className="symbol-input"
            type="number"
            step="0.5"
            min="0.5"
            max="10"
            value={slMult}
            onChange={(e) => setSlMult(Number(e.target.value))}
            disabled={loading}
            style={{ width: 72 }}
          />
        </div>

        </div></details>
        <button className="run-btn" onClick={run} disabled={loading || rulesLoading || !canRun}>
          {loading ? t('calculating') : t('run')}
        </button>
        <button
          className="run-btn"
          onClick={runPerRule}
          disabled={rulesLoading || loading || !canRun}
          style={{ background: 'rgba(91,146,121,0.12)', color: 'var(--green)', border: '1px solid rgba(91,146,121,0.4)' }}
        >
          {rulesLoading ? t('analyzing_rules') : t('per_rule_analysis')}
        </button>
      </div>

      <BacktestPreparation data={preparation.data} error={preparation.error} symbol={symbol} expert={uiMode === 'expert'} onRetry={() => setPreparationRevision(n => n + 1)} />
      {error && <p role="alert" className="error-msg">{t('backtestPrep.runError')}: {error}</p>}

      {result && !loading && result.trades === 0 && <p role="status">{t('backtestPrep.noTrades')}</p>}
      {result && !loading && result.trades > 0 && (
        <>
          <p className="section-title">
            {t('backtest_result_summary', { symbol: result.symbol, timeframe: result.timeframe, bars: result.bars, trades: result.trades, tp: tpMult, sl: slMult })}
          </p>
          <MetalSourceNote symbol={result.symbol} />

          <div className="backtest-stats">
            {isForexSymbol(result.symbol) && <div className="stat-card"><div className="stat-value">{result.stats.net_pips == null ? '—' : formatPips(result.stats.net_pips)}</div><div className="stat-label">{t('forex.netPips')}</div></div>}
            {isForexSymbol(result.symbol) && <div className="stat-card"><div className="stat-value">{result.stats.avg_pips == null ? '—' : formatPips(result.stats.avg_pips)}</div><div className="stat-label">{t('forex.avgPips')}</div></div>}
            <div className="stat-card">
              <div className="stat-value" style={{ fontSize: '1.4rem' }}>
                {(result.stats.win_rate * 100).toFixed(1)}%
              </div>
              <div className="stat-label">{t('win_rate')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ fontSize: '1.4rem' }}>
                {fmt2(result.stats.avg_rr)}
              </div>
              <div className="stat-label">{t('avg_pnl_ratio')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ fontSize: '1.4rem' }}>
                {fmt2(result.stats.profit_factor)}
              </div>
              <div className="stat-label">{t('profit_factor')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ fontSize: '1.4rem', color: 'var(--muted)' }}>
                {(result.stats.max_drawdown * 100).toFixed(1)}%
              </div>
              <div className="stat-label">{t('max_drawdown')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ fontSize: '1.4rem' }}>
                {fmt2(result.stats.sharpe)}
              </div>
              <div className="stat-label">{t('sharpe_ratio')}</div>
            </div>
            <div className="stat-card">
              <div
                className="stat-value"
                style={{
                  fontSize: '1.4rem',
                  color: result.stats.total_return_pct >= 0 ? 'var(--mint)' : 'var(--muted)',
                }}
              >
                {fmtPct(result.stats.total_return_pct)}
              </div>
              <div className="stat-label">{t('total_return')}</div>
            </div>
          </div>

          {/* Trade chart */}
          <p className="section-title" style={{ marginTop: 24 }}>{t('trade_chart')}</p>
          <div
            ref={btContainerRef}
            style={{
              width: '100%',
              height: 320,
              borderRadius: 6,
              overflow: 'hidden',
              border: '1px solid rgba(91,146,121,0.15)',
              marginBottom: 8,
            }}
          />
          <p className="item-meta" style={{ marginBottom: 16 }}>{t('trade_chart_hint')}</p>

          {result.outcomes && result.outcomes.length > 0 && (
            <>
              <p className="section-title" style={{ marginTop: 8 }}>{t('trade_list')}</p>
              <div className="backtest-table-wrap">
                <table className="backtest-table">
                  <thead>
                    <tr>
                      <th>{t('entry_time')}</th>
                      <th>{t('direction')}</th>
                      <th>{t('rule')}</th>
                      <th>{t('entry_price')}</th>
                      <th>{t('exit_price')}</th>
                      <th>{t('bars')}</th>
                      <th>{t('return_pct')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.outcomes.map((o, i) => (
                      <tr
                        key={i}
                        className={o.win ? 'outcome-win' : 'outcome-loss'}
                        style={{ cursor: 'pointer', outline: selectedTrade === i ? '1px solid rgba(91,146,121,0.5)' : undefined }}
                        onClick={() => setSelectedTrade(i === selectedTrade ? null : i)}
                      >
                        <td>{new Date(o.entry_time).toLocaleDateString()}</td>
                        <td className={o.direction === 'LONG' ? 'dir-long' : 'dir-short'}>
                          {o.direction}
                        </td>
                        <td style={{ color: 'var(--muted)', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {o.rule}
                        </td>
                        <td>{formatPrice(result.symbol, o.entry_price)}</td>
                        <td>{formatPrice(result.symbol, o.exit_price)}</td>
                        <td>{o.exit_bars}</td>
                        <td className={o.win ? 'pnl-win' : 'pnl-loss'}>
                          {fmtPct(o.pnl_pct)}{isForexSymbol(result.symbol) && (o.pnl_pips ?? o.pips) != null && <small> · {formatPips(o.pnl_pips ?? o.pips!)} {t('forex.pips')}</small>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {uiMode === 'expert' && result.regime_stats && result.regime_stats.length > 0 && (
            <>
              <p className="section-title" style={{ marginTop: 24 }}>{t('regime_performance')}</p>
              <div className="backtest-table-wrap">
                <table className="backtest-table">
                  <thead>
                    <tr>
                      <th>{t('regime_performance')}</th>
                      <th>{t('regime_trades')}</th>
                      <th>{t('win_rate')}</th>
                      <th>{t('regime_avg_rr')}</th>
                      <th>{t('regime_pf')}</th>
                      <th>{t('regime_return')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.regime_stats.map((rs) => {
                      const regimeLabel = rs.regime === 'LOW_VOL' ? t('regime_low_vol')
                        : rs.regime === 'HIGH_VOL' ? t('regime_high_vol')
                        : t('regime_normal')
                      const regimeColor = rs.regime === 'LOW_VOL' ? 'var(--warning)'
                        : rs.regime === 'HIGH_VOL' ? 'var(--safe, var(--mint))'
                        : 'var(--text)'
                      return (
                        <tr key={rs.regime}>
                          <td style={{ color: regimeColor, fontWeight: 600 }}>{regimeLabel}</td>
                          <td>{rs.trades}</td>
                          <td style={{ color: rs.win_rate >= 0.45 ? 'var(--mint)' : 'var(--muted)', fontWeight: 600 }}>
                            {(rs.win_rate * 100).toFixed(1)}%
                          </td>
                          <td>{rs.avg_rr.toFixed(2)}</td>
                          <td>{rs.profit_factor.toFixed(2)}</td>
                          <td className={rs.total_return_pct >= 0 ? 'pnl-win' : 'pnl-loss'}>
                            {fmtPct(rs.total_return_pct)}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* Equity Curve */}
          {result.equity_curve && result.equity_curve.length > 1 && (
            <>
              <p className="section-title" style={{ marginTop: 24 }}>{t('equity_curve')}</p>
              <EquityCurveChart equityCurve={result.equity_curve} />
            </>
          )}

          {/* Filter Impact */}
          {result.filter_impact && result.filter_impact.length > 0 && (
            <>
              <p className="section-title" style={{ marginTop: 24 }}>{t('filter_impact')}</p>
              <div className="backtest-table-wrap">
                <table className="backtest-table">
                  <thead>
                    <tr>
                      <th>{t('filter_stage')}</th>
                      <th>{t('signals_before')}</th>
                      <th>{t('signals_after')}</th>
                      <th>%</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.filter_impact.map((fi, i) => {
                      const pct = fi.signals_before > 0
                        ? ((fi.signals_before - fi.signals_after) / fi.signals_before * 100).toFixed(1)
                        : '0.0'
                      return (
                        <tr key={i}>
                          <td style={{ color: 'var(--muted)' }}>{fi.name}</td>
                          <td>{fi.signals_before}</td>
                          <td>{fi.signals_after}</td>
                          <td style={{ color: fi.signals_after < fi.signals_before ? 'var(--warning, #B47B4A)' : 'var(--text)' }}>
                            {fi.signals_before > fi.signals_after ? `-${pct}%` : '--'}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {result.trades === 0 && (
            <p className="loading">{t('no_backtest_data')}</p>
          )}
        </>
      )}

      {ruleStats !== null && (
        <>
          <p className="section-title" style={{ marginTop: 24 }}>
            {t('per_rule_result_summary', { symbol, timeframe: tf, tp: tpMult, sl: slMult })}
          </p>
          {ruleStats.length === 0 ? (
            <p role="status" className="loading">{t('backtestPrep.noTrades')}</p>
          ) : (
            <>
              <div className="backtest-table-wrap">
                <table className="backtest-table">
                  <thead>
                    <tr>
                      <th>{t('rule_stats_header_rule')}</th><th>{t('rule_stats_header_trades')}</th><th>{t('win_rate')}</th><th>{t('avg_rr')}</th><th>{t('profit_factor')}</th><th>{t('total_return')}</th><th>{t('rule_stats_header_export')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ruleStats.map((s) => (
                      <tr key={s.rule}>
                        <td style={{ color: 'var(--muted)', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {s.rule}
                        </td>
                        <td>{s.trades}</td>
                        <td style={{ color: s.win_rate >= 0.45 ? 'var(--mint)' : 'var(--muted)', fontWeight: 600 }}>
                          {(s.win_rate * 100).toFixed(1)}%
                        </td>
                        <td>{s.avg_rr.toFixed(2)}</td>
                        <td>{s.profit_factor.toFixed(2)}</td>
                        <td className={s.total_return_pct >= 0 ? 'pnl-win' : 'pnl-loss'}>
                          {s.total_return_pct >= 0 ? '+' : ''}{s.total_return_pct.toFixed(2)}%
                        </td>
                        <td>
                          <button
                            className="run-btn"
                            style={{ padding: '2px 10px', fontSize: '0.75rem', background: 'rgba(91,146,121,0.12)', color: 'var(--green)', border: '1px solid rgba(91,146,121,0.4)' }}
                            onClick={() => {
                              const url = `/api/export/pinescript?rule=${encodeURIComponent(s.rule)}&win_rate=${(s.win_rate * 100).toFixed(1)}&avg_rr=${s.avg_rr.toFixed(2)}`
                              fetch(url)
                                .then((res) => res.blob())
                                .then((blob) => {
                                  const a = document.createElement('a')
                                  a.href = URL.createObjectURL(blob)
                                  a.download = `${s.rule}.pine`
                                  a.click()
                                  URL.revokeObjectURL(a.href)
                                })
                            }}
                          >
                            .pine
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="item-meta" style={{ marginTop: 8 }}>
                {t('backtest_hint')}
              </p>
            </>
          )}
        </>
      )}
    </>
  )
}

// ── Equity Curve Chart ───────────────────────────────────────────────────────

function EquityCurveChart({ equityCurve }: { equityCurve: EquityPoint[] }) {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!containerRef.current || equityCurve.length < 2) return

    const chart = createChart(containerRef.current, {
      layout: {
        background: { color: '#0E0F0C' },
        textColor: '#8F8073',
      },
      grid: {
        vertLines: { color: 'rgba(234,230,229,0.04)' },
        horzLines: { color: 'rgba(234,230,229,0.04)' },
      },
      width: containerRef.current.clientWidth,
      height: 200,
      timeScale: { borderColor: 'rgba(91,146,121,0.2)' },
      rightPriceScale: { borderColor: 'rgba(91,146,121,0.2)' },
    })

    const series = chart.addSeries(LineSeries, {
      color: '#8FCB9B',
      lineWidth: 2,
    })

    series.setData(
      equityCurve.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.value,
      }))
    )

    chart.timeScale().fitContent()

    const onResize = () => {
      if (containerRef.current) chart.applyOptions({ width: containerRef.current.clientWidth })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      chart.remove()
    }
  }, [equityCurve])

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        height: 200,
        borderRadius: 6,
        overflow: 'hidden',
        border: '1px solid rgba(91,146,121,0.15)',
        marginBottom: 8,
      }}
    />
  )
}

// ── Paper Trading Tab ─────────────────────────────────────────────────────────

interface PaperPosition {
  id: number
  symbol: string
  timeframe: string
  rule: string
  direction: string
  entry_price: number
  tp: number
  sl: number
  entry_time: string
  exit_price: number
  exit_time: string | null
  status: string
  pnl_pct: number
  pnl_pips?: number
  data_provider?: string
  provider_symbol?: string
  source_identity?: string
  data_proxy?: boolean
  suspended?: boolean
  suspension_reason?: string
  price_basis?: string
  entry_execution_price?: number
  exit_execution_price?: number
}

interface PaperSummary {
  open_positions: number
  closed_trades: number
  wins: number
  losses: number
  win_rate: number
  total_pnl_pct: number
  avg_win_pct: number
  avg_loss_pct: number
  net_pips?: number
  avg_pips?: number
}

export function PaperTab() {
  const { t } = useTranslation()
  const [summary, setSummary] = useState<PaperSummary | null>(null)
  const [positions, setPositions] = useState<PaperPosition[]>([])
  const [history, setHistory] = useState<PaperPosition[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [closingID, setClosingID] = useState<number | null>(null)

  const reload = useCallback(() => {
    setLoading(true)
    setError('')
    Promise.all([
      apiFetch<PaperSummary>('/paper/summary'),
      apiFetch<PaperPosition[]>('/paper/positions'),
      apiFetch<PaperPosition[]>('/paper/history?limit=50'),
    ])
      .then(([s, p, h]) => {
        setSummary(s)
        setPositions(p ?? [])
        setHistory(h ?? [])
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { reload() }, [reload])

  const closePosition = (id: number, symbol: string) => {
    if (!window.confirm(t('paper_close_confirm', { symbol }))) return
    setClosingID(id)
    setError('')
    apiFetch<null>(`/paper/positions/${id}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
      .then(() => reload())
      .catch((e: Error) => setError(e.message))
      .finally(() => setClosingID(null))
  }

  if (loading) return <p className="loading">{t('loading')}</p>

  return (
    <>
      <p className="section-title">{t('paper_title')}</p>
      {error && <div className="state-message" role="alert"><p>{t('error')}: {error}</p><button onClick={reload}>{t('workspace.retry')}</button></div>}

      {summary && (
        <div className="backtest-stats">
          {summary.net_pips != null && <div className="stat-card"><div className="stat-value">{formatPips(summary.net_pips)}</div><div className="stat-label">{t('forex.netPips')}</div></div>}
          {summary.avg_pips != null && <div className="stat-card"><div className="stat-value">{formatPips(summary.avg_pips)}</div><div className="stat-label">{t('forex.avgPips')}</div></div>}
          <div className="stat-card">
            <div className="stat-value" style={{ fontSize: '1.4rem' }}>{summary.open_positions}</div>
            <div className="stat-label">{t('open_positions')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-value" style={{ fontSize: '1.4rem' }}>{summary.closed_trades}</div>
            <div className="stat-label">{t('total_trades_label')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-value" style={{ fontSize: '1.4rem' }}>{(summary.win_rate * 100).toFixed(1)}%</div>
            <div className="stat-label">{t('win_rate')}</div>
          </div>
          <div className="stat-card">
            <div
              className="stat-value"
              style={{ fontSize: '1.4rem', color: summary.total_pnl_pct >= 0 ? 'var(--mint)' : 'var(--muted)' }}
            >
              {summary.total_pnl_pct >= 0 ? '+' : ''}{summary.total_pnl_pct.toFixed(2)}%
            </div>
            <div className="stat-label">{t('cumulative_pnl')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-value" style={{ fontSize: '1.4rem', color: 'var(--mint)' }}>
              +{summary.avg_win_pct.toFixed(2)}%
            </div>
            <div className="stat-label">{t('avg_win')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-value" style={{ fontSize: '1.4rem', color: 'var(--muted)' }}>
              {summary.avg_loss_pct.toFixed(2)}%
            </div>
            <div className="stat-label">{t('avg_loss')}</div>
          </div>
        </div>
      )}

      {positions.length > 0 && (
        <>
          <p className="section-title" style={{ marginTop: 24 }}>{t('open_positions_count', { count: positions.length })}</p>
          <div className="backtest-table-wrap">
            <table className="backtest-table">
              <thead>
                <tr><th>{t('symbol')}</th><th>{t('forex.source')}</th><th>{t('direction')}</th><th>{t('rule')}</th><th>{t('entry_price')}</th><th>{t('tp')}</th><th>{t('sl')}</th><th>{t('entry_time')}</th><th><span className="sr-only">{t('paper_close')}</span></th></tr>
              </thead>
              <tbody>
                {positions.map((p) => (
                  <tr key={p.id}>
                    <td>{p.symbol}</td>
                    <td>{isForexSymbol(p.symbol) ? <SourceNote source={p} /> : '—'}</td>
                    <td className={p.direction === 'LONG' ? 'dir-long' : 'dir-short'}>{p.direction}</td>
                    <td style={{ color: 'var(--muted)' }}>{p.rule}</td>
                    <td>{formatPrice(p.symbol, p.entry_price)}{p.price_basis === 'mid' && <small> · {t('forex.midQuote')}</small>}{p.entry_execution_price != null && <small> · {t('forex.execution')}: {formatPrice(p.symbol, p.entry_execution_price)}</small>}</td>
                    <td className="pnl-win">{formatPrice(p.symbol, p.tp)}{isForexSymbol(p.symbol) && <small> ({formatPips(Math.abs(pipDistance(p.symbol, p.entry_price, p.tp)))} {t('forex.pips')})</small>}</td>
                    <td className="pnl-loss">{formatPrice(p.symbol, p.sl)}{isForexSymbol(p.symbol) && <small> ({formatPips(-Math.abs(pipDistance(p.symbol, p.entry_price, p.sl)))} {t('forex.pips')})</small>}</td>
                    <td style={{ color: 'var(--muted)', fontSize: '0.72rem' }}>
                      {new Date(p.entry_time).toLocaleString()}
                    </td>
                    <td>
                      <button
                        type="button"
                        onClick={() => closePosition(p.id, p.symbol)}
                        disabled={closingID === p.id}
                        style={{
                          padding: '6px 12px',
                          border: '1px solid var(--green)',
                          borderRadius: 4,
                          background: 'var(--bg)',
                          color: 'var(--text)',
                          cursor: 'pointer',
                          opacity: closingID === p.id ? 0.4 : 1,
                        }}
                      >
                        {closingID === p.id ? t('paper_closing') : t('paper_close')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {!error && positions.length === 0 && (
        <p className="loading" style={{ marginTop: 16 }}>{t('no_open_positions')}</p>
      )}

      {history.length > 0 && (
        <>
          <p className="section-title" style={{ marginTop: 24 }}>{t('close_history')}</p>
          <div className="backtest-table-wrap">
            <table className="backtest-table">
              <thead>
                <tr><th>{t('symbol')}</th><th>{t('forex.source')}</th><th>{t('direction')}</th><th>{t('entry_price')}</th><th>{t('exit_price')}</th><th>{t('result')}</th><th>{t('pnl')}</th></tr>
              </thead>
              <tbody>
                {history.map((p) => (
                  <tr key={p.id} className={p.pnl_pct > 0 ? 'outcome-win' : 'outcome-loss'}>
                    <td>{p.symbol}</td>
                    <td>{isForexSymbol(p.symbol) ? <SourceNote source={p} /> : '—'}</td>
                    <td className={p.direction === 'LONG' ? 'dir-long' : 'dir-short'}>{p.direction}</td>
                    <td>{formatPrice(p.symbol, p.entry_price)}{p.price_basis === 'mid' && <small> · {t('forex.midQuote')}</small>}{p.entry_execution_price != null && <small> · {t('forex.execution')}: {formatPrice(p.symbol, p.entry_execution_price)}</small>}</td>
                    <td>{formatPrice(p.symbol, p.exit_price)}{p.price_basis === 'mid' && <small> · {t('forex.midQuote')}</small>}{p.exit_execution_price != null && <small> · {t('forex.execution')}: {formatPrice(p.symbol, p.exit_execution_price)}</small>}</td>
                    <td style={{ fontSize: '0.72rem', color: p.status === 'CLOSED_TP' ? 'var(--mint)' : p.status === 'CLOSED_MANUAL' ? 'var(--text)' : 'var(--muted)' }}>
                      {p.status === 'CLOSED_TP' ? 'TP ✓' : p.status === 'CLOSED_MANUAL' ? t('paper_closed_manual') : 'SL ✗'}
                    </td>
                    <td className={p.pnl_pct > 0 ? 'pnl-win' : 'pnl-loss'}>
                      {p.pnl_pct >= 0 ? '+' : ''}{p.pnl_pct.toFixed(2)}%{isForexSymbol(p.symbol) && p.pnl_pips != null && <small> · {formatPips(p.pnl_pips)} {t('forex.pips')}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  )
}

// ── Report Tab ────────────────────────────────────────────────────────────────

interface ReportConfig {
  enabled: boolean
  time: string
  timezone: string
  ai_min_score: number
  only_if_signals: boolean
  compact: boolean
}

function ReportTab() {
  const { t } = useTranslation()
  const [config, setConfig] = useState<ReportConfig | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    apiFetch<ReportConfig>('/report/config')
      .then(setConfig)
      .catch((e: Error) => setError(e.message))
  }, [])

  const save = useCallback(async () => {
    if (!config) return
    setSaving(true)
    setError('')
    try {
      await putJSON('/report/config', config)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('save_failed'))
    } finally {
      setSaving(false)
    }
  }, [config, t])

  if (!config && !error) return <p className="loading">{t('loading')}</p>
  if (error && !config) return <p className="error-msg">{t('error')}: {error}</p>
  if (!config) return null

  return (
    <>
      <p className="section-title">{t('daily_report_config')}</p>

      <div className="report-field">
        <span className="field-label">{t('report_enabled')}</span>
        <Toggle checked={config.enabled} onChange={(v) => setConfig({ ...config, enabled: v })} />
      </div>

      <div className="report-field">
        <span className="field-label">{t('send_time_kst')}</span>
        <input
          className="report-input"
          placeholder="09:00"
          value={config.time}
          onChange={(e) => setConfig({ ...config, time: e.target.value })}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('time_zone')}</span>
        <input
          className="report-input"
          value={config.timezone}
          readOnly
          style={{ opacity: 0.6, cursor: 'default' }}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('ai_min_score')}</span>
        <input
          className="report-input"
          type="number"
          step={0.5}
          min={0}
          value={config.ai_min_score}
          onChange={(e) => setConfig({ ...config, ai_min_score: parseFloat(e.target.value) || 0 })}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('skip_no_signal_days')}</span>
        <Toggle checked={config.only_if_signals} onChange={(v) => setConfig({ ...config, only_if_signals: v })} />
      </div>

      <div className="report-field">
        <span className="field-label">{t('compact_mode_label')}</span>
        <Toggle checked={config.compact} onChange={(v) => setConfig({ ...config, compact: v })} />
      </div>

      <div style={{ marginTop: 24, display: 'flex', alignItems: 'center', gap: 12 }}>
        <button className="run-btn" onClick={save} disabled={saving}>
          {saving ? t('saving') : t('save')}
        </button>
        {saved && <span className="save-success">{t('saved')}</span>}
        {error && <span className="error-msg" style={{ padding: '4px 8px' }}>{error}</span>}
      </div>
    </>
  )
}

// ── Alert Tab ─────────────────────────────────────────────────────────────────

interface AlertConfig {
  score_threshold: number
  cooldown_hours: number
  mtf_consensus_min: number
  crypto_tp_mult: number
  crypto_sl_mult: number
  stock_tp_mult: number
  stock_sl_mult: number
}

function AlertTab({ uiMode }: { uiMode: UIMode }) {
  const { t } = useTranslation()
  const [config, setConfig] = useState<AlertConfig | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    apiFetch<AlertConfig>('/alert/config')
      .then(setConfig)
      .catch((e: Error) => setError(e.message))
  }, [])

  const save = useCallback(async () => {
    if (!config) return
    setSaving(true)
    setError('')
    try {
      await putJSON('/alert/config', config)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('save_failed'))
    } finally {
      setSaving(false)
    }
  }, [config, t])

  if (!config && !error) return <p className="loading">{t('loading')}</p>
  if (error && !config) return <p className="error-msg">{t('error')}: {error}</p>
  if (!config) return null

  return (
    <>
      <p className="section-title">{t('alert_settings')}</p>

      <div className="report-field">
        <span className="field-label">{t('signal_score_threshold')}</span>
        <input
          className="report-input"
          type="number"
          step={0.5}
          min={5}
          value={config.score_threshold}
          onChange={(e) => setConfig({ ...config, score_threshold: parseFloat(e.target.value) || 0 })}
        />
      </div>
      <p className="item-meta" style={{ marginBottom: 12 }}>
        {t('score_threshold_hint')}
      </p>

      <div className="report-field">
        <span className="field-label">{t('cooldown_label')}</span>
        <input
          className="report-input"
          type="number"
          step={1}
          min={1}
          value={config.cooldown_hours}
          onChange={(e) => setConfig({ ...config, cooldown_hours: parseInt(e.target.value) || 1 })}
        />
      </div>
      <p className="item-meta" style={{ marginBottom: 12 }}>
        {t('cooldown_hint')}
      </p>

      <div className="report-field">
        <span className="field-label">{t('mtf_consensus_filter')}</span>
        <select
          className="report-input"
          value={config.mtf_consensus_min}
          onChange={(e) => setConfig({ ...config, mtf_consensus_min: parseInt(e.target.value) })}
        >
          <option value={1}>{t('mtf_option_1')}</option>
          <option value={2}>{t('mtf_option_2')}</option>
          <option value={3}>{t('mtf_option_3')}</option>
          <option value={4}>{t('mtf_option_4')}</option>
        </select>
      </div>
      <p className="item-meta" style={{ marginBottom: 12 }}>
        {t('mtf_hint')}
      </p>

      <p className="section-title" style={{ marginTop: 20 }}>{t('tp_sl_settings')}</p>
      <p className="item-meta">{t('tp_sl_hint')}</p>

      <div className="report-field">
        <span className="field-label">{t('crypto_tp_mult')}</span>
        <input
          className="report-input"
          type="number"
          step="0.25"
          min="0.25"
          value={config.crypto_tp_mult}
          onChange={(e) => setConfig({ ...config, crypto_tp_mult: parseFloat(e.target.value) || 0 })}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('crypto_sl_mult')}</span>
        <input
          className="report-input"
          type="number"
          step="0.25"
          min="0.25"
          value={config.crypto_sl_mult}
          onChange={(e) => setConfig({ ...config, crypto_sl_mult: parseFloat(e.target.value) || 0 })}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('stock_tp_mult')}</span>
        <input
          className="report-input"
          type="number"
          step="0.25"
          min="0.25"
          value={config.stock_tp_mult}
          onChange={(e) => setConfig({ ...config, stock_tp_mult: parseFloat(e.target.value) || 0 })}
        />
      </div>

      <div className="report-field">
        <span className="field-label">{t('stock_sl_mult')}</span>
        <input
          className="report-input"
          type="number"
          step="0.25"
          min="0.25"
          value={config.stock_sl_mult}
          onChange={(e) => setConfig({ ...config, stock_sl_mult: parseFloat(e.target.value) || 0 })}
        />
      </div>

      <div style={{ marginTop: 24, display: 'flex', alignItems: 'center', gap: 12 }}>
        <button className="run-btn" onClick={save} disabled={saving}>
          {saving ? t('saving') : t('save')}
        </button>
        {saved && <span className="save-success">{t('saved')}</span>}
        {error && <span className="error-msg" style={{ padding: '4px 8px' }}>{error}</span>}
      </div>

      {uiMode === 'expert' && <SignalTuningSection />}
    </>
  )
}

// ── Signal Tuning Section ─────────────────────────────────────────────────────

interface SignalTuningConfig {
  htf_filter: {
    counter_trend_penalty_pct: number
    low_vol_penalty_pct: number
    normal_penalty_pct: number
    high_vol_penalty_pct: number
    use_gradient: boolean
    gradient_base: number
    gradient_scaling: number
  }
  volatility_regime: {
    low_vol_percentile: number
    high_vol_percentile: number
    low_vol_penalty_pct: number
    high_vol_bonus_pct: number
  }
  atr_slope: {
    ema_period: number
    rising_bonus_pct: number
  }
  coiled_market: {
    enabled: boolean
    ratio_threshold: number
    bonus_pct: number
  }
}

function SignalTuningSection() {
  const { t } = useTranslation()
  const [config, setConfig] = useState<SignalTuningConfig | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    apiFetch<SignalTuningConfig>('/signal-tuning')
      .then(setConfig)
      .catch((e: Error) => setError(e.message))
  }, [])

  const save = useCallback(async () => {
    if (!config) return
    setSaving(true)
    setError('')
    try {
      await putJSON('/signal-tuning', config)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('save_failed'))
    } finally {
      setSaving(false)
    }
  }, [config, t])

  if (!config && !error) return <p className="loading">{t('loading')}</p>
  if (error && !config) return <p className="error-msg">{t('error')}: {error}</p>
  if (!config) return null

  const sectionBorder = { borderBottom: '1px solid rgba(91,146,121,0.2)', paddingBottom: '1rem', marginBottom: '1.5rem' }

  return (
    <>
      <p className="section-title" style={{ marginTop: 28 }}>{t('signal_tuning')}</p>

      {/* HTF Counter-Trend Penalty */}
      <div style={sectionBorder}>
        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('htf_penalty')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={100}
              value={config.htf_filter.counter_trend_penalty_pct}
              onChange={(e) => setConfig({
                ...config,
                htf_filter: { ...config.htf_filter, counter_trend_penalty_pct: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.82rem' }}>
              {config.htf_filter.counter_trend_penalty_pct}%
            </span>
          </div>
        </div>
        <p className="item-meta">{t('htf_penalty_hint')}</p>

        {/* Gradient mode toggle */}
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={config.htf_filter.use_gradient}
              onChange={(e) => setConfig({
                ...config,
                htf_filter: { ...config.htf_filter, use_gradient: e.target.checked }
              })}
              style={{ accentColor: 'var(--green)' }}
            />
            <span className="field-label" style={{ fontSize: '0.78rem' }}>{t('use_gradient')}</span>
          </label>

          {config.htf_filter.use_gradient ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="report-field" style={{ alignItems: 'center' }}>
                <span className="field-label" style={{ fontSize: '0.75rem', minWidth: 120 }}>{t('gradient_base')}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={config.htf_filter.gradient_base}
                    onChange={(e) => setConfig({
                      ...config,
                      htf_filter: { ...config.htf_filter, gradient_base: parseInt(e.target.value) }
                    })}
                    style={{ flex: 1, accentColor: 'var(--green)' }}
                  />
                  <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.78rem' }}>
                    {config.htf_filter.gradient_base}%
                  </span>
                </div>
              </div>
              <div className="report-field" style={{ alignItems: 'center' }}>
                <span className="field-label" style={{ fontSize: '0.75rem', minWidth: 120 }}>{t('gradient_scaling')}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={config.htf_filter.gradient_scaling}
                    onChange={(e) => setConfig({
                      ...config,
                      htf_filter: { ...config.htf_filter, gradient_scaling: parseInt(e.target.value) }
                    })}
                    style={{ flex: 1, accentColor: 'var(--green)' }}
                  />
                  <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.78rem' }}>
                    {config.htf_filter.gradient_scaling}%
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Per-regime HTF penalty overrides (legacy 3-bucket mode) */}
              <span className="field-label" style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>{t('htf_regime_overrides')}</span>
              {(['low_vol', 'normal', 'high_vol'] as const).map((regime) => {
                const key = `${regime}_penalty_pct` as 'low_vol_penalty_pct' | 'normal_penalty_pct' | 'high_vol_penalty_pct'
                return (
                  <div key={regime} className="report-field" style={{ alignItems: 'center' }}>
                    <span className="field-label" style={{ fontSize: '0.75rem', minWidth: 80 }}>{t(`regime_${regime}`)}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={config.htf_filter[key]}
                        onChange={(e) => setConfig({
                          ...config,
                          htf_filter: { ...config.htf_filter, [key]: parseInt(e.target.value) }
                        })}
                        style={{ flex: 1, accentColor: regime === 'high_vol' ? 'var(--safe)' : regime === 'low_vol' ? 'var(--warning)' : 'var(--green)' }}
                      />
                      <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.78rem' }}>
                        {config.htf_filter[key]}%
                      </span>
                    </div>
                  </div>
                )
              })}
              <p className="item-meta">{t('htf_regime_hint')}</p>
            </>
          )}
        </div>
      </div>

      {/* Volatility Regime */}
      <div style={sectionBorder}>
        <h3 style={{
          fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
          color: 'var(--accent)', marginBottom: '0.75rem',
        }}>
          {t('volatility_regime')}
        </h3>

        <div className="report-field">
          <span className="field-label">{t('low_vol_percentile')}</span>
          <input
            className="chart-select"
            type="number"
            min={0}
            max={100}
            value={config.volatility_regime.low_vol_percentile}
            onChange={(e) => setConfig({
              ...config,
              volatility_regime: { ...config.volatility_regime, low_vol_percentile: parseInt(e.target.value) || 0 }
            })}
            style={{ width: 80 }}
          />
        </div>

        <div className="report-field">
          <span className="field-label">{t('high_vol_percentile')}</span>
          <input
            className="chart-select"
            type="number"
            min={0}
            max={100}
            value={config.volatility_regime.high_vol_percentile}
            onChange={(e) => setConfig({
              ...config,
              volatility_regime: { ...config.volatility_regime, high_vol_percentile: parseInt(e.target.value) || 0 }
            })}
            style={{ width: 80 }}
          />
        </div>

        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('low_vol_penalty')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={100}
              value={config.volatility_regime.low_vol_penalty_pct}
              onChange={(e) => setConfig({
                ...config,
                volatility_regime: { ...config.volatility_regime, low_vol_penalty_pct: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.82rem' }}>
              {config.volatility_regime.low_vol_penalty_pct}%
            </span>
          </div>
        </div>

        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('high_vol_bonus')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={100}
              value={config.volatility_regime.high_vol_bonus_pct}
              onChange={(e) => setConfig({
                ...config,
                volatility_regime: { ...config.volatility_regime, high_vol_bonus_pct: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.82rem' }}>
              {config.volatility_regime.high_vol_bonus_pct}%
            </span>
          </div>
        </div>
      </div>

      {/* ATR Slope */}
      <div style={sectionBorder}>
        <h3 style={{
          fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
          color: 'var(--accent)', marginBottom: '0.75rem',
        }}>
          {t('atr_slope')}
        </h3>

        <div className="report-field">
          <span className="field-label">{t('atr_ema_period')}</span>
          <input
            className="chart-select"
            type="number"
            min={1}
            max={200}
            value={config.atr_slope.ema_period}
            onChange={(e) => setConfig({
              ...config,
              atr_slope: { ...config.atr_slope, ema_period: parseInt(e.target.value) || 1 }
            })}
            style={{ width: 80 }}
          />
        </div>

        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('rising_slope_bonus')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={100}
              value={config.atr_slope.rising_bonus_pct}
              onChange={(e) => setConfig({
                ...config,
                atr_slope: { ...config.atr_slope, rising_bonus_pct: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.82rem' }}>
              {config.atr_slope.rising_bonus_pct}%
            </span>
          </div>
        </div>
      </div>

      {/* Coiled Market */}
      <div style={sectionBorder}>
        <h3 style={{
          fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
          color: 'var(--accent)', marginBottom: '0.75rem',
        }}>
          {t('coiled_market')}
        </h3>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 12 }}>
          <input
            type="checkbox"
            checked={config.coiled_market.enabled}
            onChange={(e) => setConfig({
              ...config,
              coiled_market: { ...config.coiled_market, enabled: e.target.checked }
            })}
            style={{ accentColor: 'var(--green)' }}
          />
          <span className="field-label" style={{ fontSize: '0.78rem' }}>{t('enable_coiled')}</span>
        </label>

        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('ratio_threshold')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={100}
              value={config.coiled_market.ratio_threshold}
              onChange={(e) => setConfig({
                ...config,
                coiled_market: { ...config.coiled_market, ratio_threshold: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 48, textAlign: 'right', fontSize: '0.82rem' }}>
              {(config.coiled_market.ratio_threshold / 100).toFixed(2)}
            </span>
          </div>
        </div>

        <div className="report-field" style={{ alignItems: 'center' }}>
          <span className="field-label">{t('coiled_bonus')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
            <input
              type="range"
              min={0}
              max={50}
              value={config.coiled_market.bonus_pct}
              onChange={(e) => setConfig({
                ...config,
                coiled_market: { ...config.coiled_market, bonus_pct: parseInt(e.target.value) }
              })}
              style={{ flex: 1, accentColor: 'var(--green)' }}
            />
            <span style={{ minWidth: 40, textAlign: 'right', fontSize: '0.82rem' }}>
              {config.coiled_market.bonus_pct}%
            </span>
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button className="tab-btn" onClick={save} disabled={saving}
          style={{ borderColor: 'var(--green)', color: 'var(--text)', padding: '6px 20px' }}
        >
          {saving ? t('saving') : t('tuning_save')}
        </button>
        {saved && <span className="save-success">{t('tuning_saved')}</span>}
        {error && <span className="error-msg" style={{ padding: '4px 8px' }}>{error}</span>}
      </div>
    </>
  )
}

// ── History Tab ───────────────────────────────────────────────────────────────

function HistoryTab({ uiMode }: { uiMode: UIMode }) {
  const { t } = useTranslation()
  const [symbols, setSymbols] = useState<string[]>([])
  const [symbol, setSymbol] = useState('ALL')
  const [direction, setDirection] = useState('ALL')
  const [limit, setLimit] = useState(100)
  const [signals, setSignals] = useState<SignalBar[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    apiFetch<SymbolItem[]>('/symbols').then((items) => {
      setSymbols(items.filter((i) => i.enabled).map((i) => i.symbol))
    }).catch(() => {})
  }, [])

  const load = useCallback(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    // Clear previous filter's rows so the table doesn't mismatch the selected filters during fetch
    setSignals([])
    apiFetch<SignalBar[]>(`/history?symbol=${encodeURIComponent(symbol)}&direction=${direction}&limit=${limit}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setSignals(data) })
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [symbol, direction, limit])

  useEffect(() => load(), [load, revision])

  return (
    <>
      <div className="backtest-controls">
        <select className="chart-select" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          <option value="ALL">{t('all_symbols')}</option>
          {symbols.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className="chart-select" value={direction} onChange={(e) => setDirection(e.target.value)}>
          <option value="ALL">{t('all_directions')}</option>
          <option value="LONG">LONG</option>
          <option value="SHORT">SHORT</option>
        </select>
        <select className="chart-select" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
          <option value={50}>{t('items_50')}</option>
          <option value={100}>{t('items_100')}</option>
          <option value={200}>{t('items_200')}</option>
        </select>
      </div>
      {loading && <p className="loading">{t('loading')}</p>}
      {error && <div className="state-message" role="alert"><p>{t('error')}: {error}</p><button onClick={() => setRevision(n => n + 1)}>{t('workspace.retry')}</button></div>}
      {!loading && !error && signals.length === 0 && (
        <p className="loading">{t('no_signals_hint')}</p>
      )}
      {signals.length > 0 && (
        <div className="backtest-table-wrap">
          <table className="backtest-table">
            <thead>
              <tr>
                <th>{t('time_col')}</th>
                <th>{t('symbol_col')}</th>
                <th>{t('forex.source')}</th>
                {uiMode === 'expert' && <th>TF</th>}
                <th>{t('direction')}</th>
                {uiMode === 'expert' && <th>{t('rule')}</th>}
                {uiMode === 'expert' && <th>{t('score')}</th>}
                {uiMode === 'expert' && <th>{t('ai_interpretation')}</th>}
              </tr>
            </thead>
            <tbody>
              {signals.map((s, i) => (
                <tr key={i}>
                  <td style={{ color: 'var(--muted)', fontSize: '0.72rem', whiteSpace: 'nowrap' }}>
                    {new Date(s.time * 1000).toLocaleString()}
                  </td>
                  <td style={{ fontWeight: 600 }}>{s.symbol}</td>
                  <td>{isForexSymbol(s.symbol) ? <SourceNote source={s} /> : '—'}</td>
                  {uiMode === 'expert' && <td style={{ color: 'var(--muted)' }}>{s.timeframe}</td>}
                  <td className={s.direction === 'LONG' ? 'dir-long' : 'dir-short'}>
                    {uiMode === 'beginner'
                      ? (s.direction === 'LONG' ? t('buy_signal') : t('sell_signal'))
                      : s.direction}
                  </td>
                  {uiMode === 'expert' && (
                    <td style={{ color: 'var(--muted)', maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {abbreviateRule(s.rule)}
                    </td>
                  )}
                  {uiMode === 'expert' && (
                    <td>
                      <span style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        backgroundColor: scoreColor(s.score),
                        marginRight: 4,
                        verticalAlign: 'middle'
                      }} />
                      {s.score.toFixed(1)}
                    </td>
                  )}
                  {uiMode === 'expert' && (
                    <td style={{ color: 'var(--muted)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', fontSize: '0.75rem' }}
                        title={s.ai_interpretation}>
                      {s.ai_interpretation ? s.ai_interpretation.slice(0, 80) + (s.ai_interpretation.length > 80 ? '...' : '') : '─'}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

// ── performance tab ───────────────────────────────────────────────────────────

interface AggregatedRuleStat {
  rule: string
  symbols_tested: number
  total_trades: number
  avg_win_rate: number
  avg_rr: number
  avg_profit_factor: number
  exportable: boolean
}

function PerformanceTab() {
  const { t } = useTranslation()
  const [symbols, setSymbols] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [tf, setTf] = useState<TF>('1H')
  const [tpMult, setTpMult] = useState(2.0)
  const [slMult, setSlMult] = useState(1.0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [stats, setStats] = useState<AggregatedRuleStat[] | null>(null)
  const [exporting, setExporting] = useState<string | null>(null)
  const [myStats, setMyStats] = useState<Record<string, { took: number; hit_rate: number; skip_rate: number }>>({})

  useEffect(() => {
    fetch('/api/marks/rollup?by=rule')
      .then(r => r.ok ? r.json() : { rows: [] })
      .then((data: { rows?: { key: string; took: number; hit_rate: number; skip_rate: number }[] }) => {
        const m: Record<string, { took: number; hit_rate: number; skip_rate: number }> = {}
        for (const r of (data.rows ?? [])) {
          m[r.key] = { took: r.took, hit_rate: r.hit_rate, skip_rate: r.skip_rate }
        }
        setMyStats(m)
      })
      .catch(() => { /* leave empty */ })
  }, [])

  useEffect(() => {
    apiFetch<SymbolItem[]>('/symbols').then((items) => {
      const enabled = items.filter((i) => i.enabled).map((i) => i.symbol)
      setSymbols(enabled)
      setSelected(enabled)
    }).catch(() => {})
  }, [])

  const toggleSymbol = (sym: string) => {
    setSelected((prev) =>
      prev.includes(sym) ? prev.filter((s) => s !== sym) : [...prev, sym]
    )
  }

  const run = useCallback(async () => {
    if (selected.length === 0) return
    setLoading(true)
    setError('')
    setStats(null)
    try {
      const result = await apiFetch<AggregatedRuleStat[]>(
        `/performance/rules?symbols=${encodeURIComponent(selected.join(','))}&timeframe=${tf}&tp_mult=${tpMult}&sl_mult=${slMult}`
      )
      setStats(result)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('unknown_error'))
    } finally {
      setLoading(false)
    }
  }, [selected, tf, tpMult, slMult, t])

  const exportRule = async (rule: string, winRate: number, avgRR: number) => {
    setExporting(rule)
    try {
      const res = await fetch(`/api/export/pinescript?rule=${encodeURIComponent(rule)}&win_rate=${(winRate * 100).toFixed(1)}&avg_rr=${avgRR.toFixed(2)}`)
      const blob = await res.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${rule}.pine`
      a.click()
      URL.revokeObjectURL(a.href)
    } finally {
      setExporting(null)
    }
  }

  return (
    <>
      <p className="section-title">{t('symbol_select')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
        {symbols.map((sym) => (
          <button
            key={sym}
            onClick={() => toggleSymbol(sym)}
            className="tf-btn"
            style={{
              background: selected.includes(sym) ? 'rgba(91,146,121,0.18)' : 'transparent',
              color: selected.includes(sym) ? 'var(--mint)' : 'var(--muted)',
              border: selected.includes(sym) ? '1px solid rgba(91,146,121,0.5)' : '1px solid rgba(143,128,115,0.3)',
            }}
          >
            {sym}
          </button>
        ))}
        <button
          className="tf-btn"
          style={{ color: 'var(--muted)', fontSize: '0.75rem' }}
          onClick={() => setSelected(symbols.length === selected.length ? [] : [...symbols])}
        >
          {symbols.length === selected.length ? t('deselect_all') : t('select_all')}
        </button>
      </div>

      <div className="backtest-controls">
        <div className="tf-group">
          {TFS.map((t) => (
            <button
              key={t}
              className={`tf-btn${tf === t ? ' active' : ''}`}
              onClick={() => setTf(t)}
              disabled={loading}
            >
              {t}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="item-meta">TP×</span>
          <input className="symbol-input" type="number" step="0.5" min="0.5" max="10"
            value={tpMult} onChange={(e) => setTpMult(Number(e.target.value))}
            disabled={loading} style={{ width: 64 }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="item-meta">SL×</span>
          <input className="symbol-input" type="number" step="0.5" min="0.5" max="10"
            value={slMult} onChange={(e) => setSlMult(Number(e.target.value))}
            disabled={loading} style={{ width: 64 }} />
        </div>
        <button className="run-btn" onClick={run} disabled={loading || selected.length === 0}>
          {loading ? t('analyzing_rules') : t('analyze_n_symbols', { n: selected.length })}
        </button>
      </div>

      {error && <p className="error-msg">{t('error')}: {error}</p>}

      {stats !== null && !loading && (
        <>
          <p className="section-title" style={{ marginTop: 24 }}>
            {t('rule_ranking', { tf, tp: tpMult, sl: slMult, n: selected.length })}
          </p>
          {stats.length === 0 ? (
            <p className="loading">{t('no_performance_data')}</p>
          ) : (
            <>
              <div className="backtest-table-wrap">
                <table className="backtest-table">
                  <thead>
                    <tr>
                      <th>{t('rank')}</th>
                      <th>{t('rule')}</th>
                      <th>{t('avg_win_rate')}</th>
                      <th>{t('avg_rr')}</th>
                      <th>{t('avg_profit_factor')}</th>
                      <th>{t('total_trades')}</th>
                      <th>{t('symbol_count')}</th>
                      <th style={{ minWidth: 140 }}>{t('tv_export')}</th>
                      <th>{t('performance.my_took')}</th>
                      <th>{t('performance.my_hit_rate')}</th>
                      <th>{t('performance.my_skip_rate')}</th>
                      <th>{t('performance.delta_vs_bt')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.map((s, idx) => (
                      <tr key={s.rule}>
                        <td style={{ color: idx < 3 ? 'var(--mint)' : 'var(--muted)', fontWeight: idx < 3 ? 700 : 400 }}>
                          {idx + 1}
                        </td>
                        <td style={{ color: 'var(--text)' }}>{s.rule}</td>
                        <td style={{ color: s.avg_win_rate >= 0.45 ? 'var(--mint)' : 'var(--muted)', fontWeight: 600 }}>
                          {(s.avg_win_rate * 100).toFixed(1)}%
                        </td>
                        <td>{s.avg_rr.toFixed(2)}</td>
                        <td>{s.avg_profit_factor.toFixed(2)}</td>
                        <td>{s.total_trades}</td>
                        <td style={{ color: 'var(--muted)' }}>{s.symbols_tested}</td>
                        <td>
                          {s.exportable ? (
                            <button
                              className="run-btn"
                              disabled={exporting === s.rule}
                              onClick={() => exportRule(s.rule, s.avg_win_rate, s.avg_rr)}
                              style={{
                                padding: '4px 14px',
                                fontSize: '0.8rem',
                                background: s.avg_win_rate >= 0.45
                                  ? 'rgba(91,146,121,0.18)'
                                  : 'rgba(143,128,115,0.12)',
                                color: s.avg_win_rate >= 0.45 ? 'var(--mint)' : 'var(--muted)',
                                border: s.avg_win_rate >= 0.45
                                  ? '1px solid rgba(91,146,121,0.5)'
                                  : '1px solid rgba(143,128,115,0.3)',
                              }}
                            >
                              {exporting === s.rule ? '...' : t('export_to_tv')}
                            </button>
                          ) : (
                            <span style={{ color: 'var(--muted)', fontSize: '0.75rem' }}>{t('not_supported')}</span>
                          )}
                        </td>
                        {(() => {
                          const me = myStats[s.rule]
                          if (!me || me.took === 0) {
                            return (<>
                              <td align="right">—</td><td align="right">—</td><td align="right">—</td><td align="right">—</td>
                            </>)
                          }
                          const delta = (me.hit_rate - s.avg_win_rate) * 100
                          const sign = delta > 0 ? '+' : ''
                          return (<>
                            <td align="right">{me.took}</td>
                            <td align="right">{(me.hit_rate * 100).toFixed(1)}%</td>
                            <td align="right">{(me.skip_rate * 100).toFixed(1)}%</td>
                            <td align="right">{sign}{delta.toFixed(1)}pp</td>
                          </>)
                        })()}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="item-meta" style={{ marginTop: 8 }}>
                {t('performance_hint')}
              </p>
            </>
          )}
        </>
      )}
    </>
  )
}

function SignalHistoryHeading() {
  const ux = useUXCopy()
  return <><div className="surface-heading"><strong>{ux.signals}</strong></div><details className="signal-help"><summary>{ux.details}</summary><p>{ux.rangeHelp}</p><p>{ux.score}</p></details></>
}

function SignalRangeBadge({ time, bars, timeframe }: { time: number; bars: { time: number }[]; timeframe: string }) {
  const ux = useUXCopy()
  const state = signalRange(time, bars, timeframe)
  return <small className={`signal-range ${state}`}>{ux[state]}</small>
}

function OriginalSignal({ message }: { message: string }) {
  const ux = useUXCopy()
  return <><small>{ux.original}</small><p>{message}</p></>
}

function LanguagePreference() {
  const { i18n } = useTranslation()
  const ux = useUXCopy()
  return <label className="language-control">{ux.language}<select value={i18n.language.split('-')[0]} onChange={e => { i18n.changeLanguage(e.target.value); localStorage.setItem('language', e.target.value) }}><option value="en">English</option><option value="ko">한국어</option><option value="ja">日本語</option></select></label>
}

export function AlertHub({ uiMode, onSetUiMode, price = false }: { uiMode: UIMode; onSetUiMode: (m: UIMode) => void; price?: boolean }) {
  const ux = useUXCopy()
  const { t } = useTranslation()
  const { navigate } = useWorkspace()
  const [section, setSection] = useState<'signal' | 'price' | 'channels'>(price ? 'price' : 'signal')
  return <section className="alert-hub"><p>{ux.alertHelp}</p>
    <div className="alert-hub-tabs" role="group" aria-label={ux.alerts}>
      {(['signal', 'price', 'channels'] as const).map(key => <button key={key} aria-pressed={section === key} onClick={() => setSection(key)}>{key === 'signal' ? ux.signalAlerts : key === 'price' ? ux.priceAlerts : ux.channels}</button>)}
    </div>
    <button className="override-link" onClick={() => navigate('symbols')}>{t('symbols')} · {t('override.profile_default')}</button>
    {section === 'signal' && <AlertTab uiMode={uiMode} />}
    {section === 'price' && <PriceAlertsTab />}
    {section === 'channels' && <SettingsTab uiMode={uiMode} onSetUiMode={onSetUiMode} initialSection="alerts" channelsOnly />}
  </section>
}

// ── SettingsTab ───────────────────────────────────────────────────────────────

const ENV_SENTINEL = '__configured__'
type EnvMap = Record<string, string>

interface EnvField {
  key: string
  label: string
  type: 'text' | 'password' | 'select'
  options?: string[]
}
type SettingsSection = 'general' | 'data' | 'alerts' | 'ai' | 'mcp' | 'advanced'
interface EnvGroup { label: string; tab: SettingsSection; fields: EnvField[] }

const ENV_GROUPS: EnvGroup[] = [
  {
    tab: 'data', label: 'Forex', fields: [
      { key: 'FOREX_PROVIDER', label: 'FX data provider', type: 'select', options: ['auto', 'yahoo', 'oanda'] },
      { key: 'OANDA_TOKEN', label: 'OANDA token', type: 'password' },
      { key: 'OANDA_ENVIRONMENT', label: 'OANDA environment', type: 'select', options: ['practice', 'live'] },
    ],
  },
  {
    tab: 'advanced',
    label: 'Server',
    fields: [
      { key: 'ENV',           label: 'Environment', type: 'select', options: ['development', 'production'] },
      { key: 'SERVER_PORT',   label: 'Server Port', type: 'text' },
      { key: 'SERVER_HOST', label: 'Server bind address (restart required)', type: 'text' },
      { key: 'REMOTE_ACCESS', label: 'Remote access — authenticate all API reads (restart required)', type: 'select', options: ['', 'false', 'true'] },
      { key: 'REMOTE_ALLOWED_ORIGINS', label: 'Allowed app origins — comma-separated HTTPS origins (restart required)', type: 'text' },
      { key: 'TAILSCALE_IDENTITY', label: 'Tailscale identity — let allowed Tailscale accounts in without the token via tailscale serve (needs remote access; restart required)', type: 'select', options: ['', 'false', 'true'] },
      { key: 'TAILSCALE_ALLOWED_LOGINS', label: 'Allowed Tailscale logins — comma-separated exact login names, e.g. alice@github (restart required)', type: 'text' },
      { key: 'TAILSCALE_PROXY_ADDRS', label: 'Trusted tailscale serve source addresses — empty means loopback only; for Docker, the bridge gateway IP (restart required)', type: 'text' },
      { key: 'DB_PATH', label: 'Database path (restart required)', type: 'text' },
      { key: 'LOG_LEVEL',     label: 'Log Level',   type: 'select', options: ['debug', 'info', 'warn', 'error'] },
      { key: 'API_TOKEN',     label: 'API Token (server authorization)', type: 'password' },
    ],
  },
  {
    tab: 'alerts',
    label: 'Notifications',
    fields: [
      { key: 'TELEGRAM_BOT_TOKEN',  label: 'Telegram Bot Token',   type: 'password' },
      { key: 'TELEGRAM_CHAT_ID',    label: 'Telegram Chat ID',     type: 'text' },
      { key: 'DISCORD_WEBHOOK_URL', label: 'Discord Webhook URL',  type: 'password' },
    ],
  },
  {
    tab: 'data',
    label: 'Stocks / Crypto',
    fields: [
      { key: 'TIINGO_API_KEY',       label: 'Tiingo API Key',              type: 'password' },
      { key: 'TIINGO_POLL_INTERVAL', label: 'Tiingo Poll Interval (sec)',  type: 'text' },
      { key: 'YAHOO_POLL_INTERVAL',  label: 'Yahoo Poll Interval (sec)',   type: 'text' },
      { key: 'BINANCE_API_KEY',      label: 'Binance API Key',             type: 'password' },
      { key: 'BINANCE_SECRET_KEY',   label: 'Binance Secret Key',          type: 'password' },
      { key: 'ALPHAVANTAGE_API_KEY', label: 'AlphaVantage API Key',        type: 'password' },
    ],
  },
  {
    tab: 'data',
    label: 'Economic Calendar (둘 중 하나만 설정)',
    fields: [
      { key: 'FMP_API_KEY',           label: 'FMP API Key (무료 — 권장)',          type: 'password' },
      { key: 'FINNHUB_API_KEY',       label: 'Finnhub API Key (유료 플랜 필요)',    type: 'password' },
      { key: 'CALENDAR_ALERT_WINDOW', label: '사전 알림 (분, 기본 30)',             type: 'text' },
    ],
  },
  {
    tab: 'mcp', label: 'MCP bridge — restart the bridge after saving', fields: [
      { key: 'CHARTNAGARI_URL', label: 'ChartNagari server URL (also Discord Took/Skipped link; restart main server)', type: 'text' },
      { key: 'CHARTNAGARI_TOKEN', label: 'Bridge API token', type: 'password' },
    ],
  },
  {
    tab: 'advanced', label: 'Alpaca paper adapter — restart separately; saving does not enable orders', fields: [
      { key: 'ALPACA_API_URL', label: 'Alpaca paper API URL', type: 'text' },
      { key: 'ALPACA_API_KEY', label: 'Alpaca API key', type: 'password' },
      { key: 'ALPACA_API_SECRET', label: 'Alpaca API secret', type: 'password' },
      { key: 'CHARTNAGARI_FEEDBACK_URL', label: 'Execution feedback URL', type: 'text' },
      { key: 'CHARTNAGARI_PLUGIN_SECRET', label: 'Plugin HMAC secret', type: 'password' },
      { key: 'CHARTNAGARI_PLUGIN_ID', label: 'Plugin ID', type: 'text' },
      { key: 'LISTEN_ADDR', label: 'Adapter listen address', type: 'text' },
      { key: 'ALPACA_DB_PATH', label: 'Adapter database path', type: 'text' },
      { key: 'ALPACA_NOTIONAL_PER_TRADE', label: 'Paper notional per trade (USD)', type: 'text' },
      { key: 'ALPACA_TIMESTAMP_SKEW_SEC', label: 'Signature clock tolerance (seconds)', type: 'text' },
    ],
  },
  {
    tab: 'ai',
    label: 'AI / LLM',
    fields: [
      { key: 'LLM_PROVIDER',      label: 'LLM Provider',      type: 'select', options: ['', 'anthropic', 'openai', 'groq', 'gemini', 'ollama'] },
      { key: 'ANTHROPIC_API_KEY', label: 'Anthropic API Key', type: 'password' },
      { key: 'OPENAI_API_KEY',    label: 'OpenAI API Key',    type: 'password' },
      { key: 'GROQ_API_KEY',      label: 'Groq API Key',      type: 'password' },
      { key: 'GEMINI_API_KEY',    label: 'Gemini API Key',    type: 'password' },
      { key: 'AI_MIN_SCORE',      label: 'AI Min Score',      type: 'text' },
      { key: 'LLM_LANGUAGE',      label: 'LLM Language',      type: 'select', options: ['en', 'ko', 'ja'] },
      { key: 'OLLAMA_HOST', label: 'Ollama host (restart required)', type: 'text' },
      { key: 'OLLAMA_MODEL', label: 'Ollama model (restart required)', type: 'text' },
      { key: 'OLLAMA_TIMEOUT_SEC', label: 'Ollama timeout (seconds)', type: 'text' },
    ],
  },
]

function LegacySettingsFrame({ enabled, title, explanation, children }: { enabled: boolean; title: string; explanation: string; children: ReactNode }) {
  return enabled ? <details className="ai-legacy-settings"><summary>{title}</summary><p>{explanation}</p>{children}</details> : <>{children}</>
}

export function SettingsTab({ uiMode, onSetUiMode, initialSection = 'general', channelsOnly = false, fieldKeys }: { uiMode: UIMode; onSetUiMode: (m: UIMode) => void; initialSection?: SettingsSection; channelsOnly?: boolean; fieldKeys?: string[] }) {
  const [statusRevision, setStatusRevision] = useState(0)
  const { t } = useTranslation()
  const ux = useUXCopy()
  const setup = useSetupCopy()
  const fieldLabel = (field: EnvField) => field.key === 'FMP_API_KEY' ? setup.fmp : field.key === 'FINNHUB_API_KEY' ? setup.finnhub : field.key === 'CALENDAR_ALERT_WINDOW' ? setup.window : field.key === 'FOREX_PROVIDER' ? t('forex.provider') : field.key === 'OANDA_TOKEN' ? t('forex.oandaToken') : field.key === 'OANDA_ENVIRONMENT' ? t('forex.environment') : field.label
  const [env, setEnv] = useState<EnvMap>({})
  const [edits, setEdits] = useState<EnvMap>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const [authToken, setAuthToken] = useState('')
  const [authMessage, setAuthMessage] = useState('')
  const [connectionTest, setConnectionTest] = useState<{ loading: boolean; result?: string; error?: string }>({ loading: false })
  const testForexConnection = async () => {
    setConnectionTest({ loading: true })
    try {
      const response = await fetch('/api/forex/test-connection', { method: 'POST' })
      if (!response.ok) throw new Error(await response.text())
      const result = await response.json() as { ok: boolean; message?: string }
      if (!result.ok) throw new Error(result.message || t('forex.connectionFailed'))
      setConnectionTest({ loading: false, result: result.message || t('forex.connectionOk') })
    } catch (e) { setConnectionTest({ loading: false, error: e instanceof Error ? e.message : t('forex.connectionFailed') }) }
  }
  const authorize = async () => {
    try {
      const response = await fetch('/api/auth/check', { method: 'POST', headers: { Authorization: `Bearer ${authToken}` } })
      if (!response.ok) throw new Error('Authentication failed. Enter the currently active API token.')
      setSessionToken(authToken)
      setAuthToken('')
      setAuthMessage('Authorized for this tab. Reloading forgets the token.')
      if (error) loadEnv() // a configured token also guards settings reads
    } catch (e) { setAuthMessage(e instanceof Error ? e.message : 'Authentication failed') }
  }

  const loadEnv = useCallback(() => {
    setLoading(true)
    setError('')
    fetch('/api/settings/config')
      .then(r => { if (!r.ok) throw new Error('Failed to load settings'); return r.json() })
      .then((data: EnvMap) => { setEnv(data); setEdits({}) })
      .catch(() => setError('Failed to load settings'))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { loadEnv() }, [loadEnv])

  const getValue = (key: string) => {
    if (key in edits) return edits[key]
    const v = env[key] ?? ''
    return v === ENV_SENTINEL ? '' : v
  }

  const getPlaceholder = (key: string, type: string) =>
    type === 'password' && env[key] === ENV_SENTINEL
      ? t('forex.configuredTokenPlaceholder')
      : ''

  const handleChange = (key: string, value: string) => {
    setEdits(prev => ({ ...prev, [key]: value }))
    setSaved(false)
  }

  const handleSave = async () => {
    setSaving(true)
    setError('')
    const payload: EnvMap = {}
    for (const group of ENV_GROUPS) {
      for (const field of group.fields) {
        const k = field.key
        if (k in edits) {
          const v = edits[k]
          payload[k] = v
        }
      }
    }
    try {
      const res = await fetch('/api/settings/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) throw new Error(await res.text())
      setSaved(true)
      setStatusRevision(v => v + 1)
      loadEnv()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div className="section"><p>Loading…</p></div>

  const sections: Array<{ id: SettingsSection; label: string }> = [
    { id: 'general',  label: t('settings.section_general') },
    { id: 'data',     label: t('settings.section_data') },
    { id: 'alerts',   label: t('settings.section_alerts') },
    { id: 'ai',       label: t('settings.section_ai') },
    { id: 'mcp',      label: t('settings.section_mcp') },
    { id: 'advanced', label: t('settings.section_advanced') },
  ]

  const groupsForSection = ENV_GROUPS.filter(g => g.tab === section).map(g => ({ ...g, fields: g.fields.filter(f => !fieldKeys || fieldKeys.includes(f.key)) })).filter(g => g.fields.length > 0)
  const showSaveButton = groupsForSection.length > 0
  const forexProvider = getValue('FOREX_PROVIDER') || 'auto'

  const tabBtnStyle = (active: boolean): React.CSSProperties => ({
    padding: '8px 14px',
    fontSize: '0.82rem',
    fontWeight: active ? 600 : 400,
    border: '1px solid rgba(91,146,121,0.25)',
    borderBottom: active ? '2px solid var(--accent)' : '1px solid rgba(91,146,121,0.25)',
    background: active ? 'rgba(91,146,121,0.1)' : 'transparent',
    color: active ? 'var(--text)' : 'var(--muted)',
    cursor: 'pointer',
    borderRadius: '4px 4px 0 0',
  })

  return (
    <div className="section">
      {/* 서브탭 네비 */}
      {error && <div role="alert"><p>{error}</p><button onClick={loadEnv}>{t('workspace.retry')}</button></div>}
      <details className="settings-auth"><summary>{ux.auth}</summary><div className="report-field settings-config-row">
        <label htmlFor="settings-current-token">Current API token — required only when server authentication is enabled</label>
        <input id="settings-current-token" className="report-input" type="password" autoComplete="off" value={authToken} onChange={e => setAuthToken(e.target.value)} />
        <button type="button" onClick={() => void authorize()}>Authorize changes</button>
        <button type="button" onClick={() => { setSessionToken(''); forgetRememberedConnection(); setAuthToken(''); setAuthMessage('Token forgotten.') }}>Forget token</button>
      </div>
      {authMessage && <p role="status">{authMessage}</p>}</details>
      {!channelsOnly && <div role="tablist" aria-label="Settings sections" style={{
        display: 'flex', gap: 4, marginBottom: '1.5rem', flexWrap: 'wrap',
        borderBottom: '1px solid rgba(91,146,121,0.2)',
      }}>
        {sections.map(s => (
          <button
            key={s.id}
            role="tab"
            aria-selected={section === s.id}
            type="button"
            onClick={() => setSection(s.id)}
            style={tabBtnStyle(section === s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>

      }
      {/* General 탭 전용: UI Mode */}
      {section === 'general' && (
        <div style={{ marginBottom: '2rem', paddingBottom: '1.5rem', borderBottom: '1px solid rgba(91,146,121,0.2)' }}>
          <p>{ux.general}</p>
          <LanguagePreference />
          <h3 style={{
            fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
            color: 'var(--accent)', marginBottom: '0.75rem',
          }}>{t('ui_mode')}</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '0.85rem' }}>
              <input type="radio" name="ui_mode" checked={uiMode === 'beginner'}
                onChange={() => onSetUiMode('beginner')} style={{ accentColor: 'var(--green)' }} />
              <span style={{ fontWeight: uiMode === 'beginner' ? 600 : 400 }}>{t('mode_beginner')}</span>
              <span style={{ color: 'var(--muted)', fontSize: '0.78rem' }}> — {t('mode_beginner_desc')}</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '0.85rem' }}>
              <input type="radio" name="ui_mode" checked={uiMode === 'expert'}
                onChange={() => onSetUiMode('expert')} style={{ accentColor: 'var(--green)' }} />
              <span style={{ fontWeight: uiMode === 'expert' ? 600 : 400 }}>{t('mode_expert')}</span>
              <span style={{ color: 'var(--muted)', fontSize: '0.78rem' }}> — {t('mode_expert_desc')}</span>
            </label>
          </div>
        </div>
      )}

      {section === 'ai' && <Suspense fallback={<p>{t('ai_setup.loading')}</p>}><AISetupWizard /></Suspense>}

      {/* env 필드 그룹 (general/data/alerts/ai) */}
      {showSaveButton && (
        <LegacySettingsFrame enabled={section === 'ai'} title={t('ai_setup.legacy_settings')} explanation={t('ai_setup.legacy_explain')}>
          <p style={{ marginBottom: '1.5rem', fontSize: '0.85rem', color: 'var(--muted)' }}>
            {section === 'data' ? t('forex.settingsRestart') : <>Changes are written to <code>config/settings.yaml</code>. <strong>Restart the server</strong> to apply.</>}
          </p>
          {saved && (
            <div className="save-success" style={{ marginBottom: '1rem' }}>
              <SettingsSavedNotice />
            </div>
          )}
          <SettingsRuntimeStatus fields={groupsForSection.flatMap(group => group.fields.map(field => ({ key: field.key, label: fieldLabel(field) })))} edits={edits} revision={statusRevision} />
          {groupsForSection.map(group => (
            <div key={group.label} style={{ marginBottom: '2rem' }}>
              <h3 style={{
                fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
                color: 'var(--accent)', marginBottom: '0.75rem',
                borderBottom: '1px solid rgba(91,146,121,0.2)', paddingBottom: '0.4rem',
              }}>{group.fields.some(f => f.key === 'FMP_API_KEY') ? setup.calendar : group.label}</h3>
              {group.label === 'Forex' && <p className="item-meta">{t('forex.providerIntro')}</p>}
              {group.fields.map(field => (
                <Fragment key={field.key}>
                <div className="report-field settings-config-row">
                  <label htmlFor={`setting-${field.key}`} style={{ fontSize: '0.82rem', color: 'var(--muted)', minWidth: '220px' }}>
                    {fieldLabel(field)}
                  </label>
                  {field.type === 'select' ? (
                    <select disabled={saving} id={`setting-${field.key}`} className="report-input" value={getValue(field.key)}
                      onChange={e => handleChange(field.key, e.target.value)}>
                      {(field.options ?? []).map(o => (
                        <option key={o} value={o}>{field.key === 'FOREX_PROVIDER' ? t(`forex.provider_${o}`) : field.key === 'OANDA_ENVIRONMENT' ? t(`forex.environment_${o}`) : o || '— auto —'}</option>
                      ))}
                    </select>
                  ) : (
                    <input disabled={saving} id={`setting-${field.key}`} className="report-input" type={field.type} value={getValue(field.key)}
                      placeholder={getPlaceholder(field.key, field.type)}
                      onChange={e => handleChange(field.key, e.target.value)} autoComplete="off" />
                  )}
                  {field.type === 'password' && env[field.key] === ENV_SENTINEL && (
                    <button disabled={saving} type="button" onClick={() => handleChange(field.key, '')}>{t('forex.clearField', { fieldLabel: fieldLabel(field) })}</button>
                  )}
                </div>
                {field.key === 'FOREX_PROVIDER' && <p className="item-meta forex-provider-note">{t(`forex.providerHelp_${forexProvider}`)}</p>}
                {field.key === 'OANDA_TOKEN' && <div className="forex-provider-note">
                  <p className="item-meta">{t('forex.oandaEligibility')}</p>
                  <p className="item-meta">{t('forex.japanEligibility')} <a href="https://help.oanda.jp/oanda/faq/show/808" target="_blank" rel="noopener noreferrer">{t('forex.japanEligibilityLink')}</a></p>
                </div>}
                </Fragment>
              ))}
              {group.label === 'Forex' && <div className="forex-connection-test">
                <p className="item-meta">{t('forex.saveEffect')}</p>
                <p className="item-meta">{t('forex.saveBeforeTest')}</p>
                <button type="button" disabled={connectionTest.loading || saving || ['FOREX_PROVIDER', 'OANDA_TOKEN', 'OANDA_ENVIRONMENT'].some(key => key in edits)} onClick={testForexConnection}>{t('forex.testConnection')}</button>
                {connectionTest.result && <p role="status">{connectionTest.result}</p>}
                {connectionTest.error && <p role="alert">{connectionTest.error}</p>}
              </div>}
            </div>
          ))}
        </LegacySettingsFrame>
      )}

      {section === 'alerts' && <p>{ux.alertHelp}</p>}

      {/* MCP 탭 */}
      {section === 'mcp' && (
        <MCPSettings
          apiToken={(edits['API_TOKEN'] || env['API_TOKEN'] || '') === ENV_SENTINEL
            ? '<YOUR_API_TOKEN>'
            : (edits['API_TOKEN'] || env['API_TOKEN'] || '<YOUR_API_TOKEN>')}
          endpointURL={`${window.location.protocol}//${window.location.host}/api/mcp`}
          toolNames={['list_watchlist','get_analysis','get_signal_history','get_ohlcv','get_economic_calendar']}
        />
      )}

      {/* Advanced 탭 */}
      {section === 'advanced' && <DataManagementSection />}
      {((section !== 'ai' && showSaveButton) || Object.keys(edits).length > 0 || saved) && <div className="settings-save-bar"><span>{Object.keys(edits).length ? ux.pending : saved ? ux.saved : ux.unchanged}</span><button className="run-btn" onClick={handleSave} disabled={saving || !Object.keys(edits).length}>
        {saving ? 'Saving…' : 'Save'}
      </button></div>}
    </div>
  )
}

// ── Data Management Section ──────────────────────────────────────────────────

function DataManagementSection() {
  const { t } = useTranslation()
  const [restoreMsg, setRestoreMsg] = useState('')
  const [importMsg, setImportMsg] = useState('')

  const handleRestoreDB = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (!window.confirm(t('restore_confirm'))) {
      e.target.value = ''
      return
    }
    const form = new FormData()
    form.append('file', file)
    try {
      const res = await fetch('/api/restore/db', { method: 'POST', body: form })
      if (!res.ok) throw new Error(await res.text())
      setRestoreMsg(t('restore_success'))
    } catch (err: unknown) {
      setRestoreMsg(err instanceof Error ? err.message : 'Restore failed')
    }
    e.target.value = ''
  }

  const handleImportSettings = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      const res = await fetch('/api/settings/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      })
      if (!res.ok) throw new Error(await res.text())
      setImportMsg(t('import_success'))
    } catch (err: unknown) {
      setImportMsg(err instanceof Error ? err.message : 'Import failed')
    }
    e.target.value = ''
  }

  return (
    <div style={{ marginTop: '2.5rem' }}>
      <h3 style={{
        fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em',
        color: 'var(--accent)', marginBottom: '0.75rem',
        borderBottom: '1px solid rgba(91,146,121,0.2)', paddingBottom: '0.4rem',
      }}>
        {t('data_management')}
      </h3>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
        <a href="/api/backup/db" className="tab-btn" style={{ textDecoration: 'none' }}>
          {t('download_backup')}
        </a>
        <label className="tab-btn" style={{ cursor: 'pointer' }}>
          {t('restore_db')}
          <input type="file" accept=".db" style={{ display: 'none' }} onChange={handleRestoreDB} />
        </label>
      </div>

      {restoreMsg && (
        <div className="save-success" style={{ marginBottom: '1rem' }}>
          {restoreMsg}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
        <a href="/api/signals/export?format=csv" className="tab-btn" style={{ textDecoration: 'none' }}>
          {t('export_signals')}
        </a>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
        <a href="/api/settings/export" className="tab-btn" style={{ textDecoration: 'none' }}>
          {t('export_settings')}
        </a>
        <label className="tab-btn" style={{ cursor: 'pointer' }}>
          {t('import_settings')}
          <input type="file" accept=".json" style={{ display: 'none' }} onChange={handleImportSettings} />
        </label>
      </div>

      {importMsg && (
        <div className="save-success" style={{ marginBottom: '1rem' }}>
          {importMsg}
        </div>
      )}
    </div>
  )
}

// ── Price Alerts Tab ──────────────────────────────────────────────────────────

function PriceAlertsTab() {
  const { t } = useTranslation()
  const { symbol: workspaceSymbol } = useWorkspace()
  const [alerts, setAlerts] = useState<PriceAlert[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [symbol, setSymbol] = useState(workspaceSymbol)
  const [target, setTarget] = useState('')
  const [condition, setCondition] = useState<'above' | 'below'>('above')
  const [note, setNote] = useState('')
  const [adding, setAdding] = useState(false)

  const reload = useCallback(() => {
    apiFetch<PriceAlert[]>('/price-alerts')
      .then(setAlerts)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { reload() }, [reload])

  // Auto-refresh every 30 seconds
  useEffect(() => {
    const id = setInterval(() => {
      apiFetch<PriceAlert[]>('/price-alerts')
        .then(setAlerts)
        .catch(() => {/* silently ignore refresh errors */})
    }, 30_000)
    return () => clearInterval(id)
  }, [])

  const add = useCallback(async () => {
    if (!symbol.trim() || !target.trim()) return
    const targetNum = parseFloat(target)
    if (isNaN(targetNum) || targetNum <= 0) {
      setError(t('invalid_target_price'))
      return
    }
    setAdding(true)
    setError('')
    try {
      await apiFetch<{ id: number }>('/price-alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: symbol.trim().toUpperCase(), target: targetNum, condition, note: note.trim() }),
      })
      setSymbol('')
      setTarget('')
      setCondition('above')
      setNote('')
      setSuccess(t('price_alert_added'))
      setTimeout(() => setSuccess(''), 2000)
      reload()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('add_failed'))
    } finally {
      setAdding(false)
    }
  }, [symbol, target, condition, note, reload, t])

  const remove = useCallback(async (id: number) => {
    try {
      await apiFetch<null>(`/price-alerts/${id}`, { method: 'DELETE' })
      setAlerts((prev) => prev.filter((a) => a.ID !== id))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('delete_failed'))
    }
  }, [t])

  const fmtPrice = (n: number) => {
    if (n >= 1000) return '$' + n.toLocaleString()
    if (n >= 1) return '$' + n.toFixed(2)
    return '$' + n.toPrecision(4)
  }

  if (loading) return <p className="loading">{t('loading')}</p>

  return (
    <>
      <p className="section-title">{t('price_alerts')}</p>

      {error && <p className="error-msg" style={{ marginBottom: 12 }}>{error}</p>}
      {success && <p style={{ color: 'var(--green)', marginBottom: 12, fontSize: '0.85rem' }}>{success}</p>}

      <div className="add-symbol-form">
        <input
          className="symbol-input"
          placeholder={t('symbol_placeholder_nvda')}
          value={symbol}
          onChange={(e) => setSymbol(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <select
          className="chart-select"
          value={condition}
          onChange={(e) => setCondition(e.target.value as 'above' | 'below')}
        >
          <option value="above">{t('condition_above')}</option>
          <option value="below">{t('condition_below')}</option>
        </select>
        <input
          className="symbol-input"
          type="number"
          placeholder={t('target_price')}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          step="any"
          min="0"
        />
        <input
          className="symbol-input"
          placeholder={t('note_optional')}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button className="run-btn" onClick={add} disabled={adding || !symbol.trim() || !target.trim()}>
          {adding ? '...' : t('add')}
        </button>
      </div>

      <p className="section-title" style={{ marginTop: 24 }}>{t('registered_alerts')}</p>

      {alerts.length === 0 && <p className="loading">{t('no_price_alerts')}</p>}

      {alerts.map((alert) => (
        <div key={alert.ID} className="item">
          <div>
            <div className="item-name">
              <span className={`badge ${alert.Triggered ? 'badge-stock' : 'badge-crypto'}`}>
                {alert.Triggered ? t('triggered') : t('active')}
              </span>
              {alert.Symbol}
            </div>
            <div className="item-meta">
              {alert.Condition === 'above' ? '≥' : '≤'} {fmtPrice(alert.Target)}
              {alert.Note && ` — ${alert.Note}`}
            </div>
            <div className="item-meta" style={{ fontSize: '0.7rem' }}>
              {new Date(alert.CreatedAt).toLocaleString()}
              {alert.TriggeredAt && ` → ${new Date(alert.TriggeredAt).toLocaleString()}`}
            </div>
          </div>
          <button className="remove-btn" onClick={() => remove(alert.ID)} title={t('delete')}>✕</button>
        </div>
      ))}
    </>
  )
}

// ── root ──────────────────────────────────────────────────────────────────────

const CONFIG_TABS: Tab[] = ['symbols', 'rules', 'alert', 'price-alerts', 'report', 'status', 'settings']



// ── Calendar Tab ─────────────────────────────────────────────────────────────

interface EconomicEvent {
  ID: number
  EventTime: string
  Country: string
  Event: string
  Impact: string
  Actual: string
  Forecast: string
  Previous: string
  Unit: string
}

function calendarDateHeader(dateKey: string, t: (key: string) => string): string {
  const today = new Date()
  const todayStr = today.toISOString().slice(0, 10)
  const tomorrowStr = new Date(today.getTime() + 86400000).toISOString().slice(0, 10)
  const yesterdayStr = new Date(today.getTime() - 86400000).toISOString().slice(0, 10)
  const label = new Date(dateKey + 'T00:00:00').toLocaleDateString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric',
  })
  if (dateKey === todayStr) return `${t('calendar_today')} — ${label}`
  if (dateKey === tomorrowStr) return `${t('calendar_tomorrow')} — ${label}`
  if (dateKey === yesterdayStr) return `${t('calendar_yesterday')} — ${label}`
  return label
}

const calendarSettingsKeys = ['FMP_API_KEY', 'FINNHUB_API_KEY', 'CALENDAR_ALERT_WINDOW']

function useSetupCopy() {
  const { i18n } = useTranslation()
  const texts = {
    en: { calendar: 'Configure calendar', ai: 'Configure AI / LLM', empty: 'No events were returned for the selected period. Check provider configuration, account access and collection status below. An empty calendar alone does not prove that a key is missing.', help: 'Configure a provider below. Saving does not fetch data or restart the server. After restarting the server, refresh the calendar to check collection.', fmp: 'FMP API Key', finnhub: 'Finnhub API Key', window: 'Advance alert window (minutes)' },
    ko: { calendar: '캘린더 설정', ai: 'AI / LLM 설정', empty: '조회 기간에 반환된 일정이 없습니다. 아래에서 제공자 설정·계정 권한·수집 상태를 확인하세요. 일정이 없다는 사실만으로 키가 없다고 판단할 수는 없습니다.', help: '아래에서 제공자를 설정하세요. 저장만으로 수집하거나 서버를 재시작하지 않습니다. 서버 재시작 후 캘린더를 새로고침해 수집 여부를 확인하세요.', fmp: 'FMP API Key', finnhub: 'Finnhub API Key', window: '사전 알림 시간 (분)' },
    ja: { calendar: 'カレンダー設定', ai: 'AI / LLM設定', empty: '対象期間のイベントが返されませんでした。以下でプロバイダー設定・アカウント権限・収集状況を確認してください。空のカレンダーだけではキーの有無は判断できません。', help: '以下でプロバイダーを設定してください。保存だけでは収集やサーバー再起動は行いません。再起動後にカレンダーを更新して収集を確認してください。', fmp: 'FMP API Key', finnhub: 'Finnhub API Key', window: '事前通知時間（分）' },
  }
  return texts[i18n.language.startsWith('ko') ? 'ko' : i18n.language.startsWith('ja') ? 'ja' : 'en']
}

export function ContextSettings({ kind, uiMode, onSetUiMode }: { kind: 'calendar' | 'ai'; uiMode: UIMode; onSetUiMode: (m: UIMode) => void }) {
  const copy = useSetupCopy()
  const [opened, setOpened] = useState(false)
  return <details className="context-settings" onToggle={e => { if (e.currentTarget.open) setOpened(true) }}>
    <summary>{copy[kind]}</summary>
    {opened && <SettingsTab uiMode={uiMode} onSetUiMode={onSetUiMode} initialSection={kind === 'calendar' ? 'data' : 'ai'} channelsOnly fieldKeys={kind === 'calendar' ? calendarSettingsKeys : undefined} />}
  </details>
}

export function CalendarTab({ uiMode = 'beginner', onSetUiMode = () => {} }: { uiMode?: UIMode; onSetUiMode?: (m: UIMode) => void }) {
  const { t } = useTranslation()
  const copy = useSetupCopy()
  const ux = useUXCopy()
  const [events, setEvents] = useState<EconomicEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState(false)
  const requestRef = useRef<AbortController | null>(null)

  const fetchEvents = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setFetchError(false)
    const now = new Date()
    const from = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10)
    const to = new Date(now.getTime() + 7 * 86400000).toISOString().slice(0, 10)
    apiFetch<EconomicEvent[]>(`/calendar?from=${from}&to=${to}`, { signal: controller.signal })
      .then((data) => { if (!Array.isArray(data)) throw new Error('Invalid calendar response'); if (!controller.signal.aborted) setEvents(data) })
      .catch(() => { if (!controller.signal.aborted) { setEvents([]); setFetchError(true) } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
  }, [])

  useEffect(() => {
    fetchEvents()
    const id = setInterval(fetchEvents, 5 * 60 * 1000)
    return () => { clearInterval(id); requestRef.current?.abort() }
  }, [fetchEvents])

  const grouped: Record<string, EconomicEvent[]> = {}
  for (const ev of events) {
    const dateKey = ev.EventTime.slice(0, 10)
    ;(grouped[dateKey] ??= []).push(ev)
  }

  const now = new Date()

  return (
    <>
      <p className="section-title">{t('calendar')}</p>
      <ContextSettings kind="calendar" uiMode={uiMode} onSetUiMode={onSetUiMode} />
      <CalendarCollectionStatus />
      <p>{copy.help}</p>
      <button disabled={loading} onClick={() => { setLoading(true); fetchEvents() }}>{fetchError ? t('calendar_retry') : ux.refresh}</button>
      {loading && <p role="status">{t('loading')}</p>}
      {fetchError && <p role="alert">{t('calendar_load_error')}</p>}
      {!loading && !fetchError && events.length === 0 && <div className="calendar-empty"><p className="calendar-empty-title">{t('calendar_no_data')}</p><p>{copy.empty}</p></div>}
      {Object.entries(grouped)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, items]) => (
          <div key={date}>
            <div className="calendar-date-header">{calendarDateHeader(date, t)}</div>
            {items.map((ev) => {
              const evTime = new Date(ev.EventTime)
              const timeStr = evTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              const isPast = evTime < now
              const impactClass =
                ev.Impact === 'high' ? 'calendar-impact-high' :
                ev.Impact === 'medium' ? 'calendar-impact-medium' : 'calendar-impact-low'

              return (
                <div key={ev.ID} className="calendar-event">
                  <span className="calendar-time">{timeStr}</span>
                  <span className={impactClass} aria-label={`${t('calendar_impact_label')}: ${ev.Impact.toUpperCase()}`}>{ev.Impact.toUpperCase()}</span>
                  <span style={{ flex: 1 }}>{ev.Event} ({ev.Country})</span>
                  {ev.Actual ? (
                    <span className="calendar-actual">{ev.Actual}{ev.Unit}</span>
                  ) : isPast ? (
                    <span className="calendar-forecast">{t('calendar_released')}</span>
                  ) : (
                    <span className="calendar-forecast">{t('calendar_forecast_prefix')} {ev.Forecast}{ev.Unit}</span>
                  )}
                  <span className="calendar-forecast">{t('calendar_prev_prefix')} {ev.Previous}{ev.Unit}</span>
                </div>
              )
            })}
          </div>
        ))}
    </>
  )
}

export function App() {
  const [connectionVersion, setConnectionVersion] = useState(0)
  const [ready, setReady] = useState(() => !sessionStorage.getItem('chartnagari.selected-server') && !hasRememberedConnection())
  return <>{!DEMO_STATIC && <ConnectionPanel connected={ready} onDisconnect={() => setReady(false)} onConnect={() => { setReady(true); setConnectionVersion(v => v + 1) }} />}{(ready || DEMO_STATIC) && <WorkspaceProvider key={connectionVersion}><WorkspaceApp /></WorkspaceProvider>}</>
}

function WorkspaceApp() {
  const { t } = useTranslation()
  const { page: tab, navigate: setTab, symbol, timeframe } = useWorkspace()
  const [showOnboarding, setShowOnboarding] = useState(false)
  const [wsConnected, setWsConnected] = useState(false)
  const [liveSignal, setLiveSignal] = useState<SignalBar | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [uiMode, setUiMode] = useState<UIMode>(loadUIMode)
  const handleSetUiMode = useCallback((mode: UIMode) => {
    setUiMode(mode)
    localStorage.setItem(UI_MODE_KEY, mode)
  }, [])

  // WebSocket auto-reconnecting connection
  useEffect(() => {
    // No backend in the static demo build — skip the WS (shows offline badge).
    if (DEMO_STATIC) return
    let ws: WebSocket
    let reconnectTimer: ReturnType<typeof setTimeout>
    let signalTimer: ReturnType<typeof setTimeout>
    let disposed = false

    const connect = async () => {
      if (disposed) return
      try { ws = await createServerSocket() } catch {
        if (!disposed) reconnectTimer = setTimeout(connect, 3000)
        return
      }
      if (disposed) { ws.close(); return }
      wsRef.current = ws

      ws.onopen = () => setWsConnected(true)

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data)
          if (msg.type === 'signal' && msg.payload) {
            setLiveSignal(msg.payload as SignalBar)
            clearTimeout(signalTimer)
            signalTimer = setTimeout(() => setLiveSignal(null), 6000)
          }
        } catch {}
      }

      ws.onclose = () => {
        if (disposed) return
        setWsConnected(false)
        reconnectTimer = setTimeout(connect, 3000)
      }

      ws.onerror = () => ws.close()
    }

    connect()
    return () => {
      disposed = true
      clearTimeout(reconnectTimer)
      clearTimeout(signalTimer)
      ws?.close()
    }
  }, [])

  // Show onboarding modal on first run (no localStorage key set)
  useEffect(() => {
    if (DEMO_STATIC) return
    const done = localStorage.getItem(ONBOARDING_DONE_KEY)
    if (!done) setShowOnboarding(true)
  }, [])

  const handleGoToSettings = () => setTab('settings')

  return (
    <div className="container workspace-shell">
      <a className="skip-link" href="#workspace-main">{t('workspace.skip')}</a>
      <header className="workspace-header">
        <div className="workspace-brand"><span>Chart</span> Nagari<small>{t('workspace.terminal')}</small></div>
        <div className="workspace-tools">
          <ExperienceMode mode={uiMode} onChange={handleSetUiMode} />
          <span className={'connection-state' + (wsConnected || DEMO_STATIC ? ' connected' : '')} role="status">
            <span aria-hidden="true">●</span> {DEMO_STATIC ? t('forex.demoSample') : t(wsConnected ? 'workspace.connected' : 'workspace.disconnected')}
          </span>
          <label className="language-control"><span className="sr-only">{t('language')}</span>
            <select value={i18n.language.split('-')[0]} onChange={e => { i18n.changeLanguage(e.target.value); localStorage.setItem('language', e.target.value) }}>
              <option value="en">English</option><option value="ko">한국어</option><option value="ja">日本語</option>
            </select>
          </label>
        </div>
      </header>
      <WorkspaceNav mode={uiMode} />
      <main id="workspace-main" tabIndex={-1} className={'workspace-main' + (CONFIG_TABS.includes(tab) ? ' workspace-narrow' : '')}>
        <div className="page-heading">
          <div><p className="page-eyebrow">{t('workspace.terminal')}</p><h1>{t(pageKeys[tab])}</h1></div>
          {symbol && <span className="context-badge">{symbol}<span>{timeframe}</span></span>}
        </div>
        <ChunkErrorBoundary>
        <Suspense fallback={null}>
        {tab === 'chart' && <ChartTab uiMode={uiMode} />}
        {tab === 'analysis' && <><ContextSettings kind="ai" uiMode={uiMode} onSetUiMode={handleSetUiMode} /><AnalysisTab /></>}
        {tab === 'backtest' && <BacktestTab uiMode={uiMode} />}
        {tab === 'performance' && <PerformanceTab />}
        {tab === 'paper' && <PaperTab />}
        {tab === 'history' && <HistoryTab uiMode={uiMode} />}
        {tab === 'symbols' && <SymbolsTab />}
        {tab === 'rules' && <RulesTab />}
        {tab === 'alert' && <AlertHub key={tab} uiMode={uiMode} onSetUiMode={handleSetUiMode} />}
        {tab === 'report' && <ReportTab />}
        {tab === 'status' && <StatusTab />}
        {tab === 'settings' && <SettingsTab uiMode={uiMode} onSetUiMode={handleSetUiMode} />}
        {tab === 'price-alerts' && <AlertHub key={tab} uiMode={uiMode} onSetUiMode={handleSetUiMode} price />}
        {tab === 'calendar' && <CalendarTab uiMode={uiMode} onSetUiMode={handleSetUiMode} />}
        {tab === 'execution' && <ExecutionTab />}
        {tab === 'my-trades' && <MyTradesTab />}
        </Suspense>
        </ChunkErrorBoundary>
      </main>
      {showOnboarding && (
        <OnboardingModal
          onClose={() => setShowOnboarding(false)}
          onGoToSettings={handleGoToSettings}
        />
      )}
      {liveSignal && (
        <div className="ws-toast" onClick={() => setLiveSignal(null)}>
          <span className="ws-toast-dir" data-dir={liveSignal.direction}>{liveSignal.direction}</span>
          <strong>{liveSignal.symbol}</strong>
          <span>{liveSignal.rule}</span>
          <span className="ws-toast-score">
            {liveSignal.score?.toFixed(1)}
            {liveSignal.score != null && (
              <span style={{
                color: scoreColor(liveSignal.score),
                fontWeight: 600,
                fontSize: '0.7rem',
                marginLeft: 4
              }}>
                {scoreLabel(liveSignal.score)}
              </span>
            )}
          </span>
          <span className="ws-toast-close">×</span>
        </div>
      )}
    </div>
  )
}
