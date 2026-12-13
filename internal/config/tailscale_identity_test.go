// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari

package config

import (
	"strings"
	"testing"
)

func TestParseTailscaleIdentity(t *testing.T) {
	token := strings.Repeat("x", 32)
	base := func(extra map[string]string) map[string]string {
		m := map[string]string{"REMOTE_ACCESS": "true", "API_TOKEN": token, "TAILSCALE_IDENTITY": "true", "TAILSCALE_ALLOWED_LOGINS": "alice@github"}
		for k, v := range extra {
			m[k] = v
		}
		return m
	}
	got, err := ParseTailscaleIdentity(base(nil))
	if err != nil || !got.Enabled || len(got.AllowedLogins) != 1 || len(got.ProxyAddrs) != 2 {
		t.Fatalf("defaults: %+v %v", got, err)
	}
	got, err = ParseTailscaleIdentity(base(map[string]string{"TAILSCALE_ALLOWED_LOGINS": " Alice@GitHub , bob@example.com,alice@github", "TAILSCALE_PROXY_ADDRS": "172.18.0.1, ::1"}))
	if err != nil || strings.Join(got.AllowedLogins, ",") != "alice@github,bob@example.com" || got.ProxyAddrs[0].String() != "172.18.0.1/32" || got.ProxyAddrs[1].String() != "::1/128" {
		t.Fatalf("normalisation: %+v %v", got, err)
	}
	if got, err := ParseTailscaleIdentity(map[string]string{"TAILSCALE_ALLOWED_LOGINS": "anything"}); err != nil || got.Enabled {
		t.Fatal("disabled settings must be ignored")
	}
	for name, extra := range map[string]map[string]string{
		"bad flag":            {"TAILSCALE_IDENTITY": "yes"},
		"no remote access":    {"REMOTE_ACCESS": "false"},
		"no logins":           {"TAILSCALE_ALLOWED_LOGINS": " , "},
		"wildcard login":      {"TAILSCALE_ALLOWED_LOGINS": "*@github"},
		"login without @":     {"TAILSCALE_ALLOWED_LOGINS": "alice"},
		"public proxy":        {"TAILSCALE_PROXY_ADDRS": "8.8.8.8"},
		"tailnet proxy":       {"TAILSCALE_PROXY_ADDRS": "100.64.0.1"},
		"everything":          {"TAILSCALE_PROXY_ADDRS": "0.0.0.0/0"},
		"broad private range": {"TAILSCALE_PROXY_ADDRS": "172.16.0.0/12"},
		"garbage proxy":       {"TAILSCALE_PROXY_ADDRS": "localhost"},
	} {
		if _, err := ParseTailscaleIdentity(base(extra)); err == nil {
			t.Errorf("%s: accepted", name)
		}
		if err := ValidateRemoteSettings(base(extra)); err == nil {
			t.Errorf("%s: ValidateRemoteSettings accepted", name)
		}
	}
	values := base(map[string]string{"TAILSCALE_PROXY_ADDRS": "172.18.0.1/32"})
	var y SettingsYAML
	y.ApplyMap(values)
	for _, k := range []string{"TAILSCALE_IDENTITY", "TAILSCALE_ALLOWED_LOGINS", "TAILSCALE_PROXY_ADDRS"} {
		if y.ToMap()[k] != values[k] {
			t.Fatalf("YAML roundtrip failed for %s", k)
		}
	}
}
