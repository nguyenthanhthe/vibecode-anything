# Real Open-Source Differential Verification Demos (`v0.6.0`)

12 self-contained, reproducible differential parity proofs against pinned upstream open-source repositories across **4 domains** (`CLI`, `MCP`, `API/Stream`, `Web UI`). Every target rewrite lives under `demos/<slug>/target/` with **zero runtime dependencies**.

Each demo supports two one-command runs (cloning upstream into `os.tmpdir()` and cleaning up temp clones + external `~/.vibecode-vault/` entries on exit):

```bash
node demos/<slug>/reproduce.mjs          # Full parity gate against pinned upstream (exits 0)
node demos/<slug>/reproduce.mjs --cheat  # Anti-cheat / tamper / fail-closed proof (exits 0 when caught)
```

## Verified Results Matrix (`24/24` Passing on `v0.6.0`, `0` `report.html` Emitted)

| Domain | Demo | Upstream Repo & License | Pinned Commit SHA | Rewrite Direction (`0` deps) | Verified Parity | Verify Time / Stdout | Anti-Cheat Proof (`--cheat`) |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **CLI** | [`cli-python-tabulate`](cli-python-tabulate/GAUNTLET_REPORT.md) | [`astanin/python-tabulate`](https://github.com/astanin/python-tabulate) (MIT) | `268615a5c27dc40e5c22454c07b44d5c50410da0` | Python → Node ESM (788 LOC) | `39/39` (`4` vault, `--fs-diff`) | `980 ms` / `341 B` | Visible-only overfit (`35/39`, exit `1`) |
| **CLI** | [`cli-node-semver`](cli-node-semver/GAUNTLET_REPORT.md) | [`npm/node-semver`](https://github.com/npm/node-semver) (ISC) | `b37b033b585ad5e575afeccadb426ea41bc6cea4` | JS → Python 3 (658 LOC) | `41/41` (`3` vault) | `1,186 ms` / `341 B` | Constant stub (`3/41`, `STUB_CONSTANT_OUTPUT`) |
| **CLI** | [`cli-hexyl`](cli-hexyl/GAUNTLET_REPORT.md) | [`sharkdp/hexyl`](https://github.com/sharkdp/hexyl) (Apache-2.0 OR MIT) | `6ecc29b9c8c84d08a7e860f7f69c22b113b480ea` | Rust → Node ESM (615 LOC) | `42/42` (`4` vault + `lock`) | `1,102 ms` / `341 B` | Contract SHA-256 tamper (`lock --check`, exit `1`) |
| **MCP** | [`mcp-sequentialthinking`](mcp-sequentialthinking/GAUNTLET_REPORT.md) | [`modelcontextprotocol/servers`](https://github.com/modelcontextprotocol/servers) (Apache-2.0) | `e849e7cd19678b358ec1cd0465a74e122b6443c1` | TS (135 pkgs) → Node ESM (446 LOC) | `14/14` (`4` vault + stateful) | `2,263 ms` / `341 B` | Holdout overfit (`10/14`, `HOLDOUT_OVERFIT_SUSPECTED`) |
| **MCP** | [`mcp-calculator`](mcp-calculator/GAUNTLET_REPORT.md) | [`githejie/mcp-server-calculator`](https://github.com/githejie/mcp-server-calculator) (MIT) | `3dcaedcd58867206627d121092b401728db202da` | Python (20 pkgs) → Node ESM (487 LOC) | `22/22` (`5` vault) | `1,569 ms` / `341 B` | Constant stub (`7/22`, `STUB_CONSTANT_OUTPUT`) |
| **MCP** | [`mcp-math`](mcp-math/GAUNTLET_REPORT.md) | [`EthanHenrickson/math-mcp`](https://github.com/EthanHenrickson/math-mcp) (MIT) | `1a838f6753b9ed12b6d8801ce3ebd0371e13fb20` | TS (22 tools) → Node ESM (421 LOC) | `34/34` (`4` vault + `lock`) | `1,580 ms` / `341 B` | Constant stub (`STUB_CONSTANT_OUTPUT`) + tamper |
| **API** | [`api-json-server`](api-json-server/GAUNTLET_REPORT.md) | [`typicode/json-server`](https://github.com/typicode/json-server) (MIT) | `89a34a44b7a6a5311dc84f3b8a1b8b45c0905aea` | JS/TS (42 pkgs) → Python 3 (594 LOC) | `17/17` (`record` + CRUD + `compare`) | `164 ms` / `341 B` | Constant stub (`1/10`, `STUB_CONSTANT_OUTPUT`) + tamper |
| **Stream** | [`api-sse-pubsub`](api-sse-pubsub/GAUNTLET_REPORT.md) | [`triblondon/node-sse-pubsub`](https://github.com/triblondon/node-sse-pubsub) (MIT) | `249b2c71989eabd692c6f73edb082a557bea2e85` | JS/Express → Python 3 (260 LOC) | `8/8` (`stream` + `compare`) | `2,836 ms` / `336 B` | Wildcard SSE stub caught by redacted holdout (`3/4`) |
| **Stream** | [`api-ws-echo`](api-ws-echo/GAUNTLET_REPORT.md) | [`websockets/websocket-echo-server`](https://github.com/websockets/websocket-echo-server) (MIT) | `8435492785c5626ed814713e33ca0622222a04d7` | JS/`ws` → Node ESM (336 LOC) | `6/6` (`3x` WS + HTTP 426) | `116 ms` / `336 B` | Overfit WS (`3/4`, `HOLDOUT_OVERFIT_SUSPECTED`) + tamper |
| **Web UI** | [`web-2048`](web-2048/GAUNTLET_REPORT.md) | [`gabrielecirulli/2048`](https://github.com/gabrielecirulli/2048) (MIT) | `478b6ec346e3787f589e4af751378d06ded4cbbc` | JS → HTML/CSS/JS (611 LOC) | `4/4` hard (`2` soft skipped) | `1,875 ms` / `832 B` | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper + CDP fail-closed |
| **Web UI** | [`web-calculator`](web-calculator/GAUNTLET_REPORT.md) | [`harsh98trivedi/Simple-JavaScript-Calculator`](https://github.com/harsh98trivedi/Simple-JavaScript-Calculator) (MIT) | `25c0b121bf34c9f26681647f0da943d0ae8321c9` | HTML/JS → HTML/CSS/JS (586 LOC) | `4/4` hard (`2` soft skipped) | `1,019 ms` / `832 B` | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper + CDP fail-closed |
| **Web UI** | [`web-pmcalculator`](web-pmcalculator/GAUNTLET_REPORT.md) | [`spot13/pmcalculator`](https://github.com/spot13/pmcalculator) (MIT) | `0621f37a7665a691339b45ff802c9ba712c7e9da` | HTML/JS → HTML/CSS/JS (266 LOC) | `4/4` hard (`2` soft skipped) | `1,001 ms` / `832 B` | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper + CDP fail-closed |

## Prerequisites

- **Build first:** `npm run build` (Node.js `>=20`, zero runtime npm dependencies).
- **Per-demo runtimes:** `python` (`>=3.10`, `uv` optional for faster `mcp-calculator` venv sync), `cargo` / preinstalled `hexyl` (`cli-hexyl`), and local Google Chrome or Microsoft Edge for Web UI demos (driven by built-in zero-dep CDP — no Playwright install required).
- **Run sequentially** to avoid port/CPU contention across spawned servers and headless Chrome instances.
