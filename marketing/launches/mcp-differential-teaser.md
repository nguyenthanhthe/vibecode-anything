# Launch Teaser: Zero-Dep MCP Protocol Differential Engine (`Preview · feat/team-technical @ 1c6bb6a`)

> [!IMPORTANT]
> **Preview Notice (`feat/team-technical @ 1c6bb6a`):** The `--domain mcp` (`mcp_protocol`) differential engine (`[SHIP-T2M-C5]`) is live on `origin/feat/team-technical` (`1c6bb6a`) and is **not yet merged** into `master`. Try it directly on `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/tech-mcp-differential/run.ts
vibecode-anything compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty
```

![MCP Protocol Differential Engine preview diagram](../../assets/mcp-protocol-preview.svg)

---

## Changelog Spotlight (`[SHIP-T2M-C5]`)

> **Differential verification for stdio MCP servers — zero runtime dependencies, zero wrapper glue.**

Unit tests on individual tool handlers miss the real failure modes in Model Context Protocol servers: stray `console.log` prints corrupting JSON-RPC stdout, split `Content-Type` / `Content-Length` header chunks breaking framing, silent `inputSchema` drift, prototype pollution in RPC arguments, or crashes on malformed `-32700` / `-32601` / `-32602` frames.

`vibecode-anything compare --domain mcp` (`Preview · feat/team-technical @ 1c6bb6a`, `0` runtime deps) verifies the complete stdio protocol contract in one command — and can even self-dogfood `node dist/cli.js mcp`:

```bash
vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty
```

1. **Framing, Transport & Stdout Guards:** `connectMcpClient` handles NDJSON and UTF-8 `Content-Length` (including split header chunks), rejects HTTP/WS URLs pre-spawn (`CONFIG_INVALID`, exit `2`), and fails on stdout noise (`requireCleanStdout`).
2. **Handshake, Schema & Safe Live Probes:** Verifies `initialize`, `ping`, `tools/list`, `resources/list`, and `prompts/list`, executes non-destructive `readOnlyHint` tools plus explicit `--probe` RPCs, and normalizes leaves via `normalizeJsonLeaves`.
3. **Vault Holdouts & Anti-Tamper Guards:** Seals `4` negative holdouts in `~/.vibecode-vault/` (`-32601`, `-32602`, `-32700`, `__vibecode_unknown_tool__` + `mustSurviveAfter`), checks `expected.tools[]` integrity in `diffContracts()`, scrubs `--var` secrets while keeping ANSI reference output (`isSecretFreeText`), and strips `__proto__` / `constructor` via `sanitizeMcpJsonValue`.

### Verified Proof (`feat/team-technical @ 1c6bb6a`)

- **`1244/1245` `npm test` (`0` failed, `1` skipped)**, including `16/16` adversarial red-team MCP tests (`test/adversarial-cycle5-mcp.test.ts`), `5/5` integration/self-dogfooding tests (`test/mcp-domain.test.ts`), and `6/6` Gate 2 review/challenger shards green.
- **`128/128` (`100.0%`)** benchmark mutants caught vs **`0/128` (`0.0%`)** Naive Baseline, with **`2.71x`** `--cache` replay speedup.
- **Offline walkthroughs:** `examples/tech-mcp-differential/run.ts` (`24.01s`) and all `6` `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue.
- **Surface & footprint:** `9` core domains (`+mcp`), `33` CLI subcommands (`+0` new flags), `11` MCP tools, `77`-line `SKILL.md`, and `0` runtime dependencies (`Node.js >= 20`).

---

## Ready-to-Post Social Snippet

Testing a Model Context Protocol server rewrite or refactor? `vibecode-anything compare --domain mcp` (`Preview · feat/team-technical @ 1c6bb6a`, not yet merged to `master`) differentially verifies any stdio MCP server with `0` runtime dependencies:

- NDJSON & UTF-8 `Content-Length` split-header framing + `requireCleanStdout` stdout hygiene
- `initialize`, `tools/list`, `resources/list`, `prompts/list`, `readOnlyHint` + `--probe` live RPCs
- `4` isolated `~/.vibecode-vault/` negative holdouts (`-32601`, `-32602`, `-32700`, `__vibecode_unknown_tool__` + `mustSurviveAfter`) & `sanitizeMcpJsonValue` proto guards
- Live self-dogfooding against `dist/cli.js mcp`, `16/16` red-team MCP tests, `1244/1245` `npm test`, and `128/128` vs `0/128` (`2.71x` `--cache`)

Full walkthrough: see [MCP Protocol Differential Preview Guide](../guides/mcp-differential-preview.md) and [Marketing & Distribution Index](../README.md).
