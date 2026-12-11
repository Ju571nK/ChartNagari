// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package buildinfo

import "testing"

func TestDefaults(t *testing.T) {
	if Author == "" || Project == "" {
		t.Fatalf("authorship marks must not be empty: Author=%q Project=%q", Author, Project)
	}
}

func TestRevision(t *testing.T) {
	tests := []struct {
		name   string
		commit string
		want   string
	}{
		{name: "injected commit wins", commit: "abc1234", want: "abc1234"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			orig := Commit
			t.Cleanup(func() { Commit = orig })
			Commit = tt.commit
			if got := Revision(); got != tt.want {
				t.Errorf("Revision() = %q; want %q", got, tt.want)
			}
		})
	}

	t.Run("falls back without injected commit", func(t *testing.T) {
		orig := Commit
		t.Cleanup(func() { Commit = orig })
		Commit = unknown
		if got := Revision(); got == "" {
			t.Error("Revision() returned empty string")
		}
	})
}
