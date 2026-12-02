# Examples

Self-contained, offline, zero-dependency walkthroughs of `vibecode-anything` v0.2.0. Both runners execute inside isolated temporary directories via `os.tmpdir()` and clean up automatically on exit, so `.vibecode/` artifacts are never left in `examples/`.

| Example | Domains | What it demonstrates | One-line run |
| :--- | :--- | :--- | :--- |
| [01-cli-rebuild](01-cli-rebuild/README.md) | `cli` | `ingest` with `--probes`, catching a subtle calculation bug that still exits `0`, inspecting `diff`, and passing `verify` | `node examples/01-cli-rebuild/run.mjs` |
| [02-web-image-rebuild](02-web-image-rebuild/README.md) | `web`, `image` | HTTP landmark `fetch` fallback (no Playwright) + pure-Node PNG comparison contrasting default soft-warn (`exit 0`) vs `--strict` (`exit 1`) and diff PNG output (no `sharp`) | `node examples/02-web-image-rebuild/run.mjs` |
