// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package api

import (
	"encoding/json"
	"github.com/Ju571nK/Chatter/internal/storage"
	"testing"
)

func TestHTFReadinessAPI(t *testing.T) {
	s, db := preparationServer(t)
	for _, query := range []string{"", "?symbol=TEST", "?symbol=TEST&timeframe=1D", "?symbol=ALL&timeframe=1H"} {
		if rr := do(t, s, "GET", "/api/backtest/htf-readiness"+query, nil); rr.Code != 400 {
			t.Fatalf("%s: %d", query, rr.Code)
		}
	}
	url := "/api/backtest/htf-readiness?symbol=TEST&timeframe=1H"
	rr := do(t, s, "GET", url, nil)
	var result storage.HTFReadiness
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &result) != nil || result.Ready || len(result.Buckets) != 10 || len(result.Blockers) != 4 {
		t.Fatal(rr.Body.String())
	}
	db.Close()
	if rr := do(t, s, "GET", url, nil); rr.Code != 500 {
		t.Fatal("storage error hidden")
	}
	if rr := do(t, setupTest(t), "GET", url, nil); rr.Code != 503 {
		t.Fatal("missing storage hidden")
	}
}

func TestHTFPerformanceAPI(t *testing.T) {
	s, db := preparationServer(t)
	for _, query := range []string{"", "?symbol=TEST", "?symbol=ALL&timeframe=1H", "?symbol=TEST&timeframe=1D"} {
		if rr := do(t, s, "GET", "/api/backtest/htf-performance"+query, nil); rr.Code != 400 {
			t.Fatalf("%s: %d", query, rr.Code)
		}
	}
	url := "/api/backtest/htf-performance?symbol=TEST&timeframe=4H"
	rr := do(t, s, "GET", url, nil)
	var result storage.HTFPerformance
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &result) != nil || len(result.Buckets) != 10 || result.Ready || result.Policy != storage.HTFOutcomePolicy {
		t.Fatal(rr.Body.String())
	}
	db.Close()
	if rr := do(t, s, "GET", url, nil); rr.Code != 500 {
		t.Fatal("storage error hidden")
	}
	if rr := do(t, setupTest(t), "GET", url, nil); rr.Code != 503 {
		t.Fatal("missing store hidden")
	}
}
