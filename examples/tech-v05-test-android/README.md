# Example — v0.5.0 Test Runner, `--no-default-probes`, `.vibecode/config.json` & Android Parity

Demonstrates the `v0.5.0` workflows offline with zero external npm dependencies:

1. Checks `--version` parity and runs `--domain test` + `--no-default-probes` plus `.vibecode/config.json` argv arrays (`source`, `target`, `probes`) so arguments with spaces and quotes avoid Windows PowerShell quoting hazards.
2. Runs `--domain android --device emulator-5554` against a cross-platform mock `adb` shim (`pm path`, `am start`, `pidof`, `logcat`, `uiautomator dump`, and Windows-safe `screencap` + `adb pull` PNG visual parity).
3. Exercises stdio JSON-RPC 2.0 `vibecode_ingest` and `vibecode_verify` for both `test` and `android` (`device: "emulator-5554"`).

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR` and cross-platform mock `adb` shim, removing all temporary files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-v05-test-android/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex-v05-test-android`):

```bash
# 1. Verify installed version and ingest a zero-flag test runner
vibecode-anything --version
vibecode-anything ingest --domain test --source "node ./run-tests.mjs" --no-default-probes
vibecode-anything verify --target "node ./run-tests.mjs" --strict

# 2. Ingest and verify an Android app using an online device or emulator
vibecode-anything ingest --domain android --source "com.example.shop/.MainActivity" --device emulator-5554
vibecode-anything verify --target "com.example.shop/.MainActivity" --device emulator-5554 --strict

# 3. Start the stdio MCP server for agent-driven verification
vibecode-anything mcp
```
