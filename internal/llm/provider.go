// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package llm

import "context"

// Provider is a minimal interface for calling a large language model.
type Provider interface {
	Complete(ctx context.Context, systemPrompt, userPrompt string) (string, error)
}
