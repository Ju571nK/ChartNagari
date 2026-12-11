// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

// Package storage manages the SQLite database for OHLCV data persistence.
package storage

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite" // pure-Go SQLite driver (CGO_ENABLED=0 compatible)
)

// DB wraps the SQLite database connection.
type DB struct {
	conn *sql.DB
}

// New opens (or creates) the SQLite database at dbPath and applies the schema.
func New(dbPath string) (*DB, error) {
	// Create data directory if absent
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, fmt.Errorf("failed to create DB directory: %w", err)
	}

	conn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("SQLite connection failed: %w", err)
	}

	// WAL mode: improved concurrent read/write performance
	if _, err := conn.Exec("PRAGMA journal_mode=WAL;"); err != nil {
		return nil, fmt.Errorf("failed to set WAL mode: %w", err)
	}
	// busy_timeout: retry for up to 5s before returning SQLITE_BUSY.
	// Required: Fetcher, Watcher, Tiingo, Pipeline all write concurrently.
	if _, err := conn.Exec("PRAGMA busy_timeout = 5000;"); err != nil {
		return nil, fmt.Errorf("failed to set busy_timeout: %w", err)
	}

	db := &DB{conn: conn}
	if err := db.migrate(); err != nil {
		return nil, fmt.Errorf("schema migration failed: %w", err)
	}

	return db, nil
}

// Close closes the database connection.
func (db *DB) Close() error {
	return db.conn.Close()
}

// Conn returns the underlying *sql.DB for direct use.
func (db *DB) Conn() *sql.DB {
	return db.conn
}

// migrate applies the initial database schema.
func (db *DB) migrate() error {
	schema := `
	-- Versioned, first-observed rule opportunities, before all pipeline filters.
	CREATE TABLE IF NOT EXISTS htf_opportunities (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		version INTEGER NOT NULL,
		symbol TEXT NOT NULL,
		timeframe TEXT NOT NULL CHECK(timeframe IN ('1H','4H')),
		rule TEXT NOT NULL,
		direction TEXT NOT NULL CHECK(direction IN ('LONG','SHORT')),
		bar_open_time INTEGER NOT NULL,
		observed_at INTEGER NOT NULL,
		original_score REAL NOT NULL,
		raw_htf_trend TEXT NOT NULL,
		effective_htf_trend TEXT NOT NULL,
		atr_percentile REAL NOT NULL CHECK(atr_percentile >= -1 AND atr_percentile <= 100),
		snapshot TEXT NOT NULL,
		UNIQUE(version, symbol, timeframe, rule, direction, bar_open_time)
	);
	CREATE INDEX IF NOT EXISTS idx_htf_opportunities_lookup
		ON htf_opportunities(symbol, timeframe, observed_at);

	CREATE TABLE IF NOT EXISTS htf_outcomes (
		opportunity_id INTEGER NOT NULL,
		policy TEXT NOT NULL,
		status TEXT NOT NULL CHECK(status IN ('pending','missing_data','complete')),
		checked_at INTEGER NOT NULL,
		entry_time INTEGER,
		exit_time INTEGER,
		entry_price REAL,
		exit_price REAL,
		gross_return REAL,
		net_return REAL,
		PRIMARY KEY(opportunity_id, policy),
		CHECK((status = 'complete' AND gross_return IS NOT NULL AND net_return IS NOT NULL
			AND entry_price > 0 AND exit_price > 0 AND exit_time > entry_time)
			OR (status != 'complete' AND gross_return IS NULL AND net_return IS NULL))
	);
	CREATE INDEX IF NOT EXISTS idx_htf_outcomes_retry ON htf_outcomes(policy, status, checked_at);

	CREATE TABLE IF NOT EXISTS ohlcv (
		id        INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol    TEXT    NOT NULL,
		timeframe TEXT    NOT NULL,
		open_time INTEGER NOT NULL,  -- Unix milliseconds
		open      REAL    NOT NULL,
		high      REAL    NOT NULL,
		low       REAL    NOT NULL,
		close     REAL    NOT NULL,
		volume    REAL    NOT NULL,
		source    TEXT    NOT NULL DEFAULT 'binance', -- 'binance' | 'yahoo'
		UNIQUE(symbol, timeframe, open_time)
	);

	CREATE INDEX IF NOT EXISTS idx_ohlcv_lookup
		ON ohlcv(symbol, timeframe, open_time DESC);

	-- Alert cooldown tracking table (used in Phase 1-7)
	CREATE TABLE IF NOT EXISTS alert_history (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol     TEXT    NOT NULL,
		rule_name  TEXT    NOT NULL,
		sent_at    INTEGER NOT NULL  -- Unix seconds
	);

	CREATE INDEX IF NOT EXISTS idx_alert_history_lookup
		ON alert_history(symbol, rule_name, sent_at DESC);

	-- Signal persistence table (Phase 2-3 chart dashboard)
	CREATE TABLE IF NOT EXISTS signals (
		id                 INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol             TEXT    NOT NULL,
		timeframe          TEXT    NOT NULL,
		rule               TEXT    NOT NULL,
		direction          TEXT    NOT NULL,
		score              REAL    NOT NULL,
		message            TEXT    NOT NULL DEFAULT '',
		ai_interpretation  TEXT    NOT NULL DEFAULT '',
		created_at         INTEGER NOT NULL  -- Unix seconds
	);

	CREATE INDEX IF NOT EXISTS idx_signals_lookup
		ON signals(symbol, created_at DESC);

	-- Paper trading positions table
	CREATE TABLE IF NOT EXISTS paper_positions (
		id          INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol      TEXT    NOT NULL,
		timeframe   TEXT    NOT NULL,
		rule        TEXT    NOT NULL,
		direction   TEXT    NOT NULL,
		entry_price REAL    NOT NULL,
		tp          REAL    NOT NULL,
		sl          REAL    NOT NULL,
		entry_time  INTEGER NOT NULL,
		exit_price  REAL    NOT NULL DEFAULT 0,
		exit_time   INTEGER NOT NULL DEFAULT 0,
		status      TEXT    NOT NULL DEFAULT 'OPEN',
		pnl_pct     REAL    NOT NULL DEFAULT 0
	);

	CREATE INDEX IF NOT EXISTS idx_paper_positions_lookup
		ON paper_positions(symbol, status, entry_time DESC);

	-- AI analysis history table
	CREATE TABLE IF NOT EXISTS analysis_history (
		id          INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol      TEXT    NOT NULL,
		final       TEXT    NOT NULL,  -- 'BULL' | 'BEAR' | 'SIDEWAYS'
		confidence  TEXT    NOT NULL,  -- 'HIGH' | 'MEDIUM' | 'LOW'
		bull_pct    REAL    NOT NULL,
		bear_pct    REAL    NOT NULL,
		sideways_pct REAL   NOT NULL,
		result_json TEXT    NOT NULL,  -- full ScenarioResult JSON
		created_at  INTEGER NOT NULL   -- Unix seconds
	);

	CREATE INDEX IF NOT EXISTS idx_analysis_history_lookup
		ON analysis_history(symbol, created_at DESC);

	-- Price target alerts (user-defined price level notifications)
	CREATE TABLE IF NOT EXISTS price_alerts (
		id           INTEGER PRIMARY KEY AUTOINCREMENT,
		symbol       TEXT    NOT NULL,
		target       REAL    NOT NULL,
		condition    TEXT    NOT NULL DEFAULT 'above',  -- 'above' | 'below'
		note         TEXT    NOT NULL DEFAULT '',
		triggered    INTEGER NOT NULL DEFAULT 0,        -- 0=active, 1=triggered
		created_at   INTEGER NOT NULL,
		triggered_at INTEGER NOT NULL DEFAULT 0         -- Unix seconds; 0=not yet
	);

	CREATE INDEX IF NOT EXISTS idx_price_alerts_active
		ON price_alerts(symbol, triggered);

	-- Economic calendar events (fetched from Finnhub, cached locally)
	CREATE TABLE IF NOT EXISTS economic_events (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		event_time INTEGER NOT NULL,   -- Unix seconds (UTC)
		country    TEXT    NOT NULL,   -- "US"
		event      TEXT    NOT NULL,   -- "CPI (MoM)"
		impact     TEXT    NOT NULL,   -- "high" | "medium" | "low"
		actual     TEXT    NOT NULL DEFAULT '',
		forecast   TEXT    NOT NULL DEFAULT '',
		previous   TEXT    NOT NULL DEFAULT '',
		unit       TEXT    NOT NULL DEFAULT '',
		alerted    INTEGER NOT NULL DEFAULT 0,  -- 1 = pre-event alert already sent
		fetched_at INTEGER NOT NULL,
		UNIQUE(event_time, country, event)
	);

	CREATE INDEX IF NOT EXISTS idx_economic_events_time
		ON economic_events(event_time);

	-- Execution dispatcher dedup table (Phase 2 trade execution).
	-- Codex #2: single-statement INSERT OR IGNORE prevents TOCTOU race.
	-- key = symbol+":"+rule+":"+direction, bucket = floor(unix_ts / dedup_window_sec).
	CREATE TABLE IF NOT EXISTS execution_dedup (
		key            TEXT    NOT NULL,
		bucket         INTEGER NOT NULL,
		dispatched_at  INTEGER NOT NULL,  -- Unix seconds (UTC)
		UNIQUE(key, bucket)
	);

	CREATE INDEX IF NOT EXISTS idx_execution_dedup_cleanup
		ON execution_dedup(dispatched_at);

	-- Execution feedback idempotency table (Codex #4).
	-- Composite UNIQUE prevents duplicate ActiveCount decrements on plugin retries.
	CREATE TABLE IF NOT EXISTS feedback_idempotency (
		plugin_id    TEXT    NOT NULL,
		signal_id    TEXT    NOT NULL,
		order_id     TEXT    NOT NULL DEFAULT '',
		status       TEXT    NOT NULL,
		received_at  INTEGER NOT NULL,  -- Unix seconds (UTC)
		UNIQUE(plugin_id, signal_id, order_id, status)
	);

	CREATE INDEX IF NOT EXISTS idx_feedback_idempotency_lookup
		ON feedback_idempotency(plugin_id, signal_id);

	-- Execution runtime state (kill switch timestamp, config version, etc.).
	CREATE TABLE IF NOT EXISTS execution_state (
		key         TEXT    NOT NULL PRIMARY KEY,
		value       TEXT    NOT NULL,
		updated_at  INTEGER NOT NULL  -- Unix seconds (UTC)
	);

	-- Feedback read-path index for 24h window aggregation and list queries.
	CREATE INDEX IF NOT EXISTS idx_feedback_received_at
		ON feedback_idempotency(received_at);

	CREATE TABLE IF NOT EXISTS symbol_alert_overrides (
		symbol               TEXT PRIMARY KEY,
		score_threshold      REAL,
		cooldown_hours       INTEGER,
		alert_limit_per_day  INTEGER,
		timeframes           TEXT,
		allowed_rules        TEXT,
		updated_at           INTEGER NOT NULL
	);

	-- User-authored Telegram note text; separate from alert overrides so legacy
	-- override PUT/DELETE cannot erase message templates.
	CREATE TABLE IF NOT EXISTS symbol_message_templates (
		symbol TEXT PRIMARY KEY,
		long_template TEXT NOT NULL DEFAULT '',
		short_template TEXT NOT NULL DEFAULT '',
		updated_at INTEGER NOT NULL
	);

	-- Signal performance tracking (Phase: signal-performance-tracking).
	-- Lazy-created on first mark; absent row = implicit PENDING.
	CREATE TABLE IF NOT EXISTS signal_marks (
		signal_id      INTEGER PRIMARY KEY,
		status         TEXT    NOT NULL DEFAULT 'PENDING',
		took_at        INTEGER,
		outcome_at     INTEGER,
		outcome_pnl_r  REAL,
		notes          TEXT,
		tg_message_id  INTEGER,
		updated_at     INTEGER NOT NULL,
		FOREIGN KEY (signal_id) REFERENCES signals(id)
	);
	CREATE INDEX IF NOT EXISTS idx_signal_marks_status ON signal_marks(status);

	-- Coalesced reasons a signal did not become an alert.
	-- signal_id is NULL when the signal was never saved.
	CREATE TABLE IF NOT EXISTS alert_drops (
		symbol     TEXT NOT NULL,
		rule       TEXT NOT NULL,
		timeframe  TEXT NOT NULL,
		direction  TEXT NOT NULL,
		reason     TEXT NOT NULL,
		sender     TEXT NOT NULL DEFAULT '',
		score      REAL NOT NULL,
		threshold  REAL NOT NULL DEFAULT 0,
		signal_id  INTEGER,
		detail     TEXT NOT NULL DEFAULT '',
		count      INTEGER NOT NULL DEFAULT 1,
		first_seen DATETIME NOT NULL,
		last_seen  DATETIME NOT NULL,
		PRIMARY KEY (symbol, rule, timeframe, direction, reason, sender)
	);
	CREATE INDEX IF NOT EXISTS idx_alert_drops_last_seen ON alert_drops(last_seen DESC);
	CREATE INDEX IF NOT EXISTS idx_alert_drops_symbol_last ON alert_drops(symbol, last_seen DESC);
	`
	if _, err := db.conn.Exec(schema); err != nil {
		return err
	}
	for _, col := range []string{"asset_class TEXT NOT NULL DEFAULT ''", "pip_size REAL NOT NULL DEFAULT 0", "spread_pips REAL NOT NULL DEFAULT 0", "pnl_pips REAL NOT NULL DEFAULT 0", "data_provider TEXT NOT NULL DEFAULT ''", "provider_symbol TEXT NOT NULL DEFAULT ''", "source_identity TEXT NOT NULL DEFAULT ''", "data_proxy INTEGER NOT NULL DEFAULT 0", "suspended INTEGER NOT NULL DEFAULT 0", "suspension_reason TEXT NOT NULL DEFAULT ''"} {
		if _, err := db.conn.Exec(`ALTER TABLE paper_positions ADD COLUMN ` + col); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("paper_positions forex migration: %w", err)
		}
	}

	// Migrate existing DB: add ai_interpretation column
	if _, err := db.conn.Exec(
		`ALTER TABLE signals ADD COLUMN ai_interpretation TEXT NOT NULL DEFAULT ''`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("signals table migration failed: %w", err)
		}
	}

	// Migrate existing DB: add zone_low / zone_high columns for chart overlays
	if _, err := db.conn.Exec(
		`ALTER TABLE signals ADD COLUMN zone_low REAL NOT NULL DEFAULT 0`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("signals zone_low migration failed: %w", err)
		}
	}
	if _, err := db.conn.Exec(
		`ALTER TABLE signals ADD COLUMN zone_high REAL NOT NULL DEFAULT 0`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("signals zone_high migration failed: %w", err)
		}
	}

	// Migrate existing DB: add forward return tracking columns
	forwardReturnCols := []string{
		"forward_return_5d REAL NOT NULL DEFAULT 0",
		"forward_return_10d REAL NOT NULL DEFAULT 0",
		"forward_return_20d REAL NOT NULL DEFAULT 0",
		"forward_return_40d REAL NOT NULL DEFAULT 0",
	}
	for _, col := range forwardReturnCols {
		if _, err := db.conn.Exec(`ALTER TABLE signals ADD COLUMN ` + col); err != nil {
			if !strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("signals forward return migration failed: %w", err)
			}
		}
	}

	// Migrate existing DB: add htf_trend column for HTF context tracking (#32)
	if _, err := db.conn.Exec(
		`ALTER TABLE signals ADD COLUMN htf_trend TEXT NOT NULL DEFAULT ''`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("signals htf_trend migration failed: %w", err)
		}
	}

	// Migrate existing DB: add atr_percentile column for volatility regime tracking (#32)
	if _, err := db.conn.Exec(
		`ALTER TABLE signals ADD COLUMN atr_percentile REAL NOT NULL DEFAULT -1`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("signals atr_percentile migration failed: %w", err)
		}
	}

	// Migrate existing DB: add symbol column to feedback_idempotency.
	if _, err := db.conn.Exec(`ALTER TABLE signals ADD COLUMN fx_meta TEXT NOT NULL DEFAULT '{}'`); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
		return fmt.Errorf("signals fx_meta migration: %w", err)
	}

	// Migrate existing DB: add symbol column to feedback_idempotency.
	if _, err := db.conn.Exec(
		`ALTER TABLE feedback_idempotency ADD COLUMN symbol TEXT NOT NULL DEFAULT ''`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("feedback_idempotency symbol migration: %w", err)
		}
	}

	// Migrate existing DB: add message column to feedback_idempotency.
	if _, err := db.conn.Exec(
		`ALTER TABLE feedback_idempotency ADD COLUMN message TEXT NOT NULL DEFAULT ''`,
	); err != nil {
		if !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("feedback_idempotency message migration: %w", err)
		}
	}

	return nil
}

// PriceAlert represents a user-defined price target alert.
type PriceAlert struct {
	ID          int64
	Symbol      string
	Target      float64
	Condition   string // "above" | "below"
	Note        string
	Triggered   bool
	CreatedAt   time.Time
	TriggeredAt *time.Time
}

// AddPriceAlert creates a new active price alert. Returns the new row ID.
func (db *DB) AddPriceAlert(symbol, condition string, target float64, note string) (int64, error) {
	res, err := db.conn.Exec(
		`INSERT INTO price_alerts (symbol, target, condition, note, created_at) VALUES (?, ?, ?, ?, ?)`,
		symbol, target, condition, note, time.Now().Unix(),
	)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// ListPriceAlerts returns all alerts (active and triggered), newest first.
func (db *DB) ListPriceAlerts() ([]PriceAlert, error) {
	rows, err := db.conn.Query(
		`SELECT id, symbol, target, condition, note, triggered, created_at, triggered_at
		 FROM price_alerts ORDER BY created_at DESC`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanPriceAlerts(rows)
}

// GetActivePriceAlerts returns only alerts that have not yet been triggered.
func (db *DB) GetActivePriceAlerts() ([]PriceAlert, error) {
	rows, err := db.conn.Query(
		`SELECT id, symbol, target, condition, note, triggered, created_at, triggered_at
		 FROM price_alerts WHERE triggered = 0`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanPriceAlerts(rows)
}

// MarkAlertTriggered marks an alert as triggered at the given time.
func (db *DB) MarkAlertTriggered(id int64, at time.Time) error {
	_, err := db.conn.Exec(
		`UPDATE price_alerts SET triggered = 1, triggered_at = ? WHERE id = ?`,
		at.Unix(), id,
	)
	return err
}

// DeletePriceAlert removes an alert by ID.
func (db *DB) DeletePriceAlert(id int64) error {
	_, err := db.conn.Exec(`DELETE FROM price_alerts WHERE id = ?`, id)
	return err
}

// EconomicEvent represents a single economic calendar entry.
type EconomicEvent struct {
	ID        int64
	EventTime time.Time
	Country   string
	Event     string
	Impact    string // "high" | "medium" | "low"
	Actual    string
	Forecast  string
	Previous  string
	Unit      string
	Alerted   bool
}

// UpsertEconomicEvents inserts or replaces economic events (by unique event_time+country+event).
func (db *DB) UpsertEconomicEvents(events []EconomicEvent) error {
	tx, err := db.conn.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	stmt, err := tx.Prepare(`
		INSERT INTO economic_events (event_time, country, event, impact, actual, forecast, previous, unit, fetched_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(event_time, country, event) DO UPDATE SET
			actual=excluded.actual, forecast=excluded.forecast,
			previous=excluded.previous, fetched_at=excluded.fetched_at
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	now := time.Now().Unix()
	for _, e := range events {
		if _, err := stmt.Exec(e.EventTime.Unix(), e.Country, e.Event, e.Impact,
			e.Actual, e.Forecast, e.Previous, e.Unit, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// GetEconomicEvents returns events between from and to (inclusive).
func (db *DB) GetEconomicEvents(from, to time.Time) ([]EconomicEvent, error) {
	rows, err := db.conn.Query(`
		SELECT id, event_time, country, event, impact, actual, forecast, previous, unit, alerted
		FROM economic_events
		WHERE event_time >= ? AND event_time <= ?
		ORDER BY event_time ASC`,
		from.Unix(), to.Unix(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanEconomicEvents(rows)
}

// GetUpcomingAlerts returns high-impact events in the next alertWindow that haven't been alerted yet.
func (db *DB) GetUpcomingAlerts(alertWindow time.Duration) ([]EconomicEvent, error) {
	now := time.Now()
	rows, err := db.conn.Query(`
		SELECT id, event_time, country, event, impact, actual, forecast, previous, unit, alerted
		FROM economic_events
		WHERE impact = 'high'
		  AND alerted = 0
		  AND event_time >= ?
		  AND event_time <= ?
		ORDER BY event_time ASC`,
		now.Unix(), now.Add(alertWindow).Unix(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanEconomicEvents(rows)
}

// MarkEventAlerted marks an economic event as alerted.
func (db *DB) MarkEventAlerted(id int64) error {
	_, err := db.conn.Exec(`UPDATE economic_events SET alerted = 1 WHERE id = ?`, id)
	return err
}

// GetImminentHighImpact returns high-impact events within the symmetric
// window around now, chronological order, regardless of alerted status. Unlike
// GetUpcomingAlerts (which is stateful and drives the pre-event watcher), this
// is a read-only, non-consuming query used to annotate outgoing signal alerts.
func (db *DB) GetImminentHighImpact(window time.Duration) ([]EconomicEvent, error) {
	now := time.Now()
	rows, err := db.conn.Query(`
		SELECT id, event_time, country, event, impact, actual, forecast, previous, unit, alerted
		FROM economic_events
		WHERE impact = 'high'
		  AND event_time >= ?
		  AND event_time <= ?
		ORDER BY event_time ASC`,
		now.Add(-window).Unix(), now.Add(window).Unix(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanEconomicEvents(rows)
}

func scanEconomicEvents(rows *sql.Rows) ([]EconomicEvent, error) {
	var out []EconomicEvent
	for rows.Next() {
		var e EconomicEvent
		var ts int64
		var alerted int
		if err := rows.Scan(&e.ID, &ts, &e.Country, &e.Event, &e.Impact,
			&e.Actual, &e.Forecast, &e.Previous, &e.Unit, &alerted); err != nil {
			return nil, err
		}
		e.EventTime = time.Unix(ts, 0)
		e.Alerted = alerted == 1
		out = append(out, e)
	}
	return out, rows.Err()
}

func scanPriceAlerts(rows *sql.Rows) ([]PriceAlert, error) {
	var out []PriceAlert
	for rows.Next() {
		var a PriceAlert
		var createdAt int64
		var triggeredAt int64
		var triggered int
		if err := rows.Scan(&a.ID, &a.Symbol, &a.Target, &a.Condition, &a.Note,
			&triggered, &createdAt, &triggeredAt); err != nil {
			return nil, err
		}
		a.Triggered = triggered == 1
		a.CreatedAt = time.Unix(createdAt, 0)
		if triggeredAt > 0 {
			t := time.Unix(triggeredAt, 0)
			a.TriggeredAt = &t
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
