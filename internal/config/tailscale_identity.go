// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari

package config

import (
	"fmt"
	"net/netip"
	"strings"
)

// DefaultTailscaleProxyAddrs is used when TAILSCALE_PROXY_ADDRS is empty: only a
// `tailscale serve` running on the same host (loopback) is trusted.
const DefaultTailscaleProxyAddrs = "127.0.0.1/32,::1/128"

// TailscaleIdentitySettings is the parsed, validated form of the opt-in
// Tailscale Serve identity settings.
type TailscaleIdentitySettings struct {
	Enabled bool
	// AllowedLogins are lower-cased Tailscale login names (e.g. "alice@github").
	AllowedLogins []string
	// ProxyAddrs are the source addresses from which identity headers are trusted.
	ProxyAddrs []netip.Prefix
}

// ParseTailscaleIdentity validates TAILSCALE_IDENTITY, TAILSCALE_ALLOWED_LOGINS
// and TAILSCALE_PROXY_ADDRS. When the feature is off it returns a zero value and
// ignores the other two keys.
func ParseTailscaleIdentity(values map[string]string) (TailscaleIdentitySettings, error) {
	var out TailscaleIdentitySettings
	switch strings.TrimSpace(values["TAILSCALE_IDENTITY"]) {
	case "", "false":
		return out, nil
	case "true":
	default:
		return out, fmt.Errorf("TAILSCALE_IDENTITY must be true or false")
	}
	if values["REMOTE_ACCESS"] != "true" {
		return out, fmt.Errorf("TAILSCALE_IDENTITY requires REMOTE_ACCESS=true")
	}
	seen := map[string]bool{}
	for _, login := range strings.Split(values["TAILSCALE_ALLOWED_LOGINS"], ",") {
		login = strings.ToLower(strings.TrimSpace(login))
		if login == "" {
			continue
		}
		if len(login) > 256 || strings.ContainsAny(login, " \t\r\n*?") || !strings.Contains(login, "@") || strings.HasPrefix(login, "@") || strings.HasSuffix(login, "@") {
			return out, fmt.Errorf("TAILSCALE_ALLOWED_LOGINS entries must be exact Tailscale login names such as alice@github or alice@example.com (no wildcards)")
		}
		if !seen[login] {
			seen[login] = true
			out.AllowedLogins = append(out.AllowedLogins, login)
		}
	}
	if len(out.AllowedLogins) == 0 {
		return out, fmt.Errorf("TAILSCALE_IDENTITY requires at least one login in TAILSCALE_ALLOWED_LOGINS")
	}
	raw := strings.TrimSpace(values["TAILSCALE_PROXY_ADDRS"])
	if raw == "" {
		raw = DefaultTailscaleProxyAddrs
	}
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		prefix, err := parseAddrOrPrefix(entry)
		if err != nil {
			return out, fmt.Errorf("TAILSCALE_PROXY_ADDRS: %q is not an IP address or CIDR", entry)
		}
		if err := checkProxyPrefix(prefix); err != nil {
			return out, fmt.Errorf("TAILSCALE_PROXY_ADDRS: %q %v", entry, err)
		}
		out.ProxyAddrs = append(out.ProxyAddrs, prefix)
	}
	if len(out.ProxyAddrs) == 0 {
		return out, fmt.Errorf("TAILSCALE_PROXY_ADDRS must list at least one address")
	}
	out.Enabled = true
	return out, nil
}

func parseAddrOrPrefix(entry string) (netip.Prefix, error) {
	if strings.Contains(entry, "/") {
		p, err := netip.ParsePrefix(entry)
		if err != nil {
			return netip.Prefix{}, err
		}
		if p.Addr().Is4In6() {
			if p.Bits() < 96 {
				return netip.Prefix{}, fmt.Errorf("mapped prefix too short")
			}
			return netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96).Masked(), nil
		}
		return p.Masked(), nil
	}
	a, err := netip.ParseAddr(entry)
	if err != nil {
		return netip.Prefix{}, err
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// checkProxyPrefix keeps the trusted set narrow: identity headers are only as
// trustworthy as every host inside these ranges, so only loopback or a single
// private (Docker bridge gateway style) address range is accepted.
func checkProxyPrefix(p netip.Prefix) error {
	a := p.Addr()
	switch {
	case a.IsLoopback():
		return nil
	case !a.IsPrivate():
		return fmt.Errorf("must be a loopback or private address (the host running tailscale serve)")
	case a.Is4() && p.Bits() < 24, a.Is6() && p.Bits() < 64:
		return fmt.Errorf("is too broad; list the single address the proxy connects from (for Docker, the bridge gateway, e.g. 172.18.0.1)")
	}
	return nil
}
