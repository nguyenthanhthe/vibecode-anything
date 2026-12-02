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
  .vibecode/contract.json   ◄── Universal Interchange Format
          │
          ▼
  ┌───────────────┐
  │   2. BUILD    │  Your coding agent (Claude Code / Cursor / Antigravity / Codex)
  └───────┬───────┘  implements piece-by-piece using the contract
          │
          ▼
  ┌───────────────┐
  │   3. ORACLE   │  Replays golden traces against the new build
  └───────┬───────┘
          │ outputs
          ▼
    Parity Report (e.g. 14/15 checks pass · 93.3% behavioral parity)
          │
          ├── < 100% ──► Exact diff fed back to agent ──► Loop to Build
          └── = 100% ──► Parity Gate Passed (Ship)
```

## Contract Schema (`.vibecode/contract.json`)

The contract is the single source of truth shared between Ingestors, Coding Agents, and Oracles:

```json
{
  "version": "0.1.0",
  "target": {
    "name": "example-app",
    "domain": "cli | web | api | desktop",
    "source": "https://example.com or ./legacy-cli"
  },
  "invariants": [
    {
      "id": "inv-1",
      "type": "command | http | flow",
      "description": "Help command exits 0 and lists subcommands",
      "input": { "args": ["--help"] },
      "expected": { "exitCode": 0, "stdoutContains": ["Usage:"] }
    }
  ],
  "thresholds": {
    "behavioralParity": 1.0,
    "visualSimilarity": 0.9
  }
}
```

## Ecosystem Interoperability

Instead of reimplementing specialized tools, `vibecode-anything` acts as a thin, composable protocol layer:

| External Tool | Role in `vibecode-anything` |
| :--- | :--- |
| `morluto/rea` | **Ingestor** for compiled binaries / Electron apps → emits `.vibecode/contract.json` |
| `HKUDS/CLI-Anything` | **Ingestor / Oracle** for GUI desktop software wrapped as deterministic CLIs |
| `erkamyaman/rust-anything` | **Specialized Oracle** when the target language is Rust |
| `superpowers` / `SKILL.md` | **Execution Discipline** driving the agent during the Build phase |
