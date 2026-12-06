# Drop-In Proposal: `README.md` Hero & Capabilities Refresh for `v0.5.0`

> **Note for Technical / Local Orca:** Per repository territory rules, Marketing does not edit `README.md` directly. This file is a copy-ready diff proposal to align `README.md` top sections (`lines 46-55` and `lines 202-204`) from `v0.4.0` to `v0.5.0` and reference the new `assets/architecture-v05.svg` and `assets/v05-capabilities-card.svg` assets.

---

## 1. Updated Hero Subheader & Quick Install Snippet

```markdown
<div align="center">

<img src="assets/logo.png" width="92" alt="vibecode-anything logo" />

# vibecode-anything `v0.5.0`

### Stop letting AI coding agents grade their own homework.

**Open-source, local-first CLI (`31` subcommands, `12` exporters) & stdio MCP (`10` tools) differential verification engine — turn any live CLI, test suite (`--domain test`), Android app (`--domain android`), Web UI, API spec, media flow, or Git repo into executable golden traces + isolated `~/.vibecode-vault/` holdouts.**

<code>npx vibecode-anything setup</code>
```

---

## 2. Updated Capability Comparison Table (`v0.5.0`)

```markdown
| Capability | Raw Prompt | Single-Domain Tools | `vibecode-anything` v0.5.0 |
| :--- | :--- | :--- | :--- |
| **Multi-domain coverage** | Prose & screenshots only | 1 domain (Playwright *or* snapshot *or* OpenAPI) | **8 core domains** (`cli`, `test`, `android`, `web`, `image`, `video`, `api`, `repo`) + **21 ingest formats** |
| **Hidden holdouts & anti-cheat** | None (agent grades its own tests) | Tests live inside the repo where agents can edit them | **Isolated `~/.vibecode-vault/` holdouts** + anti-cheat gate (`STUB_CONSTANT_OUTPUT`, overfit & SHA-256 tamper detection) |
| **Zero-Assumption Spec & Config** | Agent invents missing behavior | Manual markdown docs that drift | Deterministic **`.vibecode/SPEC.md`** (`vibecode://spec`) + **`.vibecode/config.json`** (`string[]` argv arrays) |
| **Autonomous build loop** | Single giant context window degrades | External wrapper scripts | **Goldfish fresh-context `run` loop** (`claude`, `codex`, `agy`, `opencode`, `mock:`) + **10 MCP tools** (`diagnose`, `flake`, etc.) |
| **Incremental speed** | Re-runs everything from scratch | Full suite re-execution | Dependency-ordered **`--slice`**, **`--affected`**, **`watch --smart`**, and **SHA-256 `--cache`** (`2.20x` replay) |
| **Visual & behavioral proof** | *"Looks good to me!"* | Raw terminal logs | **Self-contained `.vibecode/report.html`** (Before/After split, diff heatmap, convergence chart, unified diff) |
| **Install footprint** | Fragile ad-hoc scripts | Heavy dependency trees | **0 runtime dependencies** (pure Node.js `>=20`; optional `Playwright`, `sharp`, `ffmpeg`, `adb` degrade cleanly) |
```

---

## 3. Updated Architecture & v0.5.0 Capabilities Assets

Replace `assets/architecture-v04.svg` in the `## How It Works` section (keeping `assets/architecture-v04.svg` intact on disk for backward compatibility) and optionally embed `assets/v05-capabilities-card.svg`:

```markdown
<p align="center">
  <img src="assets/architecture-v05.svg" width="900" alt="vibecode-anything v0.5.0 closed-loop differential verification architecture" />
</p>

<p align="center">
  <img src="assets/v05-capabilities-card.svg" width="900" alt="vibecode-anything v0.5.0 capabilities comparison: --domain test, --domain android, --no-default-probes, .vibecode/config.json, setup --update" />
</p>
```

---

## 4. `v0.5.0` Quick Commands Block (verified against `src/cli.ts`)

```bash
vibecode-anything --version
vibecode-anything ingest --domain test --source "node --test" --force
vibecode-anything lock --config .vibecode/config.json --force
vibecode-anything ingest --domain android --source "com.example.app/.MainActivity" --device emulator-5554 --force
vibecode-anything setup --update
vibecode-anything doctor --pretty
```
