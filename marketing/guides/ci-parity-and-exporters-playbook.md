# Playbook: CI Parity Gates, Regression Diffs & Zero-Dep Exporters

`vibecode-anything` turns any ingested `.vibecode/contract.json` into repeatable CI parity gates, baseline regression checks, and standalone zero-dependency artifacts (`12` exporters, secrets and vault holdouts automatically stripped).

---

## 1. PR Parity Gate via `action.yml`

Use [`action.yml`](../../action.yml) in GitHub Actions to run `verify`, generate `.vibecode/report.html`, emit a flat-square parity SVG badge, write SARIF 2.1.0 / JUnit XML, compare against a baseline report, and post a summary to `$GITHUB_STEP_SUMMARY`:

```yaml
- uses: nguyenthanhthe/vibecode-anything@v0.4.0
  with:
    target: "node ./dist/server.js"
    strict: "true"
    cache: "true"
    badge: ".vibecode/parity.svg"
    markdown: ".vibecode/pr-summary.md"
    sarif: ".vibecode/parity.sarif"
    junit: ".vibecode/parity-junit.xml"
    baseline: ".vibecode/baseline-report.json"
```

> **Verified scope (`origin/master` `v0.5.0`):** `action.yml` (`nguyenthanhthe/vibecode-anything@v0.4.0`), `diff --baseline`, `report`, `lint --strength`, `flake`, and all `12` zero-dependency exporters run on `origin/master` (`v0.5.0`, `0` runtime dependencies).

![CI gate, vault boundary, and 12 exporters](../../assets/ci-vault-export-gate.svg)

---

## 2. Generate CI Pipelines with `export-ci`

Do not hand-write CI boilerplate for GitHub Actions, GitLab CI, or Makefiles—generate them directly from your visible contract:

```bash
vibecode-anything export-ci --format github-actions --target "node ./dist/server.js" --strict --cache --out .github/workflows/parity.yml
vibecode-anything export-ci --format gitlab-ci --target "node ./dist/server.js" --strict --out .gitlab-ci.yml
vibecode-anything export-ci --format makefile --target "node ./dist/server.js" --out Makefile
```

---

## 3. Baseline Regression Diffing (`diff --baseline`)

Pin a passing report from `main` as your baseline, then compare PR runs against it:

```bash
# Produce current verification + report
vibecode-anything verify --target "node ./dist/server.js" --strict

# Compare against baseline report (exits 1 on regression, 0 when clean or improved)
vibecode-anything diff --baseline .vibecode/baseline-report.json --strict --pretty
```

Generate multi-format CI artifacts from `.vibecode/last-report.json` without re-running the target:

```bash
vibecode-anything report --out .vibecode/report.html --badge .vibecode/parity.svg --markdown .vibecode/pr-summary.md --sarif .vibecode/parity.sarif --junit .vibecode/parity-junit.xml
```

---

## 4. All 12 Zero-Dependency Exporters

Every exporter operates strictly on visible invariants with secrets and external `~/.vibecode-vault/` holdouts stripped:

| Subcommand | Output Formats | Common Flags |
| :--- | :--- | :--- |
| `export-tests` | `node-test`, `vitest`, `pytest`, `shell`, `playwright` | `--format`, `--out`, `--target` |
| `export-openapi` | `yaml`, `json` (OpenAPI 3.0.3) | `--format`, `--out`, `--name`, `--base-url` |
| `export-http` | `http-file`, `curl`, `postman` (v2.1) | `--format`, `--out`, `--name`, `--base-url` |
| `export-client` | `ts-fetch`, `python`, `go` | `--format`, `--out`, `--name`, `--base-url`, `--pretty` |
| `export-har` | W3C HAR 1.2 archive | `--out`, `--name`, `--base-url`, `--pretty` |
| `export-graphql` | `sdl`, `introspection` | `--format`, `--out`, `--name`, `--pretty` |
| `export-mcp` | `node-mjs`, `ts` (standalone stdio JSON-RPC 2.0 server) | `--format`, `--out`, `--name`, `--base-url`, `--pretty` |
| `export-schema` | `zod`, `json-schema`, `typescript` | `--format`, `--out`, `--name`, `--strict`, `--pretty` |
| `export-load` | `k6`, `artillery`, `node-bench` | `--format`, `--out`, `--name`, `--base-url`, `--strict`, `--pretty` |
| `export-docs` | `markdown`, `html`, `llms-txt` | `--format`, `--out`, `--name`, `--base-url`, `--strict`, `--pretty` |
| `export-ci` | `github-actions`, `gitlab-ci`, `makefile` | `--format`, `--out`, `--name`, `--target`, `--strict`, `--cache`, `--pretty` |
| `export-server` | `node-http`, `express-ts`, `python-http` | `--format`, `--out`, `--name`, `--port`, `--strict`, `--pretty` |

---

## 5. Pre-CI Contract Hygiene (`lint --strength` & `diagnose`)

Before merging a contract into CI, audit it for weak assertions, secret leaks, and nondeterminism:

```bash
vibecode-anything lint --strength --strict --pretty
vibecode-anything flake --target "node ./dist/server.js" --runs 3 --pretty
vibecode-anything diagnose --brief --pretty
```

See [Example 18 (`export-ci`)](../../examples/18-proto-ci-export/README.md), [Example 09 (`diff --baseline`)](../../examples/09-http-file-regression/README.md), and the [MCP Agent Loop Playbook](mcp-agent-loop-playbook.md).
