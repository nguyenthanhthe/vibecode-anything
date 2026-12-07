# Quickstart: Brownfield Test Runners, `.vibecode/config.json` & Android ADB (`v0.5.0`)

`vibecode-anything` `v0.5.0` adds three workflows specifically requested by engineers running verification on existing ("brownfield") test suites, Windows PowerShell workspaces, and Android devices.

---

## 1. Wrapping an Existing Test Runner (`--domain test` & `--no-default-probes`)

Previously, probing a CLI with `--domain cli` sent default probes like `--help`, `-h`, `--version`, and an unknown flag. Strict test runners reject unrecognized flags with exit code `2` and pollute contracts.

`v0.5.0` gives you two clean options:

### Option A: `--domain test` (single-command test runner parity)

`--domain test` runs the target command **once** with zero extra flags, enforces `exitCode === 0`, and extracts deterministic pass/fail stdout markers via `extractTestSummary()` while stripping volatile timings (`ms`, `s`, `duration_ms`, timestamps):

```bash
# Ingest the passing baseline once
vibecode-anything ingest --domain test --source "node --test" --force

# Verify after an agent edit
vibecode-anything verify --target "node --test" --pretty
```

Or create a refactor safety lock in one command:

```bash
vibecode-anything lock --domain test --source "node --test" --force --pretty
vibecode-anything lock --check --pretty
```

### Option B: `--domain cli --no-default-probes` (explicit probes only)

When you still want `--domain cli` with explicit `--probe` / `--probes` cases—and zero auto-guessed `--help` / `-h` / `--version` probes—pass `--no-default-probes`:

```bash
vibecode-anything ingest --domain cli --source "node ./scripts/check.mjs" --probe "" --no-default-probes --force
```

---

## 2. Reliable Windows & Cross-Platform Config (`.vibecode/config.json`)

Nested quotes in Windows PowerShell frequently mangle `--source` or `--target` strings. `v0.5.0` introduces `.vibecode/config.json` (or `--config <path>`) with `CommandSpec` argv arrays (`string[]`), passing each token verbatim without shell splitting.

Create `.vibecode/config.json`:

```json
{
  "domain": "test",
  "name": "payments-core",
  "source": ["node", "--test", "test/payments.test.ts"],
  "target": ["node", "--test", "test/payments.test.ts"],
  "noDefaultProbes": true,
  "strict": true,
  "timeoutMs": 30000
}
```

Then run short, quote-free commands across `lock`, `ingest`, and `verify`:

```bash
vibecode-anything lock --config .vibecode/config.json --force
vibecode-anything verify --config .vibecode/config.json --pretty
```

Supported `.vibecode/config.json` fields (`src/core/config.ts`):
- `domain`, `name`, `source` (`string | string[]`), `target` (`string | string[]`), `targets` (`Record<string, string>`), `probes` (`Array<string | string[] | CliProbeSpec>`), `noDefaultProbes` (`boolean`), `device` (`string`), `env`, `headers`, `baseUrl`, `strict` (`boolean`), `fsDiff` (`boolean`), `timeoutMs` (`number`).

---

## 3. Native Android App Verification (`--domain android --device <serial>`)

Verify real Android apps and APKs over ADB without third-party UI frameworks:

```bash
# Check connected devices / adb availability
adb devices

# Ingest golden state from an installed package (or app.apk::package/activity)
vibecode-anything ingest --domain android --source "com.example.app/.MainActivity" --device emulator-5554 --force

# Or install an APK and snapshot baseline UI + screencap
vibecode-anything lock --domain android --source "./build/app-debug.apk::com.example.app/.MainActivity" --device emulator-5554 --force
```

### What `android_app` and `android_visual` verify (`src/ingestors/android.ts`, `src/oracles/android.ts`)

1. **Hard behavioral parity (`android_app`):**
   - Optional `adb -s <serial> install -r <apk>`
   - Package installed (`pm path <package>`)
   - Activity launch (`am start -W` or `monkey`)
   - Process alive (`pidof <package>`)
   - Fatal crash check (`logcat -d -s AndroidRuntime:E`)
   - `uiautomator` XML hierarchy text & `resource-id` assertions (`parseUiAutomatorXml`)
2. **Soft / `--strict` visual parity (`android_visual`):**
   - Windows-safe `screencap` + `adb pull` PNG comparison (`SSIM`, pixel diff, layout `XY-Cut`)

Verify candidate builds with:

```bash
vibecode-anything verify --target "com.example.app/.MainActivity" --device emulator-5554 --strict --pretty
```

If `adb` is absent or no device is online, `vibecode-anything` exits cleanly with `ADAPTER_MISSING` / `TARGET_MISSING` diagnostics instead of hanging.

---

## 4. Keep Agent Skills & MCP Configs in Sync (`setup --update` & `doctor`)

After upgrading `vibecode-anything`, check for stale `SKILL.md` version drift and refresh all registered clients idempotently:

```bash
vibecode-anything --version
vibecode-anything doctor --pretty
vibecode-anything setup --update
```

References:
- [v0.5.0 Feature Test Suite](../../test/v05-features.test.ts)
- [Capabilities Card](../../assets/v05-capabilities-card.svg)
