/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari
 */

/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEMO_STATIC?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
