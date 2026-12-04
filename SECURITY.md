# Security Policy

`vibecode-anything` executes local reference probes, evaluates untrusted candidate builds, processes HTTP traces, and generates standalone HTML reports. Security and isolation are first-class architectural invariants.

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `0.4.x` | Yes |
| `< 0.4.0` | No (please upgrade to `0.4.x`) |

## Security Architecture & Built-In Controls

### 1. Local-First Execution & Zero Runtime Dependencies
- All ingestion, differential verification, image diffing, and MCP serving run 100% locally. Nothing is uploaded to external servers.
- `package.json` maintains **`dependencies: {}` (0 runtime npm dependencies)**, eliminating third-party transitive supply-chain exposure at runtime.

### 2. CLI & Process Sandbox Isolation
- CLI probes (`ingest` and `verify`) run inside isolated temporary directories with bounded execution timeouts, deterministic locale/timezone defaults (`TZ=UTC`, `LC_ALL=C`), and cross-platform process-tree cleanup on timeout.
- Windows `.cmd`/`.bat` shims are invoked via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` rather than `shell: true`, preventing argument injection and Node `DEP0190` issues.
- **Important:** Always review reference commands and target executables before running `ingest`, `verify`, or `run`. `vibecode-anything` isolates working directories, not OS-level kernel/user namespaces — run untrusted binaries inside a container or VM.

### 3. External Holdout Vault & Anti-Cheat Integrity
- Holdout invariants (negative probes, explicit `--holdout-route` paths, and 20% trace partitions) are stored outside the project workspace in `~/.vibecode-vault/<sha256-16>/holdouts.json` (configurable via `VIBECODE_VAULT_DIR`).
- Holdouts are excluded from `.vibecode/contract.json`, `.vibecode/SPEC.md`, and all MCP resources (`vibecode://contract`, `vibecode://spec`, `vibecode://report`).
- Failing holdout details and reproduction commands are redacted by default. Revealing them is an explicit local CLI action (`--reveal-holdouts`) and is never exposed over MCP.
- Closed-loop `vibecode-anything run` computes SHA-256 digests of the contract and holdout vault before and after every agent iteration, halting immediately with `CONTRACT_TAMPERED` if an agent mutates oracle files.

### 4. Secret, Credential & Path Redaction
- HAR imports (`--from-har`), authenticated probes (`--header`, `--storage-state`), `.vibecode/SPEC.md`, and `.vibecode/report.html` automatically redact:
  - Sensitive headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, `X-Auth-Token`, etc.)
  - Embedded URL basic-auth credentials (`scheme://user:pass@host`) and sensitive query parameters (`token`, `api_key`, `secret`, `password`, `sig`, etc.)
  - Standalone `Bearer` tokens and `~/.vibecode-vault` filesystem paths.

### 5. Self-Contained HTML / XSS Protection
- `.vibecode/report.html` contains zero external network scripts, fonts, or stylesheets.
- Every untrusted string (stdout/stderr, diffs, URLs, invariant descriptions, headers) is strictly HTML-escaped (`escapeHtml`) and script-escaped (`\u003c`, `\u003e`, `\u0026`, `\u2028`, `\u2029`) before embedding.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/nguyenthanhthe/vibecode-anything/security/advisories/new) with:

1. Affected version (`vibecode-anything --help` / `package.json` version) and OS / Node.js version.
2. Clear reproduction steps or a minimal proof-of-concept.
3. Affected component (e.g., CLI sandbox, holdout vault redaction, HAR/spec secret stripping, HTML report escaping, MCP server).
4. Impact assessment and any suggested remediation.

### Response Expectations
- **Acknowledgment:** Within 72 hours.
- **Triage & fix timeline:** Critical issues (sandbox escape, credential leak, XSS in `report.html`, holdout disclosure over MCP) are prioritized for an immediate patch release.
- **Disclosure:** Coordinated disclosure once a verified fix is published.
