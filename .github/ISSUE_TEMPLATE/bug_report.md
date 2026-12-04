---
name: Bug Report
about: Report a reproducible bug, false positive/negative in the differential oracle, or CLI/MCP crash.
title: "[Bug]: "
labels: ["bug"]
assignees: ""
---

## Summary
A concise description of what went wrong and what you expected to happen.

## Environment
- **OS:** (e.g., Windows 11 PowerShell 5.1, Ubuntu 24.04, macOS 15)
- **Node.js version:** (`node -v`)
- **`vibecode-anything` version:** (`vibecode-anything --help`)
- **Domain:** (`cli` / `web` / `api` / `repo` / `image` / `video` / `mcp` / `run`)

<details>
<summary>Output of <code>vibecode-anything doctor</code></summary>

```json
Paste output here (remove any private paths if needed)
```

</details>

## Steps to Reproduce
1. Run `vibecode-anything ingest ...`
2. Run `vibecode-anything verify ...` (or `run` / `watch` / `mcp`)
3. Observe error or unexpected parity result

## Actual vs. Expected Behavior
- **Actual:**
- **Expected:**

## Logs / Minimal Repro
```text
Paste relevant stderr, exit code, or `.vibecode/last-report.json` excerpt here.
Do NOT paste secrets, auth tokens, or private cookies.
```
