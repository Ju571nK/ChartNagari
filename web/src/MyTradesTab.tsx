/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari
 */

import { useEffect, useState, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { MarkActions, MarkStatus } from './MarkActions'

interface RollupRow {
  key: string
  took: number
  skipped: number
  wins: number
  losses: number
  bes: number
  hit_rate: number
  skip_rate: number
}

interface RollupResponse {
  by: string
  since: string
  rows: RollupRow[]
}

interface PendingRow {
  signal: { id: number; symbol: string; timeframe: string; rule: string; direction: string; score: number; created_at: string }
  mark: null
}

interface MarkedRow {
  signal: PendingRow['signal']
  mark: { status: MarkStatus; took_at: number | null; outcome_at: number | null; updated_at: number }
}

type Subtab = 'rollup' | 'pending' | 'history'
type GroupBy = 'rule' | 'symbol' | 'methodology' | 'timeframe'

const PERIODS: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90, '365d': 365, all: 36500 }

function initialSubtab(): Subtab {
  return new URLSearchParams(window.location.search).get('marks') === 'pending' ? 'pending' : 'rollup'
}

function writeMarksQuery(subtab: Subtab) {
  const url = new URL(window.location.href)
  if (subtab === 'pending') url.searchParams.set('marks', 'pending')
  else url.searchParams.delete('marks')
  window.history.replaceState(null, '', url)
}

export function MyTradesTab() {
  const { t } = useTranslation()
  const [subtab, setSubtab] = useState<Subtab>(initialSubtab)
  const [groupBy, setGroupBy] = useState<GroupBy>('rule')
  const [period, setPeriod] = useState<keyof typeof PERIODS>('30d')
  const [rollup, setRollup] = useState<RollupResponse | null>(null)
  const [pending, setPending] = useState<PendingRow[]>([])
  const [history, setHistory] = useState<MarkedRow[]>([])
  const [version, setVersion] = useState(0)  // bump to force refetch after marking

  const sinceISO = useCallback(() => {
    const days = PERIODS[period]
    const d = new Date(Date.now() - days * 24 * 3600 * 1000)
    return d.toISOString()
  }, [period])

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({ since: sinceISO() })
    if (subtab === 'rollup') query.set('by', groupBy)
    else query.set('limit', '200')
    const endpoint = subtab === 'history' ? 'recent' : subtab
    setLoading(true)
    setError('')
    setRollup(null)
    setPending([])
    setHistory([])
    fetch('/api/marks/' + endpoint + '?' + query, { signal: controller.signal })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
      .then(data => {
        if (controller.signal.aborted) return
        if (subtab === 'rollup') setRollup(data)
        else if (subtab === 'pending') setPending(data ?? [])
        else setHistory(data ?? [])
      })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [subtab, groupBy, sinceISO, version])

  const refresh = () => setVersion(v => v + 1)

  return (
    <div style={{ padding: 12 }}>
      {loading && <p className="state-message" role="status">{t('loading')}</p>}
      {error && <div className="state-message" role="alert"><p>{t('error')}: {error}</p><button onClick={refresh}>{t('workspace.retry')}</button></div>}

      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        {(['rollup', 'pending', 'history'] as Subtab[]).map(s => (
          <button
            key={s}
            onClick={() => { setSubtab(s); writeMarksQuery(s) }}
            style={{
              padding: '6px 12px',
              border: '1px solid var(--mint)',
              background: subtab === s ? 'var(--mint)' : 'transparent',
              color: subtab === s ? 'var(--bg)' : 'var(--text)',
              borderRadius: 4,
              cursor: 'pointer',
            }}
          >
            {t(`my_trades.subtab.${s}`)}
          </button>
        ))}

        <select
          aria-label="period"
          value={period}
          onChange={e => setPeriod(e.target.value as keyof typeof PERIODS)}
          style={{ marginLeft: 'auto' }}
        >
          {(['7d', '30d', '90d', '365d', 'all'] as const).map(p => (
            <option key={p} value={p}>{t(`my_trades.period.${p}`)}</option>
          ))}
        </select>
      </div>

      {subtab === 'rollup' && (
        <RollupView rollup={rollup} groupBy={groupBy} setGroupBy={setGroupBy} t={t} />
      )}
      {!loading && !error && subtab === 'pending' && (
        <PendingView rows={pending} onMarked={refresh} t={t} />
      )}
      {!loading && !error && subtab === 'history' && (
        <HistoryView rows={history} onMarked={refresh} t={t} />
      )}
    </div>
  )
}

function RollupView({ rollup, groupBy, setGroupBy, t }: {
  rollup: RollupResponse | null
  groupBy: GroupBy
  setGroupBy: (g: GroupBy) => void
  t: (k: string) => string
}) {
  return (
    <>
      <label style={{ display: 'inline-block', marginBottom: 8 }}>
        groupBy:&nbsp;
        <select
          aria-label="groupBy"
          value={groupBy}
          onChange={e => setGroupBy(e.target.value as GroupBy)}
        >
          {(['rule', 'symbol', 'methodology', 'timeframe'] as GroupBy[]).map(g => (
            <option key={g} value={g}>{t(`my_trades.groupby.${g}`)}</option>
          ))}
        </select>
      </label>
      {rollup && rollup.rows.length === 0 && (
        <p style={{ color: 'var(--muted)' }}>{t('my_trades.empty.history')}</p>
      )}
      {rollup && rollup.rows.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th align="left">{t(`my_trades.groupby.${groupBy}`)}</th>
              <th>{t('my_trades.summary.took')}</th>
              <th>Win</th>
              <th>Loss</th>
              <th>BE</th>
              <th>{t('my_trades.column.hit_rate')}</th>
              <th>{t('my_trades.column.skip_rate')}</th>
            </tr>
          </thead>
          <tbody>
            {rollup.rows.map(r => (
              <tr key={r.key} style={{ borderTop: '1px solid var(--border)' }}>
                <td>{r.key}</td>
                <td align="right">{r.took}</td>
                <td align="right">{r.wins}</td>
                <td align="right">{r.losses}</td>
                <td align="right">{r.bes}</td>
                <td align="right">{(r.hit_rate * 100).toFixed(1)}%</td>
                <td align="right">{(r.skip_rate * 100).toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  )
}

function PendingView({ rows, onMarked, t }: { rows: PendingRow[]; onMarked: () => void; t: (k: string) => string }) {
  if (rows.length === 0) {
    return <p style={{ color: 'var(--muted)' }}>{t('my_trades.empty.pending')}</p>
  }
  return (
    <ul style={{ listStyle: 'none', padding: 0 }}>
      {rows.map(({ signal }) => (
        <li key={signal.id} style={{ padding: 8, borderBottom: '1px solid var(--border)' }}>
          <strong>{signal.symbol}</strong> · {signal.timeframe} · {signal.rule} · score {signal.score.toFixed(1)}
          {' '}<MarkActions signalId={signal.id} status="PENDING" onMarked={onMarked} />
        </li>
      ))}
    </ul>
  )
}

function HistoryView({ rows, onMarked, t }: { rows: MarkedRow[]; onMarked: () => void; t: (k: string) => string }) {
  if (rows.length === 0) {
    return <p style={{ color: 'var(--muted)' }}>{t('my_trades.empty.history')}</p>
  }
  return (
    <ul style={{ listStyle: 'none', padding: 0 }}>
      {rows.map(({ signal, mark }) => (
        <li key={signal.id} style={{ padding: 8, borderBottom: '1px solid var(--border)' }}>
          <strong>{signal.symbol}</strong> · {signal.timeframe} · {signal.rule} · <em>{mark.status}</em>
          {' '}<MarkActions signalId={signal.id} status={mark.status} onMarked={onMarked} />
        </li>
      ))}
    </ul>
  )
}
