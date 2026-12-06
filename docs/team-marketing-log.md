# Team Marketing Log (`feat/team-marketing`)

## [MKT-C1] Cycle 1 — `v0.5.0` Showcase, Interactive Site, Distribution Kit, Tests & Tech Sync (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86`, PR #18 `feat/v0.5.0`)
- **Base Version:** `vibecode-anything` `v0.5.0` (`package.json` `"version": "0.5.0"`, `0` runtime dependencies, `31` named CLI subcommands, `10` stdio MCP tools, `18` benchmark tasks / `80` invariants / `128 / 128` subtle bugs caught vs `0 / 128` naive baseline)

### Cycle 1 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Web & GitHub Pages (`site/`, `docs/index.html`)
- Bumped `site/package.json` to `0.5.0`; updated `site/index.html` metadata (`og:image:alt`, `twitter:image:alt`, descriptions) to `v0.5.0` and added static `application/ld+json` (`SoftwareApplication`) structured data.
- Synced `site/src/data/pipelineData.ts`, `site/src/data/ecosystemData.ts`, `site/src/components/EcosystemHub.tsx`, `site/src/components/Footer.tsx`, and `site/src/components/ThreeOracleHero.tsx` to `v0.5.0` (`10` MCP tools including `vibecode_diagnose` & `vibecode_flake`, `31` CLI subcommands, `112` test files / `1,134+` passing strict TS tests, `--domain test`, `--domain android`, `.vibecode/config.json`, `setup --update`).
- Expanded `site/src/data/playgroundData.ts`, `site/src/App.tsx`, `site/src/components/OraclePlayground.tsx`, `site/src/components/InteractiveTerminal.tsx`, and `site/src/components/CommandPalette.tsx` with interactive `test` and `android` verification scenarios, handlers for all `31` CLI subcommands, and `v0.5.0` quick actions while preserving `data-testid` contracts and `WebGLErrorBoundary` / `prefers-reduced-motion` accessibility.
- Updated `docs/index.html` (`90,856 / 92,160` bytes) with `v0.5.0` CLI additions while preserving quarantined `test/pages-site.test.ts` compatibility invariants (`@v0.4.0` Action pin, `docs/demo/index.html` untouched and matching `examples/06-visual-html-demo/generate.ts`).

#### M2 — Visual Assets, Distribution Kit & Tech Comms (`site/public/`, `assets/`, `marketing/`, `comms/`)
- Updated `site/public/og-image.svg` (1200x630, zero external assets/scripts) to `v0.5.0`, `10 MCP Tools`, `31 CLI Subcommands`, `128 / 128` bugs caught, `2.20x` warm `--cache` replay, `0 Deps`, and `CLI · Test · Android · Web · API · Media · Repo`.
- Deterministically rendered `site/public/og-image.png` (`1200x630`, `302,203` bytes / `295.1 KB`) via local headless Google Chrome (`findSystemBrowser()`) and verified pixel decoding via `decodePng()` (`dist/core/png.js`).
- Created `assets/architecture-v05.svg` and `assets/v05-capabilities-card.svg`; refreshed `assets/report-preview.svg` to `v0.5.0` (preserving `viewBox="0 0 960 540"`); kept all existing `README.md` and `site/index.html` referenced assets intact.
- Created skeptical-engineer, verified-flag distribution kit under `marketing/`:
  - `marketing/launches/show-hn.md`, `marketing/launches/reddit-launches.md`, `marketing/launches/social-thread.md`
  - `marketing/comparisons/vs-self-written-tests.md`, `marketing/comparisons/vs-single-domain-tools.md`
  - `marketing/guides/brownfield-test-and-android-quickstart.md`, `marketing/guides/ci-parity-and-exporters-playbook.md`
  - `marketing/readme-proposals/README-hero-v05.md`
- Logged `[MKT-C1] -> Tech & Orca Sync` in `comms/marketing-to-tech.md` with `[REQ-M2T-001]`, `[REQ-M2T-002]`, and `[REQ-M2T-003]`.

#### M3 — Automated Truth, Link, SEO & Safety Suites (`test/marketing-*.test.ts`)
- Added `test/marketing-truth.test.ts`: validates CLI subcommands/flags across `site/src/`, `docs/index.html`, and `marketing/` against `src/cli.ts`, MCP tools/version/deps against `src/mcp/server.ts` & `package.json`, benchmark metrics (`128/128`, `18` tasks, `9` categories), Action tag pins, and `InteractiveTerminal.tsx` subcommand parity.
- Added `test/marketing-site-seo.test.ts`: validates `site/public/*` & `assets/*.svg` integrity, `1200x630` `decodePng()` check on `og-image.png`, SVG XSS/external-asset safety, `site/index.html` & `site/dist/index.html` SEO/JSON-LD, `docs/index.html` `< 92,160` byte budget, relative link resolution across `docs/index.html` and `marketing/**/*.md`, secret/vault-leak scanning, and git cleanliness (`site/dist` untracked, no root `.vibecode/` residue).

### Verification Evidence (Cycle 1)

- `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`dist/index.html 4.41 kB`, `index.css 53.28 kB`, `gsap 115.42 kB`, `motion 123.01 kB`, `index.js 220.92 kB`, `react-vendor 223.05 kB`, `three 468.76 kB`).
- `docs/index.html` byte-size gate: `90,856 / 92,160` bytes (`1,304` bytes headroom under `90 KiB`).
- `site/public/og-image.png`: decoded cleanly via `decodePng()` (`dist/core/png.js`) at `1200x630`, `302,203` bytes (`295.1 KB < 500 KB`).
- Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-*.test.ts`): `23 / 23` passed (`0` failed, `0` skipped).
- Territory check (`git status --short` / `git diff --name-only origin/master`): zero edits to any Technical (`src/`, `README.md`, `skills/`, `examples/`, non-marketing `test/`) or Local Orca (`package.json`, `package-lock.json`, `benchmarks/`, `CHANGELOG.md`) quarantined files; zero tracked `site/dist/` or `.vibecode/` residue.
