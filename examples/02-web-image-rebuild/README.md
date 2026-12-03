# Example 02 — Web & Image Rebuild (`StatusPulse`)

Demonstrates multi-modal differential verification with zero optional dependencies (`Playwright` and `sharp` are not required):

1. **Web (`fetch` fallback):** catches wrong `<title>` and missing `<nav>` / `<h1>` / `<table>` landmarks on routes that still return HTTP `200`.
2. **Image (pure-Node PNG):** compares `360x240` cards and contrasts default soft-warn mode (`exit 0`, `pass_with_warnings`) against `--strict` (`exit 1`, `fail`) plus a generated pixel-diff PNG.

- [reference-app.ts](reference-app.ts) / [broken-app.ts](broken-app.ts) / [fixed-app.ts](fixed-app.ts) — standalone `node:http` apps
- [render-card.ts](render-card.ts) — deterministic pure-Node PNG generator using `encodePng` from `dist/core/png.js`
- [run.ts](run.ts) — runs both parts inside `os.tmpdir()` and cleans up on exit

## Run the automated walkthrough

```bash
node examples/02-web-image-rebuild/run.ts
```

## Step-by-step manual walkthrough

Run these inside a temporary directory (so `.vibecode/` is never created in `examples/`):

### Part A — Web (`fetch` fallback)

Start the three servers in separate terminals (or background jobs):

```bash
node examples/02-web-image-rebuild/reference-app.ts 4101
node examples/02-web-image-rebuild/broken-app.ts 4102
node examples/02-web-image-rebuild/fixed-app.ts 4103
```

Then ingest and verify in your temp directory:

```bash
# 1. Ingest routes / and /pricing
vibecode-anything ingest --domain web --source http://127.0.0.1:4101 --route / --route /pricing --name statuspulse-web --force

# 2. Verify broken-app (returns HTTP 200, yet exits 1 on missing landmarks/title)
vibecode-anything verify --target http://127.0.0.1:4102

# 3. Inspect exact landmark failure on /pricing
vibecode-anything diff --invariant inv-web-pricing

# 4. Verify fixed-app (exits 0)
vibecode-anything verify --target http://127.0.0.1:4103
```

### Part B — Image (default soft-warn vs `--strict`)

Generate the PNGs into a temp `./cards` directory, then compare default vs `--strict`:

```bash
node /path/to/examples/02-web-image-rebuild/render-card.ts ./cards

# 1. Ingest reference.png (emits hard inv-img-dimensions + soft inv-img-layout & inv-img-perceptual)
vibecode-anything ingest --domain image --source ./cards/reference.png --name pricing-card --force

# 2. Default verify on broken.png: hard dims pass, soft mismatches warn -> exit 0 (pass_with_warnings)
vibecode-anything verify --target ./cards/broken.png

# 3. Strict verify on broken.png: soft mismatches fail the gate -> exit 1 + .vibecode/cache/diffs/inv-img-perceptual.png
vibecode-anything verify --target ./cards/broken.png --strict

# 4. Inspect SSIM, diffRatio, and diffPng path
vibecode-anything diff --invariant inv-img-perceptual

# 5. Strict verify on fixed.png -> exit 0 (pass)
vibecode-anything verify --target ./cards/fixed.png --strict
```
