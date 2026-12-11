// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

// Package buildinfo carries authorship and build provenance marks that are
// compiled into every ChartNagari binary.
//
// Author and Project identify the original work. Commit and BuildID are set at
// build time with -ldflags, for example:
//
//	go build -ldflags "-X github.com/Ju571nK/Chatter/internal/buildinfo.Commit=$(git rev-parse --short HEAD) \
//	  -X github.com/Ju571nK/Chatter/internal/buildinfo.BuildID=$(openssl rand -hex 6)" ./cmd/server
//
// These marks do not restrict use; they only make the origin of a build visible.
// The product version still comes from the VERSION file (see internal/api).
package buildinfo

import "runtime/debug"

const unknown = "unknown"

var (
	// Author is the original author and copyright holder.
	Author = "Youngsoo Kwon (Ju571nK)"
	// Project is the canonical source repository.
	Project = "https://github.com/Ju571nK/ChartNagari"
	// Commit is the source revision, injected with -ldflags.
	Commit = unknown
	// BuildID is a per-build identifier, injected with -ldflags.
	BuildID = unknown
)

// Revision returns Commit when it was injected at build time, otherwise the
// vcs.revision that the Go toolchain embeds, otherwise "unknown".
func Revision() string {
	if Commit != "" && Commit != unknown {
		return Commit
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			if s.Key == "vcs.revision" && s.Value != "" {
				if len(s.Value) > 7 {
					return s.Value[:7]
				}
				return s.Value
			}
		}
	}
	return unknown
}
