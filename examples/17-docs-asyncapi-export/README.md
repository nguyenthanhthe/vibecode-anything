# Example 17 — AsyncAPI 2.6 Webhook Ingest, Live Verification & Interactive Docs Export

Demonstrates an end-to-end offline multi-domain contract workflow turning an AsyncAPI 2.6 webhook specification plus a companion CLI into live webhook verification and interactive, zero-CDN documentation exports:

1. Ingests an AsyncAPI 2.6.0 YAML webhook specification (`asyncapi.yaml`, with `publish`/`subscribe` channels, `{tenant}` parameter substitution, `$ref`/`allOf` schemas, HTTP bindings, and realistic sensitive headers like `Authorization`, `X-Hub-Signature-256`, `X-Webhook-Secret`, and `X-API-Key` that are automatically redacted) alongside a deterministic local CLI (`cli-tool.mjs`), then composes them via `merge --with` into a unified `api` + `cli` `.vibecode/contract.json`.
2. Spins up an ephemeral local `127.0.0.1:0` webhook HTTP receiver and runs `verify` against the `api-endpoints` slice to prove an honest receiver passes 100% (exit `0`, with zero redacted secret headers replayed) while a subtly drifted receiver fails (exit `1`, catching HTTP status and response schema drift), always shutting down the server cleanly in `finally`.
3. Compiles visible HTTP and CLI invariants via `export-docs` into **Markdown** (`markdown`), a zero-CDN interactive **HTML Portal** (`html`, asserting zero external asset URLs and full XSS escaping), and strict **AI-ready `llms.txt`** (`llms-txt --strict`) plus `--pretty` terminal summaries, proving zero secrets and zero vault holdouts leak into exported docs.

## Files

- [asyncapi.yaml](asyncapi.yaml) — Billing Hooks AsyncAPI 2.6.0 YAML webhook spec (`POST /webhooks/invoices/{tenant}`, `POST /webhooks/subscriptions/updated`, `GET /webhooks/deliveries/health`) with `$ref`, `allOf`, `enum`, `uuid`, `email`, HTTP bindings, response schemas, and redacted auth/HMAC headers.
- [cli-tool.mjs](cli-tool.mjs) — Deterministic zero-dependency Node CLI (`topics`, `inspect`, `--group`, `--event`, `--retries`, `--json`, `--version`, `--help`) emitting structured JSON stdout payloads.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing the ephemeral HTTP server and removing all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/17-docs-asyncapi-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex17-asyncapi-docs`):

```bash
# 1. Ingest the AsyncAPI 2.6 webhook spec and local CLI tool, then merge into one multi-domain contract
vibecode-anything ingest --domain asyncapi --source /path/to/examples/17-docs-asyncapi-export/asyncapi.yaml --name "billing-hooks" --force
mkdir -p /tmp/ex17-cli && cd /tmp/ex17-cli
vibecode-anything ingest --domain cli --source "node /path/to/examples/17-docs-asyncapi-export/cli-tool.mjs" --probe "topics --group billing --json" --probe "inspect --event EVT-1042 --retries 2 --json" --name "hooks-cli" --force
cd /tmp/ex17-asyncapi-docs
vibecode-anything merge --with /tmp/ex17-cli/.vibecode/contract.json --name "billing-hooks" --pretty

# 2. Verify a live local webhook receiver against the merged contract's HTTP webhook slice
vibecode-anything verify --target "http://127.0.0.1:8080" --slice api-endpoints --pretty

# 3. Export Markdown, zero-CDN interactive HTML portal, and strict llms.txt documentation
vibecode-anything export-docs --format markdown --out /tmp/billing-hooks.md --name "Billing Hooks Portal" --base-url "https://hooks.prod.billing.example/v1" --pretty
vibecode-anything export-docs --format html --out /tmp/billing-hooks.html --name "Billing Hooks Portal" --base-url "https://hooks.prod.billing.example/v1" --pretty
vibecode-anything export-docs --format llms-txt --out /tmp/llms.txt --name "Billing Hooks Portal" --base-url "https://hooks.prod.billing.example/v1" --strict --pretty
```
