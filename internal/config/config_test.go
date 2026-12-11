// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// ollamaMinimalConfigDir writes the minimum set of config files that Load() requires
// and returns the temp directory path.
func ollamaMinimalConfigDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	must := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	must("settings.yaml", "") // empty — defaults should fill in
	must("rules.yaml", "rules: []\nscoring:\n  thresholds: {}\ntimeframe_weights: {}\n")
	must("watchlist.yaml", "symbols:\n  crypto: []\n  stocks: []\n  indices: []\ntimeframes: []\n")
	return dir
}

func TestLoad_OllamaDefaults(t *testing.T) {
	t.Setenv("OLLAMA_HOST", "")
	t.Setenv("OLLAMA_MODEL", "")
	t.Setenv("OLLAMA_TIMEOUT_SEC", "")

	cfg, err := Load("", ollamaMinimalConfigDir(t))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Ollama.Host != "http://localhost:11434" {
		t.Fatalf("default host: %q", cfg.Ollama.Host)
	}
	if cfg.Ollama.Model != "gemma4:4b" {
		t.Fatalf("default model: %q", cfg.Ollama.Model)
	}
	if cfg.Ollama.Timeout != 120*time.Second {
		t.Fatalf("default timeout: %v", cfg.Ollama.Timeout)
	}
}

func TestLoad_OllamaEnvOverrides(t *testing.T) {
	t.Setenv("OLLAMA_HOST", "http://ollama:11434")
	t.Setenv("OLLAMA_MODEL", "gemma4:12b")
	t.Setenv("OLLAMA_TIMEOUT_SEC", "60")

	cfg, err := Load("", ollamaMinimalConfigDir(t))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Ollama.Host != "http://ollama:11434" {
		t.Fatalf("host: %q", cfg.Ollama.Host)
	}
	if cfg.Ollama.Model != "gemma4:12b" {
		t.Fatalf("model: %q", cfg.Ollama.Model)
	}
	if cfg.Ollama.Timeout != 60*time.Second {
		t.Fatalf("timeout: %v", cfg.Ollama.Timeout)
	}
}

func TestLoad_OllamaYAMLOverrides(t *testing.T) {
	t.Setenv("OLLAMA_HOST", "")
	t.Setenv("OLLAMA_MODEL", "")
	t.Setenv("OLLAMA_TIMEOUT_SEC", "")

	dir := ollamaMinimalConfigDir(t)
	settings := `ollama:
  host: http://yaml:11434
  model: gemma4:27b
  timeout_sec: 300
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(settings), 0644); err != nil {
		t.Fatalf("overwrite settings.yaml: %v", err)
	}

	cfg, err := Load("", dir)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Ollama.Host != "http://yaml:11434" {
		t.Fatalf("yaml host: %q", cfg.Ollama.Host)
	}
	if cfg.Ollama.Model != "gemma4:27b" {
		t.Fatalf("yaml model: %q", cfg.Ollama.Model)
	}
	if cfg.Ollama.Timeout != 300*time.Second {
		t.Fatalf("yaml timeout: %v", cfg.Ollama.Timeout)
	}
}

func TestLoad_OllamaTimeoutZeroFallback(t *testing.T) {
	t.Setenv("OLLAMA_HOST", "")
	t.Setenv("OLLAMA_MODEL", "")
	t.Setenv("OLLAMA_TIMEOUT_SEC", "0")

	cfg, err := Load("", ollamaMinimalConfigDir(t))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Ollama.Timeout != 120*time.Second {
		t.Fatalf("expected 120s fallback on TIMEOUT_SEC=0, got %v", cfg.Ollama.Timeout)
	}
}

func TestLoad_OllamaTimeoutNegativeFallback(t *testing.T) {
	t.Setenv("OLLAMA_HOST", "")
	t.Setenv("OLLAMA_MODEL", "")
	t.Setenv("OLLAMA_TIMEOUT_SEC", "-5")

	cfg, err := Load("", ollamaMinimalConfigDir(t))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Ollama.Timeout != 120*time.Second {
		t.Fatalf("expected 120s fallback on TIMEOUT_SEC=-5, got %v", cfg.Ollama.Timeout)
	}
}

func TestSettingsYAML_OllamaMapRoundtrip(t *testing.T) {
	in := SettingsYAML{}
	in.Ollama.Host = "http://localhost:11434"
	in.Ollama.Model = "gemma4:4b"
	in.Ollama.TimeoutSec = 90

	m := in.ToMap()
	if m["OLLAMA_HOST"] != "http://localhost:11434" {
		t.Fatalf("ToMap OLLAMA_HOST: %q", m["OLLAMA_HOST"])
	}
	if m["OLLAMA_MODEL"] != "gemma4:4b" {
		t.Fatalf("ToMap OLLAMA_MODEL: %q", m["OLLAMA_MODEL"])
	}
	if m["OLLAMA_TIMEOUT_SEC"] != "90" {
		t.Fatalf("ToMap OLLAMA_TIMEOUT_SEC: %q", m["OLLAMA_TIMEOUT_SEC"])
	}

	var out SettingsYAML
	out.ApplyMap(m)
	if out.Ollama.Host != in.Ollama.Host || out.Ollama.Model != in.Ollama.Model || out.Ollama.TimeoutSec != in.Ollama.TimeoutSec {
		t.Fatalf("roundtrip mismatch: %+v vs %+v", out.Ollama, in.Ollama)
	}
}
