# Launch & Playbook Kit: Contract-to-Stack Codegen, Runtime Validators, Load & `llms.txt` (`v0.5.0`)

Turn one machine-readable contract (`OpenAPI`, `AsyncAPI`, `.proto`, `GraphQL`, `HAR 1.2`, or `CLI`) into typed clients, HAR replay archives, GraphQL schemas, stdio MCP tools, Zod/TS runtime guards, runnable servers, k6/`node-bench` load suites, zero-CDN `llms.txt` docs, and CI pipelines on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/13-client-codegen-har-replay/run.ts
node examples/15-graphql-mcp-export/run.ts
node examples/16-schema-load-export/run.ts
node examples/17-docs-asyncapi-export/run.ts
node examples/18-proto-ci-export/run.ts
node benchmarks/run.ts
```

![Contract-to-Stack Codegen, Schemas, Servers, Load & Docs](../../assets/codegen-stack-pipeline.svg)

---

## 1. Six-Step Contract-to-Stack Workflow (`origin/master` `v0.5.0`)

1. **Ingest multi-format specs into a holdout-isolated contract (`ingest` + `merge`):**
   ```bash
   vibecode-anything ingest --source ./openapi.yaml --name order-pulse --force
   vibecode-anything merge --with ./cli.contract.json --name order-pulse
   ```
   Supports OpenAPI `3.x`, AsyncAPI `2.x/3.x`, `.proto` (`google.api.http` + ConnectRPC), GraphQL SDL/introspection, and W3C HAR `1.2`, isolating negative/boundary holdouts in `~/.vibecode-vault/` and stripping secrets.
2. **Emit typed client SDKs and W3C HAR `1.2` replay archives (`export-client` + `export-har`):**
   ```bash
   vibecode-anything export-client --format ts-fetch --out ./clients/order-pulse.ts --name "Order Pulse API" --base-url http://127.0.0.1:4010 --pretty
   vibecode-anything export-har --out ./order-pulse.har --name "Order Pulse Archive" --base-url http://127.0.0.1:4010 --pretty
   ```
   Emits `ts-fetch`, `python`, or `go` clients with typed `ApiClientError` handling (`examples/13`: `200`/`201` live calls, `404` error class) and lossless HAR `1.2` archives (`5/5` roundtrip at `100%` hard parity; `export-har` takes no `--format`).
3. **Generate GraphQL schemas and standalone stdio MCP servers (`export-graphql` + `export-mcp`):**
   ```bash
   vibecode-anything export-graphql --format sdl --out ./release-hub.graphql --name "Release Hub GraphQL" --pretty
   vibecode-anything export-mcp --format node-mjs --out ./release-hub-mcp.mjs --name "Release Hub MCP" --base-url http://127.0.0.1:4020 --pretty
   ```
   `examples/15` compiles `13` visible invariants (`4` HTTP + `9` CLI) into `3` queries / `1` mutation / `8` GraphQL types and a `13`-tool JSON-RPC 2.0 `stdio` MCP server with zero `shell: true` calls and zero secret leaks.
4. **Emit strict runtime validators and runnable server scaffolds (`export-schema` + `export-server`):**
   ```bash
   vibecode-anything export-schema --format typescript --out ./schemas/order-pulse.guards.ts --name "Order Pulse Schemas" --strict --pretty
   vibecode-anything export-server --format node-http --out ./server/order-pulse.mjs --name "Order Pulse Server" --port 4010 --strict --pretty
   ```
   `examples/16` proves `validateJsonSchema()` and `is<Name>()` TypeScript guards pass `4` valid payloads while rejecting drifted fields, extra keys, and own `__proto__` pollution; `export-server` generates `node-http`, `express-ts`, or `python-http` stubs (`--port`, `--strict`).
5. **Run behavioral load and drift checks (`export-load`):**
   ```bash
   vibecode-anything export-load --format node-bench --out ./load/order-pulse.bench.mjs --name "Order Pulse Load" --base-url http://127.0.0.1:4010 --strict --pretty
   ```
   Emits `k6`, `artillery` (`parseYaml()` verified), or pure-Node `node-bench` suites (`examples/16`: `20/20` exit `0` against `startContractMockServer()`, `8/8` exit `1` against a drifted mock server).
6. **Publish zero-CDN docs, `llms.txt`, and multi-slice CI pipelines (`export-docs` + `export-ci`):**
   ```bash
   vibecode-anything export-docs --format llms-txt --out ./docs-out/llms.txt --name "Billing Hooks Portal" --base-url https://hooks.prod.billing.example/v1 --strict --pretty
   vibecode-anything export-ci --format github-actions --out .github/workflows/vibecode-parity.yml --name "Orders Parity CI" --target https://orders.prod.example.com --strict --cache --pretty
   ```
   `examples/17` emits zero-CDN, XSS-escaped HTML and `llms.txt` (`documentedCount=12`, `0` secrets/holdouts leaked); `examples/18` emits `parseYaml()`-verified GitHub Actions, GitLab CI, and TAB-indented Makefiles with slice matrices.

---

## 2. Copy-Ready Engineering Announcement & GitHub Actions Gate

> **Compile one contract into clients, runtime guards, servers, load tests, `llms.txt`, and CI (`vibecode-anything v0.5.0`)**
>
> Most teams glue together OpenAPI Generator, Zod scripts, k6 files, and hand-edited CI YAML—and every piece drifts independently. `vibecode-anything v0.5.0` (`Node.js >= 20`, `0 runtime dependencies`, `31` CLI subcommands, `10` stdio MCP tools, `12` zero-dep exporters) compiles `OpenAPI`, `AsyncAPI`, `.proto`, `GraphQL`, `HAR 1.2`, and `CLI` contracts into one stack:
>
> - **`export-client` (`ts-fetch`, `python`, `go`) & `export-har`** for typed clients and lossless W3C HAR `1.2` roundtrips (`examples/13`).
> - **`export-graphql` (`sdl`, `introspection`) & `export-mcp` (`node-mjs`, `ts`)** for GraphQL roundtrips and `0`-dependency stdio JSON-RPC 2.0 MCP servers without `shell: true` (`examples/15`).
> - **`export-schema` (`zod`, `json-schema`, `typescript` `--strict`), `export-server`, & `export-load` (`k6`, `artillery`, `node-bench`)** with own-`__proto__` rejection and `20/20` vs `8/8` load drift detection (`examples/16`).
> - **`export-docs` (`markdown`, `html`, `llms-txt`) & `export-ci` (`github-actions`, `gitlab-ci`, `makefile`)** with zero external CDNs, XSS escaping, and `~/.vibecode-vault/` holdouts kept out of every export (`examples/17`, `examples/18`).
>
> Verified on `origin/master` via `node benchmarks/run.ts`: **`128 / 128` (`100.0%`)** behavioral mutants caught vs **`0 / 128` (`0.0%`)** naive baseline.

```yaml
# .github/workflows/contract-to-stack-parity.yml
name: Contract-to-Stack Parity Gate
on: [pull_request]
jobs:
  parity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npx vibecode-anything lint --strength --strict --pretty
      - uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "node ./server/order-pulse.mjs"
          strict: "true"
          cache: "true"
          sarif: "./reports/parity.sarif"
          junit: "./reports/parity.xml"
      - run: npx vibecode-anything export-docs --format llms-txt --out ./dist-docs/llms.txt --strict --pretty
```

See also: [Contract-to-Stack Codegen & Load Guide](../guides/contract-to-stack-codegen-and-load.md) · [vs. OpenAPI Generator, Orval & Quicktype](../comparisons/vs-openapi-generator-and-codegen.md) · [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md) · [Marketing & Distribution Index](../README.md).
