# Examples

Self-contained, offline, zero-dependency walkthroughs of `vibecode-anything`. All runners execute inside isolated temporary directories via `os.tmpdir()` and clean up automatically on exit, so `.vibecode/` artifacts are never left in `examples/`.

| Example | Domains | What it demonstrates | One-line run |
| :--- | :--- | :--- | :--- |
| [01-cli-rebuild](01-cli-rebuild/README.md) | `cli` | `ingest` with `--probes`, catching a subtle calculation bug that still exits `0`, inspecting `diff`, and passing `verify` | `node examples/01-cli-rebuild/run.ts` |
| [02-web-image-rebuild](02-web-image-rebuild/README.md) | `web`, `image` | HTTP landmark `fetch` fallback (no Playwright) + pure-Node PNG comparison contrasting default soft-warn (`exit 0`) vs `--strict` (`exit 1`) and diff PNG output (no `sharp`) | `node examples/02-web-image-rebuild/run.ts` |
| [03-gron-cli-rebuild](03-gron-cli-rebuild/README.md) | `cli` | Real-world `gron` CLI rebuild with external-vault holdout fuzzing & redaction, deterministic `.vibecode/SPEC.md` generation, and `--strict` differential parity | `node examples/03-gron-cli-rebuild/run.ts` |
| [04-autonomous-run-loop](04-autonomous-run-loop/README.md) | `cli` | End-to-end v0.4.0 autonomous `run --agent mock:...` closed-loop convergence across visible + vault holdout invariants and self-contained `.vibecode/report.html` SVG proof | `node examples/04-autonomous-run-loop/run.ts` |
| [05-openapi-yaml-rebuild](05-openapi-yaml-rebuild/README.md) | `api` | Zero-flag OpenAPI 3.0.3 YAML auto-ingest (`petstore.yaml` with `$ref` + `allOf`), `verify --pretty` catching subtle HTTP 200 schema/query/status bugs, and `report --badge --markdown` CI deliverables | `node examples/05-openapi-yaml-rebuild/run.ts` |
| [06-visual-html-demo](06-visual-html-demo/generate.ts) | `image`, `cli`, `web`, `api` | Rebuilds `docs/demo/index.html` using `compareImages()` & `buildHtmlReport()` with Before/After split slider, pixel-diff heatmap, Goldfish convergence SVG, and Holdout Vault Shield | `node examples/06-visual-html-demo/generate.ts` |
| [07-curl-postman-rebuild](07-curl-postman-rebuild/README.md) | `api` | Zero-flag Copy-as-cURL & Postman v2.1 auto-ingest with secret stripping & safe mutating-method skipping, `--pretty` terminal DX (`verify`, `status`, `diff`), and CI exports (HTML, SVG badge, Markdown, SARIF 2.1.0, JUnit XML) | `node examples/07-curl-postman-rebuild/run.ts` |
| [08-graphql-api-rebuild](08-graphql-api-rebuild/README.md) | `api` | Zero-flag GraphQL SDL auto-ingest with secret header stripping & read-only mutation skipping, HTTP 200 partial `errors` & non-null schema drift detection, `verify --pretty`, and `doctor --pretty` | `node examples/08-graphql-api-rebuild/run.ts` |
