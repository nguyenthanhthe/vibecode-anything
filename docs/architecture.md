# Architecture — `vibecode-anything`

`vibecode-anything` brings the **Differential Verification Oracle** pattern (popularized by `rust-anything` for Rust ports and `rea` for binary reverse engineering) to **general-purpose vibecoding across any target domain**.

## Core Loop

```
  [Reference Input]
  (URL | CLI | Video | Binary via rea | App via CLI-Anything)
          │
          ▼
  ┌───────────────┐
  │   1. INGEST   │  Captures golden behavioral traces & invariants
  └───────┬───────┘
          │ writes
          ▼
  .vibecode/contract.json   ◄── Visible Interchange Contract (agent + MCP)
  .vibecode/holdouts.json   ◄── Partitioned unseen holdouts (verify-only)
  .vibecode/SPEC.md         ◄── Deterministic zero-assumption spec
          │
          ▼
  ┌───────────────┐
  │   2. BUILD    │  Your coding agent (Claude Code / Cursor / Antigravity / Codex)
  └───────┬───────┘  implements piece-by-piece using SPEC.md & contract.json
          │
          ▼
  ┌───────────────┐
  │   3. ORACLE   │  Replays visible + partitioned holdout traces against build
  └───────┬───────┘
          │ writes .vibecode/last-report.json
          ▼
    Parity Report (e.g. 14/15 checks pass · 93.3% behavioral parity)
          │
          ├── < 100% ──► Exact diff (redacted for holdouts) fed back ──► Loop to Build
          └── = 100% ──► Parity Gate Passed (Ship)
```

### Workspace Files (`.vibecode/`)

- `.vibecode/contract.json` — Universal Interchange Format containing visible invariants, target metadata, artifacts, thresholds, and build slices (shared with coding agents and MCP `vibecode://contract`).
- `.vibecode/holdouts.json` — Partitioned unseen holdout invariants (`holdout: true`) kept out of `.vibecode/contract.json` and MCP tools/resources, loaded and merged transparently during `verify` with redacted failure diffs.
- `.vibecode/SPEC.md` — Deterministic zero-assumption re-implementation specification generated from visible invariants (never includes holdout inputs or expected outputs).
- `.vibecode/last-report.json` — Latest parity report emitted by the differential oracle.

## Contract Schema (`.vibecode/contract.json`)

The contract (`schemaVersion: "0.2.0"`, used across v0.2/v0.3+) is the single source of truth shared between Ingestors, Coding Agents, and Oracles:

```json
{
  "schemaVersion": "0.2.0",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "generator": {
    "name": "vibecode-anything",
    "version": "0.3.0",
    "adapter": "cli"
  },
  "target": {
    "name": "example-app",
    "domains": ["cli"],
    "sources": [
      {
        "id": "src-1",
        "kind": "cli",
        "ref": "./legacy-cli",
        "meta": {}
      }
    ]
  },
  "artifacts": {
    "root": ".vibecode/artifacts",
    "files": {}
  },
  "thresholds": {
    "hardBehavioralParity": 1.0,
    "softPerceptualParity": 0.85,
    "softGateMode": "warn",
    "defaults": {
      "minSSIM": 0.85,
      "maxPixelDiffRatio": 0.1,
      "colorDelta": 0.1,
      "minLayoutIoU": 0.75,
      "minPaletteSimilarity": 0.8,
      "stateMatchFloor": 0.7,
      "minMotionRegionIoU": 0.55
    }
  },
  "invariants": [
    {
      "id": "inv-cli-help",
      "domain": "cli",
      "type": "command",
      "severity": "hard",
      "description": "Help command exits 0 and lists subcommands",
      "tags": ["cli", "help"],
      "sourceId": "src-1",
      "input": { "args": ["--help"] },
      "expected": { "exitCode": 0, "stdoutContains": ["Usage:"] },
      "tolerance": {}
    }
  ],
  "slices": [
    {
      "id": "slice-cli-core",
      "title": "CLI core help and flags",
      "invariantIds": ["inv-cli-help"],
      "dependsOn": [],
      "status": "pending"
    }
  ]
}
```

When an invariant carries `holdout: true` (with optional safe `holdoutHint`), `writeContract()` partitions it into `.vibecode/holdouts.json` so `.vibecode/contract.json` contains only visible invariants, while `.vibecode/SPEC.md` provides a deterministic zero-assumption specification generated strictly from visible invariants.

## Ecosystem Interoperability

Instead of reimplementing specialized tools, `vibecode-anything` acts as a thin, composable protocol layer:

| External Tool | Role in `vibecode-anything` |
| :--- | :--- |
| `morluto/rea` | **Ingestor** for compiled binaries / Electron apps → emits `.vibecode/contract.json` |
| `HKUDS/CLI-Anything` | **Ingestor / Oracle** for GUI desktop software wrapped as deterministic CLIs |
| `erkamyaman/rust-anything` | **Specialized Oracle** when the target language is Rust |
| `superpowers` / `SKILL.md` | **Execution Discipline** driving the agent during the Build phase |
