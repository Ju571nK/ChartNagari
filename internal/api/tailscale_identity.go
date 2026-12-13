// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari

package api

import (
	"context"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog/log"
)

// Tailscale Serve identity authentication (opt-in).
//
// `tailscale serve` terminates HTTPS for the tailnet, deletes any client-sent
// copies of its identity headers, and then sets Tailscale-User-Login for
// requests from tailnet users (never for tagged devices or Funnel traffic).
// Those headers are only meaningful when the request really arrived from that
// proxy, so they are honoured only when the TCP peer is one of the configured
// proxy addresses (loopback by default). From any other peer they are ignored.
//
// Because the identity is attached by the network rather than by something the
// page holds, any web page open on a tailnet device could make the browser send
// requests that carry it. Identity therefore authenticates only requests that
// are not cross-site, and state-changing requests must also present a trusted
// Origin (same host or REMOTE_ALLOWED_ORIGINS). Anything else falls back to the
// bearer token.

const (
	headerTailscaleLogin  = "Tailscale-User-Login"
	headerTailscaleFunnel = "Tailscale-Funnel-Request"
)

type identityContextKey struct{}

// tailscaleIdentity holds the validated settings. nil means the feature is off.
type tailscaleIdentity struct {
	allowed map[string]bool
	proxies []netip.Prefix

	warnMu   sync.Mutex
	lastWarn time.Time
}

// WithTailscaleIdentity enables Tailscale Serve identity authentication for the
// given (already validated, lower-cased) logins, trusting identity headers only
// from the given proxy source addresses. An empty login list disables it.
func (s *Server) WithTailscaleIdentity(logins []string, proxies []netip.Prefix) {
	if len(logins) == 0 || len(proxies) == 0 {
		s.tsIdentity = nil
		return
	}
	id := &tailscaleIdentity{allowed: make(map[string]bool, len(logins)), proxies: append([]netip.Prefix(nil), proxies...)}
	for _, login := range logins {
		id.allowed[strings.ToLower(strings.TrimSpace(login))] = true
	}
	s.tsIdentity = id
}

// identityLogin returns the Tailscale login that authenticated r, if any.
func identityLogin(r *http.Request) string {
	login, _ := r.Context().Value(identityContextKey{}).(string)
	return login
}

// withTailscaleIdentity attaches the verified login to the request context when
// every check passes; otherwise it returns r unchanged.
func (s *Server) withTailscaleIdentity(r *http.Request) *http.Request {
	id := s.tsIdentity
	if id == nil {
		return r
	}
	values := r.Header.Values(headerTailscaleLogin)
	if len(values) == 0 {
		return r
	}
	if !id.fromTrustedProxy(r.RemoteAddr) {
		id.warn(func() {
			log.Warn().Str("peer", peerIP(r.RemoteAddr)).Msg("Tailscale identity header ignored: peer is not in TAILSCALE_PROXY_ADDRS")
		})
		return r
	}
	if len(values) != 1 || r.Header.Get(headerTailscaleFunnel) != "" {
		return r
	}
	login := decodeTailscaleHeader(values[0])
	if login == "" {
		return r
	}
	if !id.allowed[login] {
		id.warn(func() {
			log.Warn().Str("login", login).Msg("Tailscale identity not in TAILSCALE_ALLOWED_LOGINS; token required")
		})
		return r
	}
	if !s.identityRequestAllowed(r) {
		return r
	}
	return r.WithContext(context.WithValue(r.Context(), identityContextKey{}, login))
}

func (id *tailscaleIdentity) fromTrustedProxy(remoteAddr string) bool {
	ap, err := netip.ParseAddrPort(remoteAddr)
	if err != nil {
		return false
	}
	addr := ap.Addr().Unmap()
	for _, p := range id.proxies {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// warn runs emit at most once a minute, so a misconfigured proxy address or
// login is discoverable from the log without flooding it.
func (id *tailscaleIdentity) warn(emit func()) {
	id.warnMu.Lock()
	defer id.warnMu.Unlock()
	if time.Since(id.lastWarn) < time.Minute {
		return
	}
	id.lastWarn = time.Now()
	emit()
}

func peerIP(remoteAddr string) string {
	if ap, err := netip.ParseAddrPort(remoteAddr); err == nil {
		return ap.Addr().Unmap().String()
	}
	return remoteAddr
}

// decodeTailscaleHeader undoes the RFC 2047 Q-encoding Tailscale applies to
// non-ASCII values and lower-cases the result. Invalid input yields "".
func decodeTailscaleHeader(v string) string {
	v = strings.TrimSpace(v)
	if strings.Contains(v, "=?") {
		decoded, err := new(mime.WordDecoder).DecodeHeader(v)
		if err != nil {
			return ""
		}
		v = decoded
	}
	if len(v) > 256 || strings.ContainsAny(v, ", \t\r\n") {
		return ""
	}
	return strings.ToLower(v)
}

// identityRequestAllowed is the CSRF guard for identity-authenticated requests.
func (s *Server) identityRequestAllowed(r *http.Request) bool {
	site := r.Header.Get("Sec-Fetch-Site")
	if site == "cross-site" {
		return false
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return s.trustedOrigin(origin, r.Host)
	}
	// Browsers always send Origin on cross-origin state-changing requests; without
	// one, require the fetch-metadata proof of a same-origin request.
	return site == "same-origin"
}

func (s *Server) trustedOrigin(origin, host string) bool {
	if s.allowedOrigins[origin] {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" {
		return false
	}
	return (u.Scheme == "https" || u.Scheme == "http") && strings.EqualFold(u.Host, host)
}
