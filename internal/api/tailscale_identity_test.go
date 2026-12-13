// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
)

const tsHost = "chartnagari.example-tailnet.ts.net"

func newIdentityServer(t *testing.T) *Server {
	t.Helper()
	s := New(t.TempDir(), "")
	s.WithRemoteAccess(true)
	s.WithAPIToken("test-admin-token")
	s.WithHub(connectionTestHub{})
	s.WithAllowedOrigins([]string{"https://app.example"})
	s.WithTailscaleIdentity([]string{"alice@github"}, []netip.Prefix{
		netip.MustParsePrefix("127.0.0.1/32"),
		netip.MustParsePrefix("::1/128"),
		netip.MustParsePrefix("172.18.0.1/32"),
	})
	return s
}

type identityReq struct {
	method, path, remote, login, origin, fetchSite, token string
	extra                                                 map[string]string
}

func (q identityReq) do(s *Server) *httptest.ResponseRecorder {
	r := httptest.NewRequest(q.method, "https://"+tsHost+q.path, nil)
	r.Host = tsHost
	r.RemoteAddr = q.remote
	if q.login != "" {
		r.Header.Set(headerTailscaleLogin, q.login)
	}
	if q.origin != "" {
		r.Header.Set("Origin", q.origin)
	}
	if q.fetchSite != "" {
		r.Header.Set("Sec-Fetch-Site", q.fetchSite)
	}
	if q.token != "" {
		r.Header.Set("Authorization", "Bearer "+q.token)
	}
	for k, v := range q.extra {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func TestTailscaleIdentityReads(t *testing.T) {
	s := newIdentityServer(t)
	cases := []struct {
		name string
		req  identityReq
		want int
	}{
		{"allowed login via loopback proxy", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:50000", login: "alice@github"}, 200},
		{"login is case-insensitive", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:50000", login: "Alice@GitHub"}, 200},
		{"IPv6 loopback proxy", identityReq{method: "GET", path: "/api/connection", remote: "[::1]:50000", login: "alice@github"}, 200},
		{"configured docker gateway proxy", identityReq{method: "GET", path: "/api/connection", remote: "172.18.0.1:40000", login: "alice@github"}, 200},
		{"same-origin fetch metadata", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "alice@github", fetchSite: "same-origin"}, 200},
		{"login not in allowlist", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "mallory@github"}, 401},
		{"spoofed header from untrusted peer", identityReq{method: "GET", path: "/api/connection", remote: "172.18.0.5:1", login: "alice@github"}, 401},
		{"spoofed header from tailnet peer", identityReq{method: "GET", path: "/api/connection", remote: "100.64.0.7:1", login: "alice@github"}, 401},
		{"cross-site read", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "alice@github", fetchSite: "cross-site"}, 401},
		{"funnel request", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "alice@github", extra: map[string]string{headerTailscaleFunnel: "?1"}}, 401},
		{"no identity, no token", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1"}, 401},
		{"token fallback still works", identityReq{method: "GET", path: "/api/connection", remote: "100.64.0.7:1", token: "test-admin-token"}, 200},
		{"token fallback for cross-site identity", identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "alice@github", fetchSite: "cross-site", token: "test-admin-token"}, 200},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if w := tc.req.do(s); w.Code != tc.want {
				t.Fatalf("got %d, want %d: %s", w.Code, tc.want, w.Body)
			}
		})
	}
}

func TestTailscaleIdentityWritesNeedTrustedOrigin(t *testing.T) {
	s := newIdentityServer(t)
	base := identityReq{method: "POST", path: "/api/connection/ws-ticket", remote: "127.0.0.1:1", login: "alice@github"}
	cases := []struct {
		name              string
		origin, fetchSite string
		want              int
	}{
		{"same host origin", "https://" + tsHost, "same-origin", 200},
		{"allowed app origin", "https://app.example", "same-site", 200},
		{"no origin but same-origin metadata", "", "same-origin", 200},
		{"foreign origin", "https://evil.example", "", 401},
		{"foreign origin claiming same-site", "https://evil.example", "same-site", 401},
		{"cross-site metadata", "https://" + tsHost, "cross-site", 401},
		{"no origin and no metadata", "", "", 401},
		{"null origin", "null", "", 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			q := base
			q.origin, q.fetchSite = tc.origin, tc.fetchSite
			if w := q.do(s); w.Code != tc.want {
				t.Fatalf("got %d, want %d: %s", w.Code, tc.want, w.Body)
			}
		})
	}
}

func TestTailscaleIdentityConnectionInfo(t *testing.T) {
	s := newIdentityServer(t)
	w := identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "=?utf-8?q?Alice@GitHub?="}.do(s)
	if w.Code != 200 {
		t.Fatalf("encoded login rejected: %d", w.Code)
	}
	var info struct {
		Methods  []string          `json:"authentication_methods"`
		Identity map[string]string `json:"identity"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.Identity["provider"] != "tailscale" || info.Identity["login"] != "alice@github" {
		t.Fatalf("identity not reported: %+v", info.Identity)
	}
	if len(info.Methods) != 2 || info.Methods[1] != "tailscale_identity" {
		t.Fatalf("methods: %v", info.Methods)
	}
	w = identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", token: "test-admin-token"}.do(s)
	info.Identity = nil
	_ = json.Unmarshal(w.Body.Bytes(), &info)
	if info.Identity != nil {
		t.Fatal("token request must not report an identity")
	}
}

func TestTailscaleIdentityDisabledIgnoresHeaders(t *testing.T) {
	s := newIdentityServer(t)
	s.WithTailscaleIdentity(nil, nil)
	if w := (identityReq{method: "GET", path: "/api/connection", remote: "127.0.0.1:1", login: "alice@github"}).do(s); w.Code != 401 {
		t.Fatalf("disabled identity accepted: %d", w.Code)
	}
}

func TestRequireBearerAcceptsIdentity(t *testing.T) {
	s := newIdentityServer(t)
	var authorized bool
	h := s.authMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorized = s.requireBearer(w, r)
	}))
	r := httptest.NewRequest("GET", "/api/ollama/status", nil)
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set(headerTailscaleLogin, "alice@github")
	h.ServeHTTP(httptest.NewRecorder(), r)
	if !authorized {
		t.Fatal("requireBearer rejected an identity-authenticated request")
	}
}

func TestDecodeTailscaleHeader(t *testing.T) {
	for in, want := range map[string]string{
		"alice@github":              "alice@github",
		" Alice@Example.com ":       "alice@example.com",
		"=?utf-8?q?J=C3=BCrgen@x?=": "jürgen@x",
		"a@b, c@d":                  "",
		"=?bogus?q?x?=":             "",
	} {
		if got := decodeTailscaleHeader(in); got != want {
			t.Errorf("decode(%q) = %q, want %q", in, got, want)
		}
	}
}
