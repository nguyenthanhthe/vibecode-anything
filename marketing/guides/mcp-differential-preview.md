# Guide: Zero-Dep MCP Protocol Differential Engine (`--domain mcp`, `Preview · feat/team-technical @ 1c6bb6a`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ 1c6bb6a`):** The `--domain mcp` (`mcp_protocol`) differential engine, `connectMcpClient`, `ingestMcp`, `verifyMcpProtocol`, and `examples/tech-mcp-differential/run.ts` are part of `[SHIP-T2M-C5]` on `origin/feat/team-technical` (`1c6bb6a`) and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`).

```bash
# Run the self-contained Cycle 5 offline walkthrough on feat/team-technical (24.01s, zero .vibecode/ residue)
node examples/tech-mcp-differential/run.ts

# Instant zero-residue A/B differential check across any two stdio MCP servers
vibecode-anything compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty
```

![MCP Protocol Differential Engine preview diagram](../../assets/mcp-protocol-preview.svg)

---

## 1. Four-Stage Stdio MCP Differential Pipeline (`--domain mcp` & `mcp_protocol`)

`[SHIP-T2M-C5]` adds a zero-dependency Model Context Protocol differential engine (`9` core domains with `+mcp`, `33` CLI subcommands, `11` MCP tools) across `src/core/mcp-client.ts`, `src/ingestors/mcp.ts`, and `src/oracles/mcp.ts`:

1. **Stdio Spawn & Framing (`01`):** `connectMcpClient` spawns stdio MCP servers (`node`, Python, Go, Rust, or `dist/cli.js mcp`) with `validateMcpCmdShimTokens`, negotiates both newline-delimited JSON (NDJSON) and UTF-8 `Content-Length` framing (including split `Content-Type` + `Content-Length` headers across chunk boundaries), enforces clean stdout via `requireCleanStdout` (catching stray `console.log` / `WARN: debug print polluting stdout` corruption), and rejects HTTP/WS URLs pre-spawn with `CONFIG_INVALID` (exit `2`) across `ingest`, `verify`, and `compare`.
2. **Catalog & Probe Parity (`02`):** Captures `initialize` handshake (`protocolVersion`, `capabilities`), `ping`, `tools/list`, `resources/list`, and `prompts/list` schemas (`inputSchema` drift detection), automatically invokes non-destructive `readOnlyHint` tools plus explicit `--probe` RPC specs (`parseMcpProbeSpec`), and normalizes volatile fields with `normalizeJsonLeaves` on `jsonSubset`/`jsonPaths` and `--normalize crlf,ansi,timestamps,paths,trim`.
3. **Vault Holdouts & Security Guards (`03`):** Seals `4` negative protocol holdouts inside external `~/.vibecode-vault/` (`-32601` unknown method, `__vibecode_unknown_tool__` returning `isError: true`, `-32602` missing tool name, and `-32700` malformed JSON, each tagged with `mustSurviveAfter: true` to confirm server survival after malformed frames), scrubs `--var` secrets while `isSecretFreeText` preserves ANSI reference output, enforces prototype-pollution guards (`sanitizeMcpJsonValue`, `assertNoForbiddenObjectKeysDeep`), blocks `input.cwd` vault-exclusion leaks, and detects deep `expected.tools[]` contract tampering inside `diffContracts()`.
4. **Compare, Lock & Self-Dogfood (`04`):** Supports zero-residue ephemeral checks (`compare --domain mcp`), persisted contract locks (`ingest` -> `verify --strict` -> `lock`), contract audits (`diagnose --brief`, `lint --strength`), and live self-dogfooding against `vibecode-anything mcp` itself.

---

## 2. Verified CLI, Self-Dogfooding & Stdio MCP Workflows

```bash
# 1. Instant zero-residue live A/B comparison across two stdio MCP servers
vibecode-anything compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty

# 2. Live self-dogfooding against vibecode-anything's own stdio MCP server
vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty

# 3. Ingest a reference stdio MCP server with explicit probes, then verify strictly
vibecode-anything ingest --domain mcp --source "node ./ref-mcp.mjs" --probe "tool:ping_info" --force
vibecode-anything ingest --domain mcp --source "node ./ref-mcp.mjs" --probe 'tool:sum={"a":4,"b":5}' --force
vibecode-anything verify --target "node ./new-mcp.mjs" --strict --pretty

# 4. Inspect failures, audit contract strength, and lock golden stdio MCP behavior
vibecode-anything diagnose --brief
vibecode-anything lint --strength
vibecode-anything lock --domain mcp --source "node ./ref-mcp.mjs" --force

# 5. Drive over stdio JSON-RPC 2.0 MCP (vibecode_ingest, vibecode_verify, vibecode_compare, vibecode_lock with domain: "mcp")
vibecode-anything mcp
```

---

## 3. SDK Exports & Verified `[SHIP-T2M-C5]` Proof Numbers (`feat/team-technical @ 1c6bb6a`)

- **New SDK Exports (`src/index.ts`):** `connectMcpClient`, `ingestMcp`, `parseMcpProbeSpec`, `verifyMcpProtocol`, `verifyMcpInvariant`, `MAX_MCP_TIMEOUT_MS`, `DEFAULT_MCP_TIMEOUT_MS`, `SUPPORTED_MCP_PROTOCOL_VERSIONS`, `sanitizeMcpJsonValue`, and `validateMcpCmdShimTokens`.
- **Full Test Suite (`npm test`):** **`1244/1245` passed (`0` failed, `1` skipped, `357.41s`)**, including `16/16` permanent adversarial red-team tests (`test/adversarial-cycle5-mcp.test.ts`), `5/5` integration/self-dogfooding tests (`test/mcp-domain.test.ts`), `27/27` docs/examples tests (`test/examples-docs.test.ts`), and `13/13` security-core tests (`test/security-core.test.ts`).
- **Build & Typecheck Gates:** `npm run typecheck` (`1,835 ms`), `npm run typecheck:all` (`5,921 ms`), and `npm run build` (`2,670 ms`) exit `0`.
- **Benchmarks (`npm run bench`):** **`128/128` (`100.0%`)** Oracle caught vs **`0/128` (`0.0%`)** Naive Baseline, with **`2.71x`** `--cache` replay speedup (`73.67s`).
- **Offline Walkthroughs (zero `.vibecode/` residue):** All `6` `examples/tech-*/run.ts` walkthroughs exit `0`, including `examples/tech-mcp-differential/run.ts` (`24.01s`).
- **Surface, Gate 2 & Footprint:** **`9`** core domains (`+mcp`), **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, **`6/6`** Gate 2 review/challenger shards green, `skills/vibecode-anything/SKILL.md` at **`77` content lines** (`< 80`), and **`0 runtime dependencies`** (`"dependencies": {}`, `Node.js >= 20`).

See [MCP Protocol Differential Launch Teaser](../launches/mcp-differential-teaser.md), [Instant Live A/B Compare Preview Guide](live-compare-preview.md), [Managed Serve Lifecycle Preview Guide](managed-serve-preview.md), [Cycle 3 Red-Team Hardening & Dogfood Preview](redteam-dogfood-preview.md), [Security & Redaction Policy](../../SECURITY.md), or the [Marketing & Distribution Index](../README.md).
