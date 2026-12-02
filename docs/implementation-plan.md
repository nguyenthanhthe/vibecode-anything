# `vibecode-anything` — Implementation Plan (v0.2 Multi-Modal Differential Vibecode Engine)

> **Scope:** Blueprint for evolving `vibecode-anything` from the v0.1.0-alpha CLI skeleton into a multi-modal Differential Vibecode Engine (`cli/script`, `web/url`, `image`, `video`, `repo/api`, plus `rea` / `CLI-Anything` bridges) with zero mandatory runtime dependencies in core.
> **Target Runtime:** Node.js `>=20.0.0` (ESM, `"type": "module"`), zero required npm dependencies (`"dependencies": {}`), built-in `node:test` runner.

---

## 1. Universal Contract Schema (v0.2) — `.vibecode/contract.json`

`.vibecode/contract.json` is the single, version-controlled interchange format shared by Ingestors, Coding Agents, and Differential Oracles.

### 1.1 Hard vs. Soft Two-Tier Parity Model

To prevent agents from either (a) self-grading functional regressions as "done" or (b) getting trapped in infinite 1px visual fix loops, every invariant declares a strict `severity`:

| Tier | `severity` | What Belongs Here | Gate Rule | Default Threshold |
| :--- | :--- | :--- | :--- | :--- |
| **Hard Behavioral Invariants** | `"hard"` | Exit codes, stdout/stderr assertions, JSON schema compliance, HTTP status & payload contracts, DOM landmarks & interactive state flows, exported repo symbols, monotonic video state-transition order, non-blank/dimension checks | **Must pass 100%.** Any single hard failure fails the gate regardless of visual score. | `hardBehavioralParity: 1.0` |
| **Soft Perceptual / Visual Thresholds** | `"soft"` | Perceptual SSIM, anti-aliased pixel-diff ratio, layout bounding-box IoU, dominant palette similarity, coarse typography band hierarchy, transition motion-region IoU, timing ratio | Evaluated continuously in `[0.0, 1.0]`. Configurable `softGateMode`: `"warn"` (iterative build loop) or `"fail"` (`--strict` / release gate). | `softPerceptualParity: 0.85` |

**Parity & Exit-Code Semantics:**
- Per-invariant result `score` is binary (`1` or `0`) for `hard` checks and continuous `[0.0, 1.0]` for `soft` checks.
- `hard.parity = hard.evaluated > 0 ? hard.passed / hard.evaluated : 1.0`
- `soft.meanScore = soft.evaluated > 0 ? sum(soft.scores) / soft.evaluated : 1.0`
- `compositeScore`: `0.7 * hard.parity + 0.3 * soft.meanScore` when both tiers are evaluated; otherwise the evaluated tier's score.
- **Anti-False-Pass Guard:** If `hard.evaluated === 0 && soft.evaluated === 0` (e.g., all invariants were `skipped` because an optional adapter is absent), `gate.status = "incomplete"` and CLI exits `2` — never `0`.
- **Anti-Loop Guidance:** When `hard.parity < 1.0`, the report sets `nextAction: "fix_hard_invariants_first"` and suppresses noisy soft-pixel deltas in the concise summary.
- **Exit Codes:**
  - `0` — Gate passed (`"pass"` or `"pass_with_warnings"` when `softGateMode === "warn"`).
  - `1` — Gate failed (`"fail"` — hard regression, or soft threshold missed under `--strict` / `softGateMode: "fail"`).
  - `2` — Invalid contract, missing target, or `"incomplete"` (required optional adapter unavailable).
- **v0.1 Backward Compatibility:** `normalizeContract()` transparently upgrades v0.1 contracts (`version: "0.1.0"`, top-level `inv.args`, `target.domain`) in memory without breaking existing `.vibecode/contract.json` files or `test/cli.test.mjs`. Verify stdout retains top-level `{ passed, total, parity, results }` alongside new v0.2 fields (`schemaVersion`, `gate`, `hard`, `soft`, `compositeScore`, `nextAction`).

### 1.2 Top-Level Schema (v0.2.0)

```json
{
  "schemaVersion": "0.2.0",
  "createdAt": "2026-12-03T00:00:00.000Z",
  "generator": {
    "name": "vibecode-anything",
    "version": "0.2.0",
    "adapter": "cli | web | image | video | api | repo | rea | cli-anything | manual"
  },
  "target": {
    "name": "my-app",
    "domains": ["cli", "web", "image", "video", "api", "repo"],
    "sources": [
      {
        "id": "src-1",
        "kind": "cli | script | url | web | image | video | repo | api | rea | cli-anything",
        "ref": "node ./ref.mjs | https://example.com | ./mockup.png | ./demo.mp4 | ./ref-repo",
        "meta": {}
      }
    ]
  },
  "artifacts": {
    "root": ".vibecode/artifacts",
    "files": {
      "ref-home": "ref-home.png",
      "frame-000": "frames/frame-000.png"
    }
  },
  "thresholds": {
    "hardBehavioralParity": 1.0,
    "softPerceptualParity": 0.85,
    "softGateMode": "warn",
    "defaults": {
      "minSSIM": 0.85,
      "maxPixelDiffRatio": 0.10,
      "colorDelta": 0.10,
      "minLayoutIoU": 0.75,
      "minPaletteSimilarity": 0.80,
      "stateMatchFloor": 0.70,
      "minMotionRegionIoU": 0.55
    }
  },
  "invariants": []
}
```

### 1.3 Base Invariant Envelope & Multi-Modal Specifications

Every invariant in `invariants[]` shares:
```json
{
  "id": "string (unique, kebab-case)",
  "domain": "cli | web | image | video | api | repo",
  "type": "command | web_route | web_flow | web_network | image_layout | image_perceptual | video_timeline | http | repo_exports",
  "severity": "hard | soft",
  "description": "string",
  "tags": ["optional", "labels"],
  "sourceId": "optional ref to target.sources[].id",
  "input": {},
  "expected": {},
  "tolerance": {}
}
```

#### A. `cli` / `script` — `type: "command"` (Default severity: `"hard"`)
```json
{
  "id": "inv-cli-convert-json",
  "domain": "cli",
  "type": "command",
  "severity": "hard",
  "description": "Converts CSV stdin to JSON array",
  "input": {
    "args": ["convert", "--format", "json"],
    "stdin": "name,score\nalice,10\n",
    "env": { "NO_COLOR": "1" },
    "cwd": ".",
    "timeoutMs": 5000
  },
  "expected": {
    "exitCode": 0,
    "stdoutExact": null,
    "stdoutContains": ["\"alice\""],
    "stdoutNotContains": ["Error:"],
    "stdoutRegex": ["\\[\\s*\\{"],
    "stderrExact": "",
    "stderrContains": [],
    "goldenStdout": "[{\"name\":\"alice\",\"score\":10}]\n",
    "normalize": ["crlf", "ansi"],
    "jsonSchema": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["name", "score"],
        "properties": {
          "name": { "type": "string" },
          "score": { "type": "number" }
        }
      }
    },
    "jsonPaths": [{ "path": "$[0].name", "equals": "alice" }]
  }
}
```
*Note:* `exitCode` accepts either an integer (`0`) or an array of acceptable integers (`[1, 2]` for CLI usage errors). `normalize` supports `"crlf"`, `"ansi"`, `"timestamps"`, `"paths"`, `"trim"`.

#### B. `web` / `url` — `type: "web_route" | "web_flow" | "web_network"`
- `web_route` (`severity: "hard"` for HTTP status/title/landmarks; separate `"soft"` invariant if asserting `boundingBoxes` layout IoU):
  ```json
  {
    "id": "inv-web-home-landmarks",
    "domain": "web",
    "type": "web_route",
    "severity": "hard",
    "description": "Home route returns 200 with primary landmarks",
    "input": { "path": "/", "viewport": { "width": 1280, "height": 720 }, "waitUntil": "networkidle" },
    "expected": {
      "status": 200,
      "titleContains": "Dashboard",
      "landmarks": [
        { "tag": "header", "required": true },
        { "tag": "nav", "required": true },
        { "tag": "main", "textContains": "Tasks", "required": true }
      ],
      "boundingBoxes": [
        { "selector": "header", "bbox": { "x": 0, "y": 0, "w": 1.0, "h": 0.09 } }
      ]
    },
    "tolerance": { "minLayoutIoU": 0.75 }
  }
  ```
- `web_flow` (`severity: "hard"`):
  ```json
  {
    "id": "inv-web-create-task",
    "domain": "web",
    "type": "web_flow",
    "severity": "hard",
    "description": "Creating a task updates DOM list and posts to /api/tasks",
    "input": {
      "startPath": "/",
      "viewport": { "width": 1280, "height": 720 },
      "steps": [
        { "action": "fill", "selector": "[data-testid='task-input']", "value": "Ship v0.2" },
        { "action": "click", "selector": "button[type='submit']" },
        { "action": "waitFor", "text": "Ship v0.2", "timeoutMs": 3000 }
      ]
    },
    "expected": {
      "finalUrlIncludes": "/",
      "visibleText": ["Ship v0.2"],
      "hiddenText": ["No tasks yet"],
      "domAssertions": [{ "selector": "li.task-item", "minCount": 1 }],
      "networkCalls": [{ "method": "POST", "pathPattern": "^/api/tasks$", "status": 201 }],
      "noConsoleErrors": true,
      "noUncaughtExceptions": true
    }
  }
  ```
- `web_network` (`severity: "hard"`): verifies expected background requests triggered when visiting `input.triggerPath` match `{ method, pathPattern, status, contentType, jsonSchema }`.

#### C. `image` — `type: "image_layout" | "image_perceptual"`
- `image_layout` (`severity: "hard"` for dimension/aspect/non-blank checks; `"soft"` for palette/region IoU/typography hierarchy):
  ```json
  {
    "id": "inv-img-pricing-layout",
    "domain": "image",
    "type": "image_layout",
    "severity": "soft",
    "description": "Pricing mockup preserves 3-column layout regions, palette, and text hierarchy",
    "input": {
      "referenceArtifact": "ref-pricing",
      "capture": { "path": "/", "viewport": { "width": 1200, "height": 800 } }
    },
    "expected": {
      "dimensions": { "width": 1200, "height": 800, "aspectRatioTolerance": 0.05 },
      "palette": [
        { "hex": "#0f172a", "weight": 0.54 },
        { "hex": "#ffffff", "weight": 0.31 },
        { "hex": "#3b82f6", "weight": 0.09 }
      ],
      "regions": [
        { "id": "r-header", "role": "header", "bbox": { "x": 0.0, "y": 0.0, "w": 1.0, "h": 0.14 } },
        { "id": "r-col-1", "role": "card", "bbox": { "x": 0.05, "y": 0.18, "w": 0.28, "h": 0.72 } }
      ],
      "typographyHierarchy": [
        { "level": "display", "estimatedHeightPx": 42, "bandCount": 1 },
        { "level": "heading", "estimatedHeightPx": 24, "bandCount": 3 },
        { "level": "body", "estimatedHeightPx": 14, "bandCount": 12 }
      ],
      "componentTree": [
        { "id": "root", "role": "page", "children": ["r-header", "r-col-1"] }
      ]
    },
    "tolerance": { "minLayoutIoU": 0.75, "minPaletteSimilarity": 0.80 }
  }
  ```
- `image_perceptual` (`severity: "soft"`):
  ```json
  {
    "id": "inv-img-pricing-ssim",
    "domain": "image",
    "type": "image_perceptual",
    "severity": "soft",
    "description": "Rendered UI meets perceptual SSIM and pixel-diff threshold",
    "input": { "referenceArtifact": "ref-pricing" },
    "expected": { "referenceHash": "a4f09c12b8e3017d", "dimensions": { "width": 1200, "height": 800 } },
    "tolerance": { "minSSIM": 0.85, "maxPixelDiffRatio": 0.10, "colorDelta": 0.10 }
  }
  ```

#### D. `video` — `type: "video_timeline"`
Splits automatically at verification time (or as two linked invariants: `hard` state-sequence ordering + `soft` keyframe perceptual & motion-region similarity):
```json
{
  "id": "inv-vid-checkout-states",
  "domain": "video",
  "type": "video_timeline",
  "severity": "hard",
  "description": "Demo recording transitions monotonically: Cart -> Address -> Confirm",
  "input": { "orderMode": "monotonic_subsequence" },
  "expected": {
    "durationMs": 6400,
    "states": [
      {
        "id": "state-0",
        "timestampMs": 0,
        "keyframeArtifact": "frame-000",
        "dHash": "0f1e2d3c4b5a6978",
        "palette": [{ "hex": "#ffffff", "weight": 0.78 }],
        "regions": [{ "id": "r-0", "bbox": { "x": 0.1, "y": 0.1, "w": 0.8, "h": 0.8 } }],
        "subtitleCue": "Review your cart",
        "required": true
      },
      {
        "id": "state-1",
        "timestampMs": 2400,
        "keyframeArtifact": "frame-001",
        "dHash": "1a2b3c4d5e6f7081",
        "palette": [{ "hex": "#f8fafc", "weight": 0.72 }],
        "regions": [],
        "subtitleCue": "Enter shipping address",
        "required": true
      }
    ],
    "transitions": [
      {
        "from": "state-0",
        "to": "state-1",
        "changedRegion": { "x": 0.2, "y": 0.25, "w": 0.6, "h": 0.5 },
        "minDeltaSSIM": 0.05,
        "eventHint": "screen_transition",
        "audioCue": null,
        "subtitleCue": "Enter shipping address"
      }
    ]
  },
  "tolerance": {
    "stateMatchFloor": 0.70,
    "minKeyframeSSIM": 0.85,
    "maxHammingDistance": 14,
    "minMotionRegionIoU": 0.55
  }
}
```

#### E. `repo` / `api` — `type: "http" | "repo_exports"`
- `http` (`severity: "hard"`):
  ```json
  {
    "id": "inv-api-health",
    "domain": "api",
    "type": "http",
    "severity": "hard",
    "description": "GET /health returns 200 with ok=true",
    "input": { "method": "GET", "path": "/health", "headers": {}, "query": {}, "body": null, "timeoutMs": 5000 },
    "expected": {
      "status": 200,
      "headers": { "content-type": "application/json" },
      "jsonSchema": { "type": "object", "required": ["ok"], "properties": { "ok": { "type": "boolean" } } },
      "jsonSubset": { "ok": true }
    }
  }
  ```
- `repo_exports` (`severity: "hard"`):
  ```json
  {
    "id": "inv-repo-exports-core",
    "domain": "repo",
    "type": "repo_exports",
    "severity": "hard",
    "description": "Public entrypoint preserves exported symbol contract",
    "input": { "modulePath": "src/index.mjs", "language": "js" },
    "expected": {
      "filesPresent": ["src/index.mjs", "package.json"],
      "exports": [
        { "name": "parse", "kind": "function" },
        { "name": "format", "kind": "function" }
      ]
    }
  }
  ```

---

## 2. Pluggable Ingestor & Oracle Architecture

### 2.1 Directory Layout

```text
src/
├── cli.mjs                  # Thin CLI router: init | ingest | verify | status | diff | mcp | setup | help
├── core/
│   ├── schema.mjs           # Contract v0.2 validator, v0.1 normalizer, zero-dep JSON Schema subset checker
│   ├── store.mjs            # Atomic .vibecode/contract.json, last-report.json, artifacts/, cache/ I/O
│   ├── parity.mjs           # Two-tier Hard/Soft scorer, gate evaluator, exit code mapping
│   ├── diff.mjs             # LCS line-level unified diff, JSON pointer diff, output normalizers
│   ├── exec.mjs             # Safe cross-platform command tokenizer & spawnSync wrapper (stdin, timeout)
│   ├── adapters.mjs         # Optional dependency prober (playwright, ffmpeg/ffprobe, sharp) + structured diagnostics
│   ├── png.mjs              # Pure-Node PNG decoder/encoder (node:zlib) + JPEG/WebP dimension header reader
│   └── visual.mjs           # Pure-Node SSIM, YIQ perceptual pixel-diff, dHash, palette quantization, XY-cut regions & IoU
├── ingestors/
│   ├── index.mjs            # Registry + source/domain auto-detection
│   ├── cli.mjs              # Safe sandboxed CLI auto-prober (--help, subcommands, flags, negative probes -> traces)
│   ├── image.mjs            # Screenshot/mockup analyzer (dimensions, palette, regions, typography bands, dHash)
│   ├── web.mjs              # URL ingestor (Playwright full capture + native fetch HTTP-only fallback)
│   ├── video.mjs            # Video ingestor (ffmpeg keyframe extraction + frame-dir fallback + SRT/VTT parser)
│   ├── api-repo.mjs         # API golden trace recorder (native fetch) + repo exported-symbol scanner
│   └── bridges.mjs          # Thin importers for morluto/rea & HKUDS/CLI-Anything outputs -> Contract v0.2
├── oracles/
│   ├── index.mjs            # Invariant dispatcher + report builder
│   ├── cli.mjs              # CLI differential oracle with line diffs, stderr, stdin, JSON schema/paths
│   ├── image.mjs            # Visual & layout oracle (SSIM, pixel-diff + diff PNG, region IoU, palette similarity)
│   ├── web.mjs              # Playwright flow/DOM/network replay + HTTP-only fallback
│   ├── video.mjs            # Monotone/DTW state-sequence alignment + per-keyframe SSIM + motion-region IoU
│   └── api-repo.mjs         # Native fetch HTTP trace replay + repo export verifier
├── mcp/
│   └── server.mjs           # Zero-dep stdio JSON-RPC 2.0 MCP server
└── setup/
    └── index.mjs            # Idempotent setup for Claude Code, Cursor, Antigravity (MCP + SKILL.md)
```

### 2.2 Zero-Dependency Core & Graceful Adapter Degradation

`package.json` keeps `"dependencies": {}`. Optional adapters are probed dynamically by `src/core/adapters.mjs`:

| Optional Adapter | How Detected | Used By | Fallback When Absent | Diagnostic Code |
| :--- | :--- | :--- | :--- | :--- |
| `playwright` / `playwright-core` | `await import("playwright")` (or `playwright-core`) | `web` ingestor/oracle, URL-to-image capture | `web_route` & `http` fall back to native `fetch` + HTML landmark parser; `web_flow` & computed `boundingBoxes` return `status: "skipped"` with install hint | `ADAPTER_MISSING` / `ADAPTER_DEGRADED` |
| `ffmpeg` & `ffprobe` | `spawnSync(bin, ["-version"])` (respects `VIBECODE_FFMPEG_PATH` / `VIBECODE_FFPROBE_PATH`) | `video` ingestor/oracle on `.mp4/.mov/.webm/.mkv/.gif` | Frame-directory input (`--source ./frames/` containing ordered PNGs) works 100% natively without `ffmpeg`; video files fail/skip cleanly with install hint + frame-dir hint | `ADAPTER_MISSING` |
| `sharp` | `await import("sharp")` | Fast decode/resize of JPEG/WebP/SVG/interlaced PNG | Standard 8-bit PNGs decode & resize 100% natively via `src/core/png.mjs` (`node:zlib`) + bilinear resampler; JPEG/WebP still yield exact dimensions from binary headers, emitting `ADAPTER_MISSING` only for pixel metrics | `ADAPTER_MISSING` |
| `rea` / `CLI-Anything` | File path import (`--domain rea` / `--domain cli-anything`) | `src/ingestors/bridges.mjs` | Zero external runtime needed; validates JSON structure and reports `BRIDGE_FORMAT_ERROR` on invalid input | `BRIDGE_FORMAT_ERROR` |

**Standard Error Envelope (`VibecodeError`):**
Every module throws or returns structured diagnostics with:
```js
{
  code: "CONTRACT_INVALID" | "CONTRACT_NOT_FOUND" | "ADAPTER_MISSING" | "ADAPTER_DEGRADED"
      | "TARGET_MISSING" | "EXEC_TIMEOUT" | "UNSUPPORTED_FORMAT" | "BRIDGE_FORMAT_ERROR",
  message: "Human-readable single-line explanation",
  adapter?: "playwright" | "ffmpeg" | "sharp",
  installHint?: "npm install -D playwright && npx playwright install chromium",
  fallbackHint?: "Pass a directory of PNG keyframes with --source ./frames/",
  details?: unknown
}
```

### 2.3 Module Contracts (Exact Signatures & I/O Schemas)

#### `src/core/schema.mjs`
- `normalizeContract(raw) -> ContractV2` — Accepts v0.1 (`version: "0.1.0"`, `inv.args`, `target.domain`) or v0.2 and returns a canonical v0.2 object without mutating `raw`.
- `validateContract(contract) -> { ok: boolean, errors: Array<{ path: string, message: string }> }` — Validates required fields, unique invariant IDs, valid `domain`/`type`/`severity`, threshold ranges `[0, 1]`.
- `validateJsonSchema(value, schema, path = "$") -> Array<{ path: string, message: string }>` — Zero-dep recursive validator supporting `type`, `required`, `properties`, `items`, `enum`, `const`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `pattern`.
- `queryJsonPath(obj, expr) -> { found: boolean, value: unknown }` — Supports simple dot/bracket paths (`$.a.b[0].c`).

#### `src/core/store.mjs`
- `resolveWorkspace(cwd = process.cwd()) -> { rootDir, contractPath, reportPath, artifactsDir, cacheDir }`
- `readContract(cwd) -> ContractV2` (loads, normalizes, validates; throws `CONTRACT_NOT_FOUND` or `CONTRACT_INVALID`)
- `writeContract(contract, cwd, { force = false } = {}) -> string` (atomic `.tmp` + rename)
- `saveArtifact(bufferOrPath, relName, cwd) -> string` (stores under `.vibecode/artifacts/`, returns portable POSIX relative path)
- `writeLastReport(report, cwd) -> string` & `readLastReport(cwd) -> VerifyReport | null`

#### `src/core/exec.mjs`
- `splitCommand(cmdString) -> string[]` — Cross-platform quote-aware tokenizer handling `"..."`, `'...'`, and Windows paths with spaces without invoking a shell.
- `runCommand(target, args, { stdin, env, cwd, timeoutMs = 10000, shell = false } = {}) -> { exitCode, signal, stdout, stderr, timedOut, durationMs, error? }` — Spawns directly (`shell: false` by default) to preserve exact arg boundaries and prevent injection; on Windows, falls back to `shell: true` only for `.cmd`/`.bat` shims or explicit `shell: true`.

#### `src/core/diff.mjs`
- `normalizeText(text, modes = []) -> string` — Applies `crlf`, `ansi`, `timestamps`, `paths`, `trim`.
- `diffLines(expected, actual, { context = 2, maxLines = 40 } = {}) -> { identical: boolean, added: number, removed: number, truncated: boolean, unified: string }` — LCS-based unified diff.
- `diffJsonSubset(expectedSubset, actual, path = "$") -> Array<{ path: string, expected: unknown, actual: unknown }>`

#### `src/core/parity.mjs`
- `scoreReport(contract, results, { strict = false } = {}) -> VerifyReport`
  - Returns:
    ```json
    {
      "schemaVersion": "0.2.0",
      "timestamp": "ISO-8601",
      "passed": 14,
      "total": 15,
      "parity": 0.9333,
      "compositeScore": 0.9333,
      "hard": { "passed": 12, "failed": 1, "skipped": 0, "evaluated": 13, "total": 13, "parity": 0.9231 },
      "soft": { "passed": 2, "warned": 0, "failed": 0, "skipped": 0, "evaluated": 2, "total": 2, "meanScore": 0.91, "parity": 1.0 },
      "gate": { "passed": false, "status": "fail", "exitCode": 1, "reasons": ["Hard behavioral parity 92.3% < required 100.0%"] },
      "nextAction": "fix_hard_invariants_first",
      "results": []
    }
    ```

#### `src/core/adapters.mjs`
- `probeAdapters(deps = {}) -> Promise<{ playwright: AdapterState, ffmpeg: AdapterState, ffprobe: AdapterState, sharp: AdapterState }>`
  - `AdapterState = { available: boolean, version?: string, path?: string, installHint: string }`
- `loadPlaywright(deps = {}) -> Promise<PlaywrightModule | null>`
- `loadSharp(deps = {}) -> Promise<SharpFn | null>`
- `findFfmpeg(deps = {}) -> { ffmpeg: string | null, ffprobe: string | null }`

#### `src/core/png.mjs` & `src/core/visual.mjs`
- `png.mjs`:
  - `decodePng(buffer) -> { width: number, height: number, data: Uint8Array }` (RGBA, 8-bit, non-interlaced; pure `node:zlib` + scanline filters `0..4`).
  - `encodePng({ width, height, data }) -> Buffer` (valid 8-bit RGBA PNG using `zlib.deflateSync` + CRC32).
  - `readImageDimensions(buffer) -> { format: "png"|"jpeg"|"webp"|"unknown", width: number, height: number } | null`
- `visual.mjs`:
  - `decodeImage(filePath, deps = {}) -> Promise<{ width, height, data: Uint8Array, format, backend: "sharp"|"png-native" }>` (tries `sharp` if installed; falls back to `decodePng` for PNG; throws `ADAPTER_MISSING` with dimension metadata for JPEG/WebP if `sharp` absent).
  - `resizeRgba(img, targetW, targetH) -> { width, height, data: Uint8Array }` (pure-JS bilinear resampling).
  - `computeDHash(img) -> string` (64-bit hex perceptual difference hash) & `hammingDistanceHex(a, b) -> number`.
  - `computeSSIM(imgA, imgB) -> { ssim: number, dimensionMismatch: boolean }` (8×8 luminance windows, standard `C1=6.5025`, `C2=58.5225`, downscaled to max 512px edge for speed).
  - `computePixelDiff(imgA, imgB, { colorDelta = 0.10 } = {}) -> { diffPixels, totalPixels, diffRatio, matchScore, diffMask: { width, height, data } }` (NTSC YIQ perceptual distance).
  - `extractPalette(img, k = 6) -> Array<{ hex: string, weight: number }>` & `comparePalettes(palA, palB) -> number` (`[0, 1]`).
  - `extractLayoutRegions(img, { maxDepth = 3 } = {}) -> Array<{ id: string, bbox: { x, y, w, h } }>` (recursive XY-cut on gradient projection) & `compareRegionsIoU(regA, regB) -> { meanIoU: number, matched: Array<{ refId, candId, iou }> }`.
  - `estimateTypographyBands(img) -> Array<{ level: "display"|"heading"|"body"|"caption", estimatedHeightPx: number, bandCount: number }>`.

#### `src/ingestors/*` (Unified Ingestor Interface)
Every ingestor exports:
```js
export async function ingest(options, deps = {}) // -> Promise<IngestResult>
// options: { source, name, cwd, probes?, routes?, flowFile?, sceneThreshold?, maxFrames?, force? }
// IngestResult: { domain, sources, artifacts, invariants, warnings: Diagnostic[] }
```
- `src/ingestors/cli.mjs`: Runs safe probes inside a temp dir (`--help`, `-h`, `--version`, parsed subcommands `<cmd> --help` up to 12, empty args, unknown flag `--__vibecode_unknown_flag__`, plus explicit `--probe "<args>"` / `--probes <file.json>`). Auto-detects JSON stdout and synthesizes a structural `jsonSchema`.
- `src/ingestors/image.mjs`: Decodes reference image, copies to `.vibecode/artifacts/`, extracts `dimensions`, `palette`, `regions`, `typographyHierarchy`, `dHash`, and emits 1 `hard` dimension/non-blank invariant (`image_layout`), 1 `soft` layout/palette invariant (`image_layout`), and 1 `soft` perceptual invariant (`image_perceptual`).
- `src/ingestors/web.mjs`: Uses Playwright when available to visit `source` URL (and optional `--routes` / `--flow`), collecting status, title, landmarks, bounding boxes, network JSON traces, and optional viewport screenshot artifact. Degrades cleanly to native `fetch` + HTML landmark parser when Playwright is absent (emitting `ADAPTER_DEGRADED` warning).
- `src/ingestors/video.mjs`: Accepts either a video file (invokes `ffprobe` + `ffmpeg` scene-change extraction `select='gt(scene,0.18)'` with periodic fallback) OR a pre-extracted PNG frame directory (zero external deps). Parses optional embedded/sidecar `.srt`/`.vtt` cues. Deduplicates near-identical frames (`SSIM > 0.985`), computes transition `changedRegion` bboxes, copies keyframes to `.vibecode/artifacts/frames/`, and emits `video_timeline` invariants (hard state order + soft perceptual/motion).
- `src/ingestors/api-repo.mjs`:
  - `ingestApi`: Probes endpoints from `--endpoints <file.json>` or OpenAPI JSON (`GET` safe routes by default) via native `fetch` and records golden `http` invariants (status + inferred `jsonSchema`).
  - `ingestRepo`: Scans target module files (`ESM`/`CJS` export declarations via zero-dep parser + `package.json` `exports`/`bin`) and emits `repo_exports` invariants.
- `src/ingestors/bridges.mjs`: `importRea(filePath)` and `importCliAnything(filePath)` map external JSON artifacts into standard Contract v0.2 invariants.

#### `src/oracles/*` (Unified Oracle Interface)
Every oracle exports:
```js
export async function verifyInvariant(invariant, ctx, deps = {}) // -> Promise<InvariantResult>
// ctx: { target, cwd, contract, artifactsDir, cacheDir, strict, runtimeCache }
// InvariantResult: { id, type, severity, status, score, metrics?, failures, diff?, diagnostic?, durationMs }
```
- `src/oracles/cli.mjs`: Executes `runCommand`, evaluates `exitCode`, `stdout*`/`stderr*` assertions, `goldenStdout` unified line diff, `jsonSchema`, `jsonPaths`.
- `src/oracles/image.mjs`: Obtains candidate image (either direct image path `--target ./out.png` or Playwright screenshot of `--target http://localhost:3000`), runs `image_layout` (dimensions, region IoU, palette similarity) and `image_perceptual` (SSIM, YIQ pixel-diff, writes diff highlight PNG to `.vibecode/cache/diffs/<id>.png`).
- `src/oracles/web.mjs`: Replays `web_route`, `web_flow`, `web_network` against `--target <url>` using Playwright (sharing a single browser instance via `ctx.runtimeCache`), or native `fetch` fallback for `web_route` when Playwright is absent.
- `src/oracles/video.mjs`: Loads candidate frames (from video via `ffmpeg`, frame dir, or Playwright flow captures), builds `K × M` similarity matrix (`0.7 * SSIM + 0.3 * dHashSim`), runs `O(K * M)` **monotone dynamic programming alignment** (`j_0 < j_1 < ... < j_{K-1}`), checks hard state-sequence reachability (`sim >= stateMatchFloor`) and soft per-keyframe SSIM + transition `changedRegion` IoU.
- `src/oracles/api-repo.mjs`: Replays `http` invariants via native `fetch` against `--target http://localhost:...` with JSON schema & subset diffs; verifies `repo_exports` against `--target <repoDir>`.

#### `src/mcp/server.mjs`
- `createMcpServer({ cwd, stdin, stdout, stderr, deps }) -> { start(), handleMessage(msg) }`
- **Framing:** Newline-delimited JSON-RPC 2.0 over stdio (per MCP stdio spec — NOT LSP `Content-Length` headers). Never writes logs to `stdout`.
- **Methods:** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`.
- **Tools:**
  1. `vibecode_ingest`: `{ domain, source, name?, probes?, routes?, force? }` → writes contract & returns summary + warnings.
  2. `vibecode_verify`: `{ target, strict?, invariantIds? }` → runs oracle, saves `.vibecode/last-report.json`, returns compact Parity Report.
  3. `vibecode_status`: `{}` → returns contract metadata, hard/soft counts, adapter probe status, last parity summary.
  4. `vibecode_diff`: `{ invariantId }` → returns full diff/metrics for one failing invariant (keeps agent context lean).
- **Resources:** `vibecode://contract`, `vibecode://last-report`.

#### `src/setup/index.mjs`
- `runSetup({ clients = ["auto"], scope = "project", local = false, dryRun = false, cwd, homeDir } = {}) -> SetupReport`
- Idempotently deep-merges `mcpServers["vibecode-anything"]` (preserving all other keys) and installs `SKILL.md` (resolved via `import.meta.url`):
  - **Claude Code:** `.mcp.json` (project) or `~/.claude.json` (global) + `.claude/skills/vibecode-anything/SKILL.md`
  - **Cursor:** `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global) + `.cursor/skills/vibecode-anything/SKILL.md`
  - **Antigravity:** `.agents/skills/vibecode-anything/SKILL.md` + `~/.gemini/antigravity/mcp_config.json` (or `--antigravity-dir` override)

---

## 3. Ordered Milestones for the Executor (`Big Pickle`)

Each milestone is independently shippable and must leave `npm test` 100% green before starting the next.

### Milestone 1 (M1): Core Engine + Contract v0.2 + Upgraded `cli` Ingestor & Oracle
- **Files to create:**
  - `src/core/schema.mjs`, `src/core/store.mjs`, `src/core/parity.mjs`, `src/core/diff.mjs`, `src/core/exec.mjs`, `src/core/adapters.mjs`
  - `src/ingestors/index.mjs`, `src/ingestors/cli.mjs`
  - `src/oracles/index.mjs`, `src/oracles/cli.mjs`
  - `test/schema-parity.test.mjs`, `test/cli-oracle.test.mjs`
- **Files to update:** `src/cli.mjs` (refactor into thin subcommand router adding `ingest`, `status`, `diff`, `--strict`, preserving `init` and `verify` backward compatibility).
- **Key deliverables:**
  - Contract v0.2 validator + v0.1 auto-normalizer + zero-dep JSON Schema subset checker.
  - Safe sandboxed CLI auto-prober (`--help` tree parsing, subcommands, flags, negative probe, JSON schema capture, custom `--probe`).
  - Upgraded CLI differential oracle supporting `stdin`, `env`, `stderr`, `goldenStdout` unified line diffs, `jsonSchema`, `jsonPaths`, output normalization, and Hard/Soft parity gate (`0`/`1`/`2` exit codes).
- **Pitfalls to avoid:**
  - Never run CLI probes in the user's real workspace directory (always use temp cwd).
  - Do not break existing `test/cli.test.mjs` (`report.passed`, `report.parity`, quoted Windows paths in `--target`).
- **Acceptance check:** `node --test ./test/cli.test.mjs ./test/schema-parity.test.mjs ./test/cli-oracle.test.mjs` passes with 0 failures.

### Milestone 2 (M2): `image` Ingestor & Visual/Layout Oracle
- **Files to create:**
  - `src/core/png.mjs`, `src/core/visual.mjs`
  - `src/ingestors/image.mjs`, `src/oracles/image.mjs`
  - `test/image-oracle.test.mjs`
- **Files to update:** `src/ingestors/index.mjs`, `src/oracles/index.mjs` (register `image`, `image_layout`, `image_perceptual`).
- **Key deliverables:**
  - Zero-dep pure-Node PNG decoder/encoder (`node:zlib`, color types 0/2/3/4/6, filters 0–4) + JPEG/WebP header dimension parser + optional `sharp` accelerator.
  - Bilinear resizer for mismatched dimensions, 8×8 luminance SSIM, NTSC YIQ pixel-diff + diff PNG artifact writer, 64-bit dHash, top-K quantized color palette + coverage similarity, recursive XY-cut layout region extractor + bipartite IoU matching, coarse typography band estimator.
  - Strict separation: dimensions/non-blank check is `"hard"`; SSIM, pixel-diff, palette, and region IoU are `"soft"` (warns by default, fails under `--strict`).
- **Pitfalls to avoid:**
  - Always handle mismatched dimensions cleanly via resampling + explicit `dimensionMismatch` flag instead of buffer over-reads.
  - Cap SSIM working resolution to 512px max edge so pure-JS scoring runs in <25ms.
- **Acceptance check:** `node --test ./test/image-oracle.test.mjs` passes with zero external binaries/packages installed.

### Milestone 3 (M3): `url` / `web` Ingestor & Oracle + `repo` / `api` + Ecosystem Bridges
- **Files to create:**
  - `src/ingestors/web.mjs`, `src/oracles/web.mjs`
  - `src/ingestors/api-repo.mjs`, `src/oracles/api-repo.mjs`
  - `src/ingestors/bridges.mjs`
  - `test/web-api-oracle.test.mjs`
- **Files to update:** `src/ingestors/index.mjs`, `src/oracles/index.mjs`, `src/oracles/image.mjs` (allow URL target screenshot capture when Playwright is available).
- **Key deliverables:**
  - Playwright-optional `web` ingestor & oracle (routes, landmarks, `web_flow` interactive replay, `web_network` trace assertions, console/exception checks, bounding boxes) with native `fetch` + HTML landmark fallback when Playwright is absent.
  - Native `http` (`api`) ingestor/oracle and `repo_exports` (`repo`) symbol scanner/verifier.
  - Thin `rea` and `CLI-Anything` JSON contract importers (`--domain rea`, `--domain cli-anything`).
- **Pitfalls to avoid:**
  - Always close Playwright browser instances in `finally` blocks to prevent hanging Node test processes.
  - Normalize dynamic headers/tokens (cookies, timestamps, request IDs) when recording network traces.
- **Acceptance check:** `node --test ./test/web-api-oracle.test.mjs` passes against local `node:http` servers + injected mock Playwright adapter (no external network required).

### Milestone 4 (M4): `video` Ingestor & Temporal State Oracle
- **Files to create:**
  - `src/ingestors/video.mjs`, `src/oracles/video.mjs`
  - `test/video-oracle.test.mjs`
- **Files to update:** `src/ingestors/index.mjs`, `src/oracles/index.mjs` (register `video`, `video_timeline`).
- **Key deliverables:**
  - `ffmpeg`/`ffprobe`-optional video keyframe extractor (`select='gt(scene,...)'` + periodic fallback) AND zero-dep frame-directory ingestor (`--source ./frames/`).
  - Pure-JS `.srt` / `.vtt` subtitle cue parser aligned to keyframe timestamps.
  - State deduplication (`SSIM > 0.985`), transition `changedRegion` bbox extraction, and `O(K * M)` monotone subsequence DP alignment verifying hard state-order parity + soft keyframe SSIM & motion-region IoU.
- **Pitfalls to avoid:**
  - Reject out-of-order state matches (monotone DP must enforce `j_0 < j_1 < ... < j_{K-1}` so reversed workflows fail the hard gate).
  - Emit clear `ADAPTER_MISSING` diagnostic with both `ffmpeg` install instructions and `--source ./frames/` fallback when `ffmpeg` is absent.
- **Acceptance check:** `node --test ./test/video-oracle.test.mjs` passes on synthetic PNG frame sequences + mocked `ffmpeg` process (no `ffmpeg` binary required in CI).

### Milestone 5 (M5): MCP Server, `setup` Command & Benchmark Suite
- **Files to create:**
  - `src/mcp/server.mjs`, `src/setup/index.mjs`
  - `test/mcp-setup.test.mjs`
  - `benchmarks/PROTOCOL.md`, `benchmarks/runner.mjs`, and 4 reference tasks under `benchmarks/tasks/`
- **Files to update:** `src/cli.mjs` (wire `mcp` and `setup` commands), `skills/vibecode-anything/SKILL.md` (document v0.2 multi-modal workflow & MCP tools), `README.md` (update quick start & roadmap).
- **Key deliverables:**
  - Zero-dep stdio JSON-RPC 2.0 MCP server exposing `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, and contract/report resources.
  - Idempotent `vibecode-anything setup` supporting Claude Code, Cursor, and Antigravity (`--clients`, `--scope`, `--local`, `--dry-run`).
  - Reproducible multi-modal benchmark harness (`benchmarks/runner.mjs`) with 4 runnable reference tasks.
- **Pitfalls to avoid:**
  - MCP stdio framing MUST be newline-delimited JSON-RPC 2.0, with zero `console.log()` noise on `stdout`.
  - `setup` tests MUST target temporary `cwd` and `homeDir` — never read or mutate the developer's real home configs.
- **Acceptance check:** `npm test` runs all 7 test suites cleanly in `< 5s` with zero network access and zero optional binaries installed.

---

## 4. Verification & Benchmark Plan

### 4.1 CI Test Suite (`node --test ./test/*.test.mjs`)

All tests use programmatic fixtures (synthetic CLIs, pure-Node encoded PNGs, ephemeral `node:http` servers on port `0`, injected adapter mocks) so CI passes offline with zero external dependencies.

| Test File | Milestone | Exact Test Cases & Assertions |
| :--- | :--- | :--- |
| `test/cli.test.mjs` | Existing | Preserves v0.1 `init` + `verify` against self (`passed: 1, parity: 1, exitCode: 0`). |
| `test/schema-parity.test.mjs` | M1 | 1) Valid v0.2 multi-modal contract passes `validateContract`; 2) Invalid severity / duplicate IDs / out-of-range thresholds report exact field paths; 3) v0.1 contract normalizes transparently to v0.2; 4) `validateJsonSchema` catches missing required keys, wrong types, enum mismatches; 5) `scoreReport` enforces hard=100% fail, soft-warn exit `0`, `--strict` soft-fail exit `1`, and all-skipped `"incomplete"` exit `2`. |
| `test/cli-oracle.test.mjs` | M1 | 1) Auto-probing a fixture CLI discovers `--help`, subcommands (`add`, `json`), and negative flag error without writing to repo cwd; 2) Differential oracle passes matching clone (`parity: 1.0`) across `args`, `stdin`, `stderr`, and JSON schema; 3) Broken clone fails with exact exit-code mismatch, JSON path diff, and unified line-level diff; 4) Output normalizers (`crlf`, `ansi`, `timestamps`) prevent false failures. |
| `test/image-oracle.test.mjs` | M2 | 1) Pure-Node PNG round-trip encode/decode across RGB/RGBA/indexed fixtures; 2) Identical image scores `ssim === 1.0`, `diffRatio === 0`, `layoutIoU === 1.0`, `paletteSimilarity === 1.0`; 3) Minor 2px color/shift tweak passes soft thresholds (`ssim >= 0.85`); 4) Major layout/color break triggers soft warn (exit `0`) by default and fails under `--strict` (exit `1`), writing diff PNG to `.vibecode/cache/diffs/`; 5) Mismatched dimensions trigger `dimensionMismatch` without crashing; 6) Non-PNG without `sharp` returns exact header dimensions + `ADAPTER_MISSING` diagnostic. |
| `test/web-api-oracle.test.mjs` | M3 | 1) Ephemeral `node:http` app: HTTP fallback ingests routes + HTML landmarks without Playwright and verifies matching vs broken target; 2) Mocked Playwright adapter ingests & replays `web_flow` (fill/click/waitFor), `networkCalls`, and `boundingBoxes`, failing on console errors or missing POST call; 3) Missing Playwright skips `web_flow` with `ADAPTER_MISSING` and sets `incomplete` when no other checks run; 4) Native `http` API oracle verifies JSON subset/schema; 5) `repo_exports` catches missing exported function; 6) `rea` & `CLI-Anything` bridge fixtures import cleanly into valid v0.2 contracts. |
| `test/video-oracle.test.mjs` | M4 | 1) Frame-directory ingestor deduplicates repeated frames, extracts 4 distinct states + transition `changedRegion` bboxes, and aligns `.srt`/`.vtt` cues; 2) Candidate sequence with extra intermediate animation frames (stretched timing) passes monotone alignment (`hard.parity === 1.0`); 3) Candidate with swapped/reversed states (`state-0 -> state-2 -> state-1`) FAILS hard order gate; 4) Candidate with wrong visual theme passes hard order only if structurally matched, or fails soft SSIM under `--strict`; 5) Mocked `ffmpeg` adapter parses scene timestamps; 6) Missing `ffmpeg` on `.mp4` returns `ADAPTER_MISSING` with `--source ./frames/` fallback hint. |
| `test/mcp-setup.test.mjs` | M5 | 1) Spawned `vibecode-anything mcp` completes `initialize` → `tools/list` → `tools/call` (`vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`) → `resources/read` with strictly clean `stdout` JSON-RPC lines; 2) `setup --dry-run` reports planned changes without writing; 3) `setup` merges into existing `.mcp.json` / `.cursor/mcp.json` / Antigravity config without clobbering pre-existing servers and copies `SKILL.md`; 4) Running `setup` twice is 100% idempotent. |

### 4.2 A/B Benchmark Protocol (`raw agent prompting` vs. `agent + vibecode-anything`)

**Hypothesis:** Giving a coding agent an executable `.vibecode/contract.json` + Differential Oracle increases first-pass and final behavioral parity while cutting human interventions and eliminating false-positive "Done!" claims.

#### Benchmark Suite (4 Standardized Reference Tasks under `benchmarks/tasks/`)
1. **`01-cli-csv-tool` (CLI):** Multi-subcommand CSV/JSON filter & stats CLI (`12` hard invariants covering flags, stdin pipes, edge cases, JSON schema, non-zero exit codes).
2. **`02-web-kanban-mini` (Web/URL):** Local 3-column task board with add/move/filter flows & REST API (`8` hard flow/API/landmark invariants + `2` soft layout checks).
3. **`03-image-pricing-card` (Image-to-UI):** Programmatically generated 3-tier pricing card mockup PNG (`2` hard dimension/non-blank checks + `3` soft region IoU, palette, and SSIM checks).
4. **`04-video-modal-wizard` (Video-to-Flow):** 4-state onboarding modal frame sequence + `.srt` cues (`1` hard 4-state monotonic transition invariant + `2` soft keyframe SSIM & motion-region IoU checks).

#### Experimental Controls
- **Identical environment per pair:** Same LLM/agent, same system prompt baseline, same starter directory, same turn cap (`maxTurns = 15`), and fresh git worktree per run (`N >= 3` trials per task per arm).
- **Control Arm (`raw`):** Agent receives the raw reference (CLI docs / URL / PNG / demo frames) and prose prompt; NO access to `vibecode-anything`.
- **Treatment Arm (`vibecode`):** Agent runs `vibecode-anything` (CLI or MCP) to ingest the reference into `.vibecode/contract.json` and iterates against `vibecode-anything verify` until the gate passes or turn cap is hit.
- **Blinded Evaluation:** After each arm declares completion, `benchmarks/runner.mjs` grades BOTH final builds against an immutable, held-out golden contract (preventing reward hacking via contract edits!).

#### Metrics Emitted by `benchmarks/runner.mjs`
- `firstPassHardParity`: Hard behavioral parity after the agent's first build attempt.
- `finalHardParity`: Hard behavioral parity at completion (against held-out golden contract).
- `finalSoftScore`: Mean soft perceptual/visual score (`[0, 1]`).
- `falseDoneRate`: Fraction of runs where the agent claimed "done" while `finalHardParity < 1.0`.
- `iterationsToGate`: Number of verify/fix cycles until `gate.passed === true` (`null` if never passed).
- `humanInterventions`: Count of user corrections required (0 in automated runs; tracked in live human trials).
- `wallClockSec` & `totalTokens`: Cost/latency overhead of the verification loop.

**Output format:** `benchmarks/runner.mjs --results <dir>` writes `benchmarks/summary.json` and prints a Markdown comparison table comparing Control vs. Treatment means and deltas across all 4 tasks.
