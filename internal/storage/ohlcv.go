// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package storage

import (
	"database/sql"
	"fmt"
	"time"

	"github.com/Ju571nK/Chatter/pkg/models"
)

// SaveOHLCV inserts or replaces an OHLCV bar.
// Uses INSERT OR REPLACE to handle duplicate (symbol, timeframe, open_time).
func (db *DB) SaveOHLCV(bar models.OHLCV, source string) error {
	_, err := db.conn.Exec(`
		INSERT OR REPLACE INTO ohlcv
			(symbol, timeframe, open_time, open, high, low, close, volume, source)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		bar.Symbol,
		bar.Timeframe,
		bar.OpenTime.UnixMilli(),
		bar.Open,
		bar.High,
		bar.Low,
		bar.Close,
		bar.Volume,
		source,
	)
	if err != nil {
		return fmt.Errorf("OHLCV 저장 실패 [%s %s]: %w", bar.Symbol, bar.Timeframe, err)
	}
	return nil
}

// SaveOHLCVBatch inserts multiple bars in a single transaction.
func (db *DB) SaveOHLCVBatch(bars []models.OHLCV, source string) error {
	tx, err := db.conn.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	stmt, err := tx.Prepare(`
		INSERT OR REPLACE INTO ohlcv
			(symbol, timeframe, open_time, open, high, low, close, volume, source)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, bar := range bars {
		if _, err = stmt.Exec(
			bar.Symbol, bar.Timeframe, bar.OpenTime.UnixMilli(),
			bar.Open, bar.High, bar.Low, bar.Close, bar.Volume, source,
		); err != nil {
			return fmt.Errorf("배치 저장 실패 [%s %s]: %w", bar.Symbol, bar.Timeframe, err)
		}
	}

	return tx.Commit()
}

// GetOHLCV retrieves the N most recent closed bars for a symbol+timeframe.
func (db *DB) GetOHLCV(symbol, timeframe string, limit int) ([]models.OHLCV, error) {
	rows, err := db.conn.Query(`
		SELECT symbol, timeframe, open_time, open, high, low, close, volume, source
		FROM ohlcv
		WHERE symbol = ? AND timeframe = ?
		ORDER BY open_time DESC
		LIMIT ?`,
		symbol, timeframe, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanOHLCVRows(rows)
}

// GetOHLCVSince retrieves bars after (and including) the given time.
func (db *DB) GetOHLCVSince(symbol, timeframe string, since time.Time) ([]models.OHLCV, error) {
	rows, err := db.conn.Query(`
		SELECT symbol, timeframe, open_time, open, high, low, close, volume, source
		FROM ohlcv
		WHERE symbol = ? AND timeframe = ? AND open_time >= ?
		ORDER BY open_time ASC`,
		symbol, timeframe, since.UnixMilli(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanOHLCVRows(rows)
}

// GetOHLCVAll retrieves every OHLCV bar for symbol+timeframe in ascending order.
// Used by the backtest engine to replay the full price history.
func (db *DB) GetOHLCVAll(symbol, timeframe string) ([]models.OHLCV, error) {
	rows, err := db.conn.Query(`
		SELECT symbol, timeframe, open_time, open, high, low, close, volume, source
		FROM ohlcv
		WHERE symbol = ? AND timeframe = ?
		ORDER BY open_time ASC`,
		symbol, timeframe,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanOHLCVRows(rows)
}

// LatestClose returns the most recent close price for a symbol across all
// timeframes (latest OHLCV row by open_time). Used by MCP get_analysis tool.
func (db *DB) LatestClose(symbol string) (float64, error) {
	var close float64
	err := db.conn.QueryRow(
		`SELECT close FROM ohlcv WHERE symbol = ? ORDER BY open_time DESC LIMIT 1`,
		symbol,
	).Scan(&close)
	return close, err
}

func scanOHLCVRows(rows *sql.Rows) ([]models.OHLCV, error) {
	var bars []models.OHLCV
	for rows.Next() {
		var b models.OHLCV
		var openTimeMs int64
		if err := rows.Scan(
			&b.Symbol, &b.Timeframe, &openTimeMs,
			&b.Open, &b.High, &b.Low, &b.Close, &b.Volume, &b.Source,
		); err != nil {
			return nil, err
		}
		b.OpenTime = time.UnixMilli(openTimeMs).UTC()
		switch b.Source {
		case "yahoo_fx":
			b.VolumeQuality = models.VolumeNone
		case "oanda":
			b.VolumeQuality = models.VolumeTick
		default:
			b.VolumeQuality = models.VolumeReal
		}
		bars = append(bars, b)
	}
	return bars, rows.Err()
}
