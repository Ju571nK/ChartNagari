// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	appconfig "github.com/Ju571nK/Chatter/internal/config"
)

// Explicit opt-in isolated browser fixture: no user DB, secrets, collectors,
// notifications or execution plugins. Never runs in normal tests/CI.
func TestUsabilityPreview(t *testing.T) {
	if os.Getenv("CHARTTER_USABILITY_PREVIEW") != "1" {
		t.Skip("manual browser fixture")
	}
	s, db := preparationServer(t)
	s.WithSettingsFile(filepath.Join(s.configDir, "settings.yaml"))
	s.WithPriceAlertStore(db)
	s.WithAlertConfigHolder(appconfig.NewAlertConfigHolder(appconfig.AlertConfig{ScoreThreshold: 12, CooldownHours: 4, MTFConsensusMin: 2, CryptoTPMult: 2, CryptoSLMult: 1, StockTPMult: 2, StockSLMult: 1}))
	execPath := filepath.Join(s.configDir, "execution.yaml")
	s.WithExecutionHolder(appconfig.NewExecutionHolder(execPath, appconfig.ExecutionConfig{KillSwitch: true, MaxDispatched: 3, Plugins: []appconfig.PluginConfig{}}), execPath)
	seedPreparationBars(t, db, "BTCUSDT", 202)
	seedPreparationBars(t, db, "AAPL", 132)
	webDist, err := filepath.Abs("../../web/dist")
	if err != nil {
		t.Fatal(err)
	}
	s.static = New(s.configDir, webDist).static
	handler := s.Handler()
	preview := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/symbols/validate" {
			jsonOK(w, map[string]any{"found": true, "type": "stock", "exchange": "nasdaq", "name": "TEST instrument"})
			return
		}
		handler.ServeHTTP(w, r)
	}))
	defer preview.Close()
	fmt.Println("ISOLATED_USABILITY_PREVIEW", preview.URL)
	// Leave headroom below go test's default 10-minute timeout for cleanup.
	<-time.After(9 * time.Minute)
}
