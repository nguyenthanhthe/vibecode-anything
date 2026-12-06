# Guide: Managed Candidate Server Lifecycle (`Preview — feat/team-technical @ 7b87d2d`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ 7b87d2d`):** The `--serve`, `--wait-on`, and `--serve-timeout` flags, `.vibecode/config.json` `serve` / `waitOn` / `serveTimeoutMs` fields, and `flake --config` support are part of `[SHIP-T2M-C2]` on `origin/feat/team-technical` and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical`.

```bash
# Run the self-contained offline walkthrough on feat/team-technical (exit 0, 33.06s)
node examples/tech-managed-serve/run.ts

# Or boot, probe, verify strictly, and tear down a candidate server in one command
vibecode-anything verify --target http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health --serve-timeout 15000 --strict
```

![Managed Serve Lifecycle architecture diagram](../../assets/managed-serve-lifecycle.svg)

---

## 1. Zero-Glue Server Lifecycle (`--serve`, `--wait-on`, `--serve-timeout`)

CI workflows and agent repair loops normally wrap HTTP/web verification in fragile shell glue (`node server.js & PID=$!; sleep 2; ...; kill $PID`) that leaks orphan processes on timeouts, skips Windows `.cmd` shim validation, or exposes runtime secrets when a server crashes before binding its port.

`[SHIP-T2M-C2]` integrates candidate server lifecycle management directly into the CLI (`src/core/serve.ts` + `src/cli.ts`):

1. **Shell-Free Spawn & Config (`01`):** Validates and launches the server command with `shell: false` (via CLI `--serve` or `.vibecode/config.json` `serve` string/`string[]` argv array).
2. **Loopback SSRF Readiness Probe (`02`):** Polls `--wait-on` (`http://`, `https://`, or `tcp://`) using `createLoopbackOnlyLookup()` to block DNS rebinding and non-loopback targets, or enforces an `800 ms` stability window when no `waitOn` target is provided or inferred.
3. **Contract Execution & Output Scrubbing (`03`):** Executes the differential oracle (`verify`, `flake`, `lock`, `ingest`, `record`, or `run`) while capturing a bounded `16 KiB` stdout/stderr ring tail and scrubbing secrets from `SERVE_EXITED` / `SERVE_TIMEOUT` errors.
4. **Full Process-Tree Teardown (`04`):** Guarantees cleanup on pass, fail, timeout, or `SIGINT` via `taskkill /PID <pid> /T /F` on Windows (`win32`) and process-group `process.kill(-pid, "SIGTERM")` (`300 ms` grace) escalating to `SIGKILL` on POSIX.

---

## 2. Exact Flags, Supported Commands & `inferWaitOnUrl()`

Verified against `origin/feat/team-technical:src/cli.ts`:

- **CLI Surface (`feat/team-technical @ 7b87d2d`):** `32` subcommands (`31` on `origin/master` + `record`), `83` flags (`58` `VALUE_FLAGS` + `25` `BOOL_FLAGS`).
- **New Managed Serve Flags:**
  - `--serve <cmd>`: Non-empty command string to boot the candidate server (`--serve` cannot be repeated; rejects control characters and unquoted shell operators).
  - `--wait-on <url>`: Explicit `http://`, `https://`, or `tcp://` readiness probe URL (requires `--serve` or `config.serve`).
  - `--serve-timeout <ms>`: Integer timeout between `100` and `120000` milliseconds (default `15000`).
- **Supported Commands (`6`):** `verify`, `flake`, `lock`, `ingest`, `record`, `run`.
- **`flake --config <path>`:** `cmdFlake` now calls `loadCliConfig(flags)`, loading `target`, `targets`, `headers`, `strict`, `serve`, `waitOn`, and `serveTimeoutMs` from `.vibecode/config.json` (or `--config <path>`).
- **`inferWaitOnUrl()`:** When `--serve` (or `config.serve`) is configured without an explicit `--wait-on` or `config.waitOn`, the CLI automatically infers an HTTP/HTTPS readiness URL from `--target` or `--targets` (`web`, `api`, etc.) before falling back to the `800 ms` stability window.

### Common Workflows

```bash
# 1. Verify strictly against a managed server with explicit HTTP readiness probe
vibecode-anything verify --target http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health --serve-timeout 15000 --strict

# 2. Drive verify and multi-pass flake checks directly from .vibecode/config.json
vibecode-anything verify --config .vibecode/config.json --strict
vibecode-anything flake --config .vibecode/config.json --runs 3

# 3. Record live traffic from an auto-booted upstream server into HAR 1.2 + contract + vault
vibecode-anything record --upstream http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health --max-requests 5

# 4. Ingest, lock, or run a fresh-context agent loop with managed serve
vibecode-anything ingest --domain api --source ./openapi.yaml --serve "node ./dist/server.js" --wait-on tcp://127.0.0.1:4000
vibecode-anything lock --source ./openapi.yaml --domain api --target http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health
vibecode-anything run --config .vibecode/config.json --agent claude --max-iterations 5 --strict
```

---

## 3. `.vibecode/config.json` Schema (`src/core/config.ts`)

`VibecodeConfig` adds three validated fields on `feat/team-technical`:

```json
{
  "domain": "api",
  "name": "orders-service",
  "target": "http://127.0.0.1:4000",
  "serve": ["node", "./dist/server.js", "--port", "4000"],
  "waitOn": "http://127.0.0.1:4000/health",
  "serveTimeoutMs": 15000,
  "strict": true
}
```

- `serve?: CommandSpec`: String or non-empty `string[]` argv array (preserves tokens verbatim without shell re-quoting; rejects control characters and paths inside `~/.vibecode-vault/`).
- `waitOn?: string`: Explicit `http://`, `https://`, or `tcp://` URL (rejects control characters and embedded userinfo credentials like `http://user:pass@127.0.0.1`).
- `serveTimeoutMs?: number`: Finite number in `100..120000` (floored to integer; defaults to `15000`).

---

## 4. Lifecycle & Security Guarantees (`src/core/serve.ts`)

| Mechanism | Bound / Rule | Purpose |
| :--- | :--- | :--- |
| **Shell-Free Spawn** | `shell: false`; rejects `;`, `&`, `&&`, `\|`, `\|\|`, `` ` ``, `$(`, `<`, `>` (`CONFIG_INVALID`) | Prevents command injection in `--serve` and `config.serve` |
| **Windows Shim Guard** | `buildWindowsCmdSpawn()`; rejects `[\r\n%!&\|<>^]` in `.cmd`/`.bat` tokens | Blocks `cmd.exe` metacharacter injection on Windows |
| **Loopback SSRF & DNS Rebinding** | `http:`/`https:`/`tcp:` only; rejects metadata hosts, userinfo, non-canonical numeric IPv4; normalizes `0.0.0.0 -> 127.0.0.1` and `:: -> ::1`; socket-level `createLoopbackOnlyLookup()` (`ERR_SSRF_BLOCKED`) | Ensures probes only connect to `127.0.0.0/8`, `::1`, or `::ffff:127.0.0.0/8` |
| **Readiness & Stability Bounds** | `15,000 ms` default (`100..120,000 ms`); `100 ms` poll interval; `1,500 ms` per-probe cap; `0 < statusCode < 500` for HTTP; `800 ms` stability window when no `waitOn` | Distinguishes ready servers from early crashes or 5xx startup stubs |
| **Vault & Secret Isolation** | Rejects `VIBECODE_VAULT_DIR` override in `serve` env and `serve.cwd` inside vault (`CONFIG_INVALID`); `16 KiB` stdout/stderr tail (`1024`-char excerpt); `redactSensitiveText(redactRuntimeVars(...))` on `SERVE_EXITED` / `SERVE_TIMEOUT` | Prevents vault tampering and secret leaks in CI crash logs |
| **Process-Tree Teardown** | `taskkill /PID <pid> /T /F` (`win32`) or `-pid` `SIGTERM` (`300 ms` grace) -> `SIGKILL` (POSIX); destroys stdio streams + `child.unref()` | Leaves zero orphan servers or locked ports after pass, fail, timeout, or `SIGINT` |

---

## 5. Verified Proof Numbers (`feat/team-technical @ 7b87d2d`)

- **Full Test Suite (`npm test` on Windows + global `sharp`):** `1177 / 1178` passed, `0` failed, `1` skipped (`211.56s`), closing `[REQ-M2T-003]`.
- **Offline Walkthroughs (zero `.vibecode/` repo residue):**
  - `examples/tech-managed-serve/run.ts`: `exit 0` (`33.06s`)
  - `examples/tech-v05-test-android/run.ts`: `exit 0` (`25.10s`) — exercises `--domain test`, `--domain android --device`, `--no-default-probes`, `.vibecode/config.json` argv arrays, and MCP `v0.5.0` parity (`10` tools, `4` resources, `2` prompts).
- **Benchmark & Footprint:** `128 / 128` (`100.0%`) Oracle caught vs `0 / 128` (`0.0%`) naive baseline (`18` tasks, `80` invariants, `9` categories; `1.58x` `--cache` replay on `feat/team-technical`), `0` runtime dependencies (`"dependencies": {}`), `skills/vibecode-anything/SKILL.md` at `77` lines (`< 80`).

See [Security & Redaction Policy](../../SECURITY.md) for the full vault isolation and redaction threat model, or return to the [Marketing & Distribution Index](../README.md).
