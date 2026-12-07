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

---

## [MKT-C2] Cycle 2 — Conversion Upgrades, `[SHIP-T2M-C1]` Preview Assets & Dual-Branch Truth Audit (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 1 `d1a26e9`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `16954f3` / feature commit `a9b6364` (`[SHIP-T2M-C1]` `vibecode-anything record`)

### Cycle 2 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Web & GitHub Pages (`site/src/**`, `docs/index.html`)
- **URL Hash Deep-Linking (`site/src/App.tsx`, `site/src/components/OraclePlayground.tsx`, `site/src/components/CaughtCheatingShowcase.tsx`):** Added shareable `#playground=<domain>` and `#cheat=<caseId>` URL hash sync with strict allowlist validation, `hashchange` handling honoring `prefers-reduced-motion`, `history.replaceState` on selection, and 1-click `"Copy link"` buttons (`data-testid="playground-copy-link"` and `data-testid="cheat-copy-link"`) with `try/catch` clipboard fallbacks.
- **60-Second Role-Based Quickstart Strip (`site/src/data/quickstartData.ts`, `site/src/components/QuickstartStrip.tsx`, `site/src/App.tsx`, `site/src/components/CommandPalette.tsx`):** Added `#quickstart` (`data-testid="quickstart-section"`) below the hero with 4 verified `origin/master` presets (`brownfield-test`, `api-contract-mock`, `ai-holdout-gate`, `android-adb`), copy buttons (`quickstart-copy-<id>`), playground deep-link triggers, and `#quickstart` command-palette navigation.
- **Visual Proof Architecture Strip (`site/src/components/VisualArchitectureStrip.tsx`, `site/src/App.tsx`):** Added `data-testid="visual-architecture-strip"` rendering `${import.meta.env.BASE_URL}architecture-v05.svg`, `v05-capabilities-card.svg`, and `record-mock-symmetry.svg` (explicitly badged `Preview · feat/team-technical @ a9b6364`).
- **`docs/index.html` Minimal Polish:** Updated showcase link copy to highlight deep-linkable interactive tabs while staying strictly within the `< 92,160` byte budget (`91,192 / 92,160` bytes) with `docs/demo/index.html` untouched.

#### M2 — Visual Assets, Public SVG Copies, Distribution & Tech Comms (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Visual Proof & `site/public/` SVG Sync:** Created `assets/record-mock-symmetry.svg` (`viewBox="0 0 1120 460"`, zero external assets/scripts/events/`<foreignObject>`) badged `PREVIEW · feat/team-technical @ a9b6364` depicting `record` <-> `verify --strict` <-> `mock` symmetry, SSRF/DNS-rebinding guard, `x-vibecode-record-hop` loop guard, and secret scrubbing; copied `architecture-v05.svg`, `v05-capabilities-card.svg`, and `record-mock-symmetry.svg` into `site/public/`; preserved `favicon.svg`, `og-image.svg`, `og-image.png`, `_headers`, `_redirects`, and existing `assets/*`.
- **Developer Distribution Kit (`marketing/`):**
  - `marketing/guides/record-proxy-preview.md`: `[SHIP-T2M-C1]` guide explicitly badged `Preview — feat/team-technical @ a9b6364` with top not-yet-merged-to-`master` notice, full `vibecode-anything record ...` invocations matching `origin/feat/team-technical:src/cli.ts`, SSRF/loop/secret-scrubbing guards, and verified `22/22` test + `3/3` walkthrough metrics.
  - `marketing/launches/record-proxy-teaser.md`: Ready-to-post launch teaser / changelog spotlight + social snippet explicitly badged `Preview — feat/team-technical @ a9b6364` with top not-yet-merged notice.
  - `marketing/comparisons/vs-llm-as-judge.md`: Honest engineering teardown comparing deterministic differential contracts + external vault holdouts (`128 / 128` caught vs `0 / 128` naive baseline across `18` tasks / `80` invariants) against LLM-as-judge / self-eval loops, validated 100% against `origin/master`.
- **Tech & Orca Sync (`comms/marketing-to-tech.md`):** Appended `## [MKT-C2] -> Tech & Orca Sync` acknowledging `[SHIP-T2M-C1]`, keeping `[REQ-M2T-001]`..`[REQ-M2T-003]` `OPEN`, and adding `[REQ-M2T-004]`.

#### M3 — Dual-Branch Truth, Preview-Scope, Assets & Deep-Link Tests (`test/marketing-*.test.ts`)
- **`test/marketing-truth.test.ts`:** Added `loadTechnicalPreviewSurface()` (`git show origin/feat/team-technical:src/cli.ts` with fallback), strict file-level (`record-proxy-preview.md`, `record-proxy-teaser.md`) and `±8`-line snippet-level preview allowlisting while validating all untagged CLI commands/flags strictly against `origin/master:src/cli.ts`, plus checks on `vs-llm-as-judge.md`, `quickstartData.ts`, `docs/index.html`, and Cycle 2 UI hooks.
- **`test/marketing-site-seo.test.ts`:** Extended `requiredPublic` & `requiredAssets` for `architecture-v05.svg`, `v05-capabilities-card.svg`, and `record-mock-symmetry.svg` (including `site/dist/` verification), and asserted Cycle 2 `data-testid` hooks (`quickstart-section`, `quickstart-preset-`, `quickstart-copy-`, `visual-architecture-strip`, `playground-copy-link`, `cheat-copy-link`) plus `#playground=` / `#cheat=` hash handling.

### Preview Tagging & Territory Confirmation (Cycle 2)

- Every CLI command/flag exclusive to `origin/feat/team-technical` (`record`, `--upstream`, `--max-requests`, `--redact-header`) is confined to explicitly badged `Preview` / `feat/team-technical @ a9b6364` artifacts (`assets/record-mock-symmetry.svg`, `site/src/components/VisualArchitectureStrip.tsx`, `marketing/guides/record-proxy-preview.md`, `marketing/launches/record-proxy-teaser.md`).
- **Territory check (`git status --short` / `git diff --name-only origin/master`):** Zero quarantined Technical (`src/`, `skills/`, `README.md`, `examples/`, non-marketing `test/*.test.ts`) or Local Orca (`package.json`, `package-lock.json`, `benchmarks/`, `CHANGELOG.md`) files modified; `docs/demo/index.html` untouched (`test/demo-report.test.ts` passing); zero tracked `site/dist/` or `.vibecode/` residue.

### Verification Evidence (Cycle 2 — Gate 1 & Gate 2)

- `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`dist/index.html 4.41 kB`, `index.css 54.82 kB`, `index.js 237.04 kB`, plus `site/public/{architecture-v05,v05-capabilities-card,record-mock-symmetry}.svg` bundled cleanly into `site/dist/`).
- `docs/index.html` byte-size gate: `91,192 / 92,160` bytes (`968` bytes headroom under `90 KiB`).
- Targeted test gate (`npm run build && tsc -p tsconfig.check.json --noEmit && node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-*.test.ts`): `25 / 25` passed (`0` failed, `0` skipped).
- Full test suite (`node --test --test-concurrency=4 ./test/*.test.ts`): `1,149 / 1,151` passed (`1` skipped, `1` pre-existing quarantined baseline failure in `test/image-oracle.test.ts:261` tracked under `[REQ-M2T-003]`, `0` marketing/pages/demo/v0.5.0 failures).
- Visual & deployment QA: Verified headless Chromium at `1440x900` desktop and `375x812` mobile viewports plus `VITE_BASE_PATH="/vibecode-anything/"` Pages build (`#quickstart`, `#playground=test`, `#cheat=cheat-stub`, `visual-architecture-strip`, zero console/page errors, zero broken SVGs).


---

## [MKT-C3] Cycle 3 — Cold-Stranger Conversion Audit, Bundle Splitting, WCAG A11y, SVG Visual QA & Anti-Fluff Pruning (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 2 `cb88139`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `16954f3` / `a9b6364` (`[SHIP-T2M-C1]` `vibecode-anything record`)

### Cycle 3 Deliverables (M1 + M2 + M3)

#### M1 — Bundle Code-Splitting, WCAG A11y & `docs/index.html` Headroom Recovery (`site/src/**`, `docs/index.html`)
- **Lazy WebGL Splitting (`site/src/components/OracleWebGLCanvas.tsx` + `ThreeOracleHero.tsx`):** Extracted `Three.js` and GLSL shaders into lazy-loaded `OracleWebGLCanvas.tsx` behind `<Suspense fallback={<OracleFallbackSvg .../>}>`, removing the `468.76 kB` `three-*.js` chunk from `site/dist/index.html` `<link rel="modulepreload">`.
- **WCAG AA Contrast & WAI-ARIA Tablists (`site/src/components/`):** Eliminated all visible `text-slate-500` / `text-slate-600` labels/placeholders across `BenchmarkArena.tsx`, `CaughtCheatingShowcase.tsx`, `CommandPalette.tsx`, `InteractiveTerminal.tsx`, and `PipelineShowcase.tsx` (upgraded to `text-slate-400` / `text-slate-300`); wired `id`, `aria-controls`, `role="tabpanel"`, `aria-labelledby`, and `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation across `EcosystemHub.tsx` and `OraclePlayground.tsx`.
- **`docs/index.html` Headroom Recovery:** Trimmed redundant non-`<pre>` indentation/comments while preserving `<pre>` blocks and all `test/pages-site.test.ts` assertions verbatim (`91,192` -> `79,343` bytes, recovering `11,849` bytes and leaving `12,817` bytes headroom below `92,160`).

#### M2 — SVG Visual QA, Anti-Fluff Pruning, `marketing/README.md` & Tech Comms (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **SVG Visual QA & Contrast Upgrade:**
  - Fixed Column 5 right-edge alignment in `assets/architecture-v05.svg` (`x="920"`, `font-size="8"`, verified via headless Chrome `getBBox()` with `max right = 1067 <= 1086` inner card edge, `0` overflows).
  - Upgraded all `28` low-contrast `<text>` elements (`#64748b` / `#475569`) across `assets/architecture-v05.svg` (`10`), `assets/v05-capabilities-card.svg` (`6`), `assets/record-mock-symmetry.svg` (`7`), and `assets/report-preview.svg` (`5`, preserving decorative wireframe `<rect>` bars) to `#94a3b8` / `#94A3B8`.
  - Mirrored `architecture-v05.svg`, `v05-capabilities-card.svg`, and `record-mock-symmetry.svg` byte-for-byte into `site/public/`.
- **`marketing/README.md` & Anti-Fluff Pruning:**
  - Created `marketing/README.md` indexing all `marketing/{launches,comparisons,guides,readme-proposals}/` documents by branch scope (`origin/master v0.5.0` vs `Preview · feat/team-technical @ a9b6364`) and all `assets/*.svg` diagrams.
  - Verified zero banned buzzwords across `marketing/**/*.md` and surfaced concrete runnable commands (`npx vibecode-anything setup`, `node benchmarks/run.ts`, `node examples/14-caught-ai-cheating/run.ts --pretty`, `examples/02-web-image-rebuild/`) within the first 15 non-empty lines of every launch, comparison, and guide file (including `show-hn.md`, `reddit-launches.md`, `vs-llm-as-judge.md`, `vs-single-domain-tools.md`), plus `npx vibecode-anything setup` inside `marketing/readme-proposals/README-hero-v05.md`'s hero block.
- **Tech & Orca Sync:** Appended `## [MKT-C3] -> Tech & Orca Sync` to `comms/marketing-to-tech.md`.

#### M3 — Cycle 3 Audit-Enforcing Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Enforced zero-hype regex across `marketing/**/*.md` and comment-stripped `site/src/data/*.ts` / `site/src/components/*.tsx`, early-actionable-value checks on `marketing/{launches,comparisons,guides}/**/*.md` + `README-hero-v05.md`, `marketing/README.md` completeness/link checks, `docs/index.html` `< 90,500`-byte ceiling, `ThreeOracleHero.tsx` lazy-loading + zero `three-` `modulepreload` in `site/dist/index.html`, zero `text-slate-(500|600)` contrast violations, WAI-ARIA tablist checks, and zero `#475569`/`#64748b` `<text>` elements across the 4 audited SVGs.

### Verification Evidence (Cycle 3)

- `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`dist/index.html 4.33 kB`, `index.css 54.73 kB`, `OracleWebGLCanvas 7.62 kB` lazy chunk, `index.js 231.76 kB`, `three 468.76 kB` lazy chunk excluded from `modulepreload`).
- `docs/index.html` byte-size gate: `79,343 / 90,500` bytes (`12,817` bytes headroom below `92,160`).
- Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-*.test.ts`): `28 / 28` passed (`0` failed, `0` skipped).
- Territory check (`git status --short`): zero edits to quarantined Technical or Local Orca files; `docs/demo/index.html` untouched; zero tracked `site/dist/` or `.vibecode/` residue.

---

## [MKT-C4] Cycle 4 — Interactive Config, Vault & 12-Exporter Workbench, Visual Proof SVG, High-Intent Distribution Kits & Tech Sync (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 3 `3c04f07`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `16954f3` / `a9b6364` (`[SHIP-T2M-C1]` `vibecode-anything record`)

### Cycle 4 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Config, Vault & 12-Exporter Workbench (`site/src/**`, `docs/index.html`)
- **Config, Exporter & CI Parity Workbench (`site/src/data/workbenchData.ts` + `site/src/components/ConfigExportWorkbench.tsx`):** Added `#workbench` with WAI-ARIA `tablist`/`tabpanel` (`ArrowLeft`/`ArrowRight`/`Home`/`End`), `#workbench=config|exporters|ci-gate` deep-linking & copy-link, 4 `VibecodeConfig` presets using `CommandSpec` `string[]` argv arrays, all `12` zero-dependency exporters (including `export-har` without `--format`), and `@v0.4.0` `action.yml` CI Parity Gate with required `target:` plus a 4-step remediation loop.
- **Navigation, Command Palette & CLS-Free Showcase (`site/src/App.tsx`, `CommandPalette.tsx`, `Navbar.tsx`, `VisualArchitectureStrip.tsx`):** Added 3 `#workbench` quick jumps in `CommandPalette.tsx`, added `Workbench` nav link with `whitespace-nowrap` + `lg:`/`xl:` fit verified at `1024x768`, and upgraded `VisualArchitectureStrip.tsx` to a 2x2 grid adding `ci-vault-export-gate.svg` with explicit `width`/`height` + `aspectRatio` reservation (eliminating `531px` CLS deep-link undershoot).
- **`docs/index.html` Remediation & Favicon:** Added `#config-remediation` panel (`verify --config`, `diff --baseline`, `diagnose --brief`, `flake --target ... --runs 3`, `lint --strength --strict`, `vibecode://report`) plus inline SVG data-URI favicon (`81,763 / 90,500` bytes, `8,737` bytes headroom, zero external requests/errors, `docs/demo/index.html` untouched).

#### M2 — Visual Proof SVG, High-Intent Distribution Kits & Tech Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Visual Proof SVG (`assets/ci-vault-export-gate.svg` + byte-for-byte mirror `site/public/ci-vault-export-gate.svg`):** Added `viewBox="0 0 1120 460"` diagram (`17,422` bytes) for `origin/master` `v0.5.0`; `68` `<text>` elements verified via Chrome `getBBox()` with `0` overflows, `0` `#475569`/`#64748b` fills, and `0` XSS/external URLs.
- **Distribution Kits (`marketing/launches/devto-architecture-deepdive.md`, `marketing/guides/mcp-agent-loop-playbook.md`, `marketing/README.md`):**
  - `marketing/launches/devto-architecture-deepdive.md` (`origin/master` `v0.5.0`): Reproducible `examples/14-caught-ai-cheating`, `examples/03-gron-cli-rebuild`, and `benchmarks/run.ts` walkthrough (`128 / 128` vs `0 / 128`, `2.20x` `--cache` replay, anti-cheat gates, `0` runtime deps).
  - `marketing/guides/mcp-agent-loop-playbook.md` (`origin/master` `v0.5.0`): Complete stdio MCP playbook covering all `10` tools, `2` prompts, `4` resources, `vars?`/`skipFixtures?`, and CLI-only `--plugin`/`--allow-fixture-commands` guardrails.
  - Updated `marketing/README.md` index, aligned `flake --target` parity across `marketing/`, and appended `## [MKT-C4] -> Tech & Orca Sync` to `comms/marketing-to-tech.md`.

#### M3 — Cycle 4 Verification Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Extended `test/marketing-truth.test.ts` (`VibecodeConfig` keys vs `src/core/config.ts`, 12 exporter formats vs `src/cli.ts`, `mcp-agent-loop-playbook.md` 10/2/4 MCP surface + `vars?`/`skipFixtures?`, `init --config` rejection, `flake --target` enforcement, and `strictMasterOnlyFiles`) and `test/marketing-site-seo.test.ts` (`ci-vault-export-gate.svg` mirror/contrast, `#workbench=` deep-link, WAI-ARIA tablist, `VisualArchitectureStrip` `width`/`height`, `Navbar` `whitespace-nowrap`, and `ConfigExportWorkbench` `scroll-mt-20`).

### Verification Evidence (Gate 1 & Gate 2 on Frozen Tree)

- `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`dist/index.html 4.33 kB`, `index.css 56.96 kB`, `OracleWebGLCanvas 7.62 kB`, `index.js 273.11 kB`, `three 468.76 kB` lazy chunk excluded from `modulepreload`, `ci-vault-export-gate.svg` present; `VITE_BASE_PATH="/vibecode-anything/"` subpath build exit `0`).
- `docs/index.html` byte-size gate: `81,763 / 90,500` bytes (`8,737` bytes headroom).
- Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): `31 / 31` passed (`0` failed, `0` skipped).
- Full `npm test`: `1,156 / 1,157` non-quarantined pass (`test/cycle12-consolidation-gauntlet.test.ts` `4/4` standalone; only pre-existing quarantined `test/image-oracle.test.ts:261` tracked under `[REQ-M2T-003]`).
- Gate 2 Cold-Start Reviewer + Headless Chromium/Playwright QA (`1024x768`, `1440x900`, `375x812`, cold `#workbench=*` landing `top: 108px`, `Ctrl+K`, `prefers-reduced-motion`, SVG `getBBox()`, `docs/index.html` standalone): PASS.


---

## [MKT-C5] Cycle 5 — 9-Category Mutant Drilldown, Managed Serve Preview (`[SHIP-T2M-C2]`), Product Hunt Kit & Truth Tests (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 4 `fe58074`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `5a69d35` / `7b87d2d` (`[SHIP-T2M-C2]` Managed Serve `--serve` / `--wait-on` / `--serve-timeout`, `flake --config`, MCP `v0.5.0` parity, `1177/1178` `0`-failure suite) and `a9b6364` (`[SHIP-T2M-C1]` `record` proxy)

### Cycle 5 Deliverables (M1 + M2 + M3)

#### M1 — Interactive 9-Category Mutant Matrix, Technical Preview Showcase & `docs/index.html` Quick-Proof (`site/src/**`, `docs/index.html`)
- **9-Category Mutant Drilldown (`site/src/data/benchmarkData.ts` + `site/src/components/BenchmarkArena.tsx`, `origin/master` `v0.5.0`):** Extended the interactive 9-category mutant matrix (`api: 58`, `anticheat: 19`, `cli: 15`, `web: 12`, `holdout: 6`, `image: 5`, `video: 5`, `repo: 5`, `sandbox: 3` = `128 / 128`) with expandable drilldowns (`tasks`, naive bypass, oracle mechanism, `sampleMutants`, `"api"` default expanded) and a 1-click `node benchmarks/run.ts` copy button (`data-testid="benchmark-copy-cmd"`).
- **GA + Preview Showcase Separation (`site/src/components/VisualArchitectureStrip.tsx`):** Separated `Live on master` (3 SVGs) from `Preview · feat/team-technical (Not Yet Merged to master)` (2-up row: `record-mock-symmetry.svg` `@ a9b6364` + `managed-serve-lifecycle.svg` `@ 7b87d2d`), with all 5 `<img>` elements declaring explicit `width`/`height` + `aspectRatio` reservation (`0.0px` CLS).
- **`docs/index.html` Offline Proof Repro:** Added `#offline-proof-repro` (`#code-repro-proof` with `node examples/14-caught-ai-cheating/run.ts --pretty` and `node benchmarks/run.ts`), **`83,216 / 90,500` bytes** (`7,284` bytes headroom, zero external assets, `docs/demo/index.html` untouched).

#### M2 — Visual Proof SVG, Launch Kit, Preview Guide & Tech Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Visual Proof SVG (`assets/managed-serve-lifecycle.svg` + byte-for-byte mirror `site/public/managed-serve-lifecycle.svg`):** Added `15,485`-byte `viewBox="0 0 1120 460"` diagram badged `PREVIEW · feat/team-technical @ 7b87d2d`; `64` `<text>` nodes verified via headless Chrome `getBBox()` with `0` overflows, `#94a3b8+` text contrast, and `0` XSS/external URLs.
- **Managed Serve Preview Guide (`marketing/guides/managed-serve-preview.md`):** Badged `Preview · feat/team-technical @ 7b87d2d` with top-15-line `> [!IMPORTANT]` not-yet-merged banner, documenting `--serve`, `--wait-on`, `--serve-timeout`, `flake --config`, `inferWaitOnUrl()`, `.vibecode/config.json` `serve`/`waitOn`/`serveTimeoutMs`, `createLoopbackOnlyLookup()` / `ERR_SSRF_BLOCKED`, secret-scrubbed `SERVE_EXITED`/`SERVE_TIMEOUT`, `taskkill` / `-pid` teardown, and `1177/1178` `0`-failure suite proof.
- **Product Hunt Launch Kit (`marketing/launches/product-hunt.md`, `origin/master` `v0.5.0` strictly):** Taglines `57` / `53` / `56` / `56` (`<= 60` chars), short description `254` (`<= 260` chars), maker comment (`128 / 128` vs `0 / 128`, `18` tasks, all `9` categories), 4 gallery slide briefs, and skeptical-engineer FAQ.
- **Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Updated `marketing/README.md` index (`a9b6364` + `7b87d2d` preview scope + `product-hunt.md` / `managed-serve-preview.md` / `managed-serve-lifecycle.svg`) and appended `## [MKT-C5] -> Tech & Orca Sync` (`[REQ-M2T-003]` closed on `feat/team-technical @ 7b87d2d`, `[REQ-M2T-001]`/`[REQ-M2T-002]` partial on `feat/team-technical`, `[REQ-M2T-004]` open, `[REQ-M2T-005]` opened for `master` merge of `[SHIP-T2M-C1]` + `[SHIP-T2M-C2]`).

#### M3 — Truth, Preview-Scope & SEO/Asset Verification Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Extended `test/marketing-truth.test.ts` (`--serve`/`--wait-on`/`--serve-timeout` preview surface + fallback, `managed-serve-preview.md` banner/preview validation, preview-scoped `flake --config` vs `origin/master` `--target`/`--target-map`, `product-hunt.md`/`benchmarkData.ts`/`BenchmarkArena.tsx` in `strictMasterOnlyFiles`, 9-category sum `128`, and Product Hunt char caps) and `test/marketing-site-seo.test.ts` (`managed-serve-lifecycle.svg` parity/contrast/Preview check, `>= 5` `VisualArchitectureStrip` `<img>` `width`/`height`/`aspectRatio`, and `docs/index.html` `#code-repro-proof`).

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`hasThreePreload: false`, `managed-serve-lifecycle.svg` present, `VITE_BASE_PATH="/vibecode-anything/"` subpath build exit `0`).
- `docs/index.html`: `83,216 / 90,500` bytes (`7,284` bytes headroom).
- Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): `33 / 33` passed (`0` failed, `0` skipped).
- Full `npm test`: `1,158 / 1,159` non-quarantined pass (`6` parallel CPU contention suites passed `100%` in isolated/solo reruns; sole pre-existing quarantined `origin/master` failure `test/image-oracle.test.ts:261`, fixed on `feat/team-technical @ 7b87d2d`).
- Gate 2 Cold-Start Reviewer + Headless Chromium/Playwright QA (`1440x900`, `1024x768`, `375x812`, all 9 interactive `#benchmarks` category toggles, `benchmark-copy-cmd`, cold `/#workbench=exporters` `0.0px` CLS, `managed-serve-lifecycle.svg` `getBBox()`, standalone `docs/index.html`): PASS.


---

## [MKT-C6] Cycle 6 — Periodic Audit, Bundle Split (`-86.5%`), A11y/Keyboard Hardening & SVG Visual QA (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 5 `5c0f69a`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `a9b6364` / `7b87d2d`

### Cycle 6 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Showcase Bundle Split, A11y Hardening & `docs/index.html` Polish (`site/src/**`, `docs/index.html`)
- **Bundle Splitting (`site/src/App.tsx`, `site/src/hooks/useSmoothScroll.ts`):** Converted all `10` below-the-fold/modal components (`PipelineShowcase`, `VisualArchitectureStrip`, `CaughtCheatingShowcase`, `OraclePlayground`, `BenchmarkArena`, `InteractiveTerminal`, `ConfigExportWorkbench`, `EcosystemHub`, `Footer`, `CommandPalette`) to `React.lazy` + `<Suspense>` with height-reserved `SectionFallback` shells, moved static data imports to `import type` + `VALID_DOMAIN_IDS` / `VALID_CHEAT_IDS` / `VALID_WORKBENCH_IDS`, and moved `lenis`, `gsap`, and `gsap/ScrollTrigger` to dynamic imports inside `useSmoothScroll.ts`. Cut entry JS from `284.56 kB` to **`38,324` bytes (`38.32 kB`, `11.86 kB` gzip, `-86.5%`)** across `23` async chunks with zero `three-` / `gsap-` `modulepreload` links.
- **Deep-Link & Keyboard UX (`site/src/**`):** Added `#main-content` skip link + `id="main-content" tabIndex={-1}` in `App.tsx`, unified `-72px` header-offset `scrollToSection` across `App.tsx` and `CommandPalette` (with bounded `MutationObserver`/`ResizeObserver` realignment cancelled immediately on `wheel`/`touchstart`/`keydown`), `Navbar` mobile drawer `Escape` close + `menuButtonRef` focus restore + `aria-controls="mobile-navigation-drawer"`, `CommandPalette` `Tab`/`Shift+Tab` dialog focus trap + `previousFocusRef` restore (suppressed on section navigation) + `focus-within` input ring + `aria-hidden="true"` on `<Check>`, `InteractiveTerminal` `focus-within` prompt ring, descriptive `aria-label`s on all copy buttons (`CaughtCheatingShowcase`, `ConfigExportWorkbench`, `EcosystemHub`), and `aria-pressed={active}` on `BenchmarkArena` filter buttons.
- **`docs/index.html` Polish:** Added `.skip-link` (`#main-content`, `z-index: 50`), preserved `id="top"` on `<body>`, added descriptive `aria-label`s to all `9` remaining `[data-copy-target]` buttons, and upgraded `#64748b` text fills in `.tok-com` and the inline `<svg>` to `#94a3b8` (`84,156 / 90,500` bytes, `6,344` bytes headroom).

#### M2 — SVG `getBBox()` Visual QA Fix & Distribution Cross-Links (`assets/`, `site/public/`, `marketing/`)
- **SVG Visual QA (`assets/architecture-v05.svg` + byte-for-byte mirror `site/public/architecture-v05.svg`):** Fixed all `6` headless Chrome `getBBox()` `rect-overflow` rows in `w=172` cards (`lines 101, 176, 219, 224, 228, 232`, `font-size` `6.9`–`7.8` keeping full CLI flags/terms intact) plus tightened `4` borderline tight labels (`0 Deps · Node 20+`, `OpenAPI · AsyncAPI · Proto · GQL`, `--max-iterations · --max-minutes`, `--concurrency 1-8 · --var redacted`) so every `<text>` clears its card by `>= 4px`. Headless Chrome `getBBox()` confirmed `0` `viewBox-overflow` and `0` `rect-overflow` across all `6` `assets/` SVGs + `site/public/og-image.svg`.
- **Distribution Cross-Links (`marketing/`):** Added `v0.5.0` scope note, `../../assets/ci-vault-export-gate.svg` embed (below line 22 preserving top-15-line `actionableRe`), and `[MCP Agent Loop Playbook](mcp-agent-loop-playbook.md)` link in `marketing/guides/ci-parity-and-exporters-playbook.md`; added `v0.5.0` context, `128 / 128` vs `0 / 128` (`18` tasks / `80` invariants, `../../benchmarks/run.ts`), `../../assets/caught-cheating-ab.png`, and `../launches/devto-architecture-deepdive.md` in `marketing/comparisons/vs-self-written-tests.md`; added closing `[Marketing & Distribution Index](../README.md)` cross-links to `marketing/guides/record-proxy-preview.md` and `marketing/guides/managed-serve-preview.md`.

#### M3 — Cycle 6 Enforcement Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Extended `test/marketing-site-seo.test.ts` with bundle-split (`lazy(`/`<Suspense`, `VALID_*_IDS` parity vs data modules, entry `index-*.js < 122,880` bytes, `>= 5` async chunks, zero `three-`/`gsap-` `modulepreload`), a11y (`#main-content` skip links, `Navbar` `Escape` + `aria-controls`, `CommandPalette` focus save/restore + `Tab` trap, descriptive copy button `aria-label`s, `docs/index.html` `id="top"` + zero `#64748b` + `< 90,500` bytes), and `architecture-v05.svg` 6-row `font-size < 8.5` + mirror parity checks.
- Extended `test/marketing-truth.test.ts` with `subtlePufferyRe` across `marketing/**/*.md` and comment-stripped `site/src/**`, plus cross-link checks for `ci-parity-and-exporters-playbook.md` (`ci-vault-export-gate.svg`) and `vs-self-written-tests.md` (`128 / 128`, `0 / 128`, `benchmarks/run.ts`).

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm --prefix site run typecheck && npm --prefix site run build`: exit `0` (`dist/assets/index-BtcT0CIp.js` = **`38,324` bytes / `38.32 kB`**, `11.86 kB` gzip; `23` async chunks; zero `three-`/`gsap-` `modulepreload`).
  - `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: exit `0` (`site/dist/demo/index.html` matches `docs/demo/index.html`).
  - `docs/index.html`: **`84,156 / 90,500` bytes** (`6,344` bytes headroom).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`38 / 38` passed** (`0` failed, `0` skipped).
  - Full `npm test`: **`1,163 / 1,164` non-quarantined solo-verified** (sole pre-existing quarantined `origin/master` failure `test/image-oracle.test.ts:261`, fixed on `feat/team-technical @ 7b87d2d`).
- **Gate 2 — Cold-Start Reviewer & Headless Chrome QA:**
  - Cold-Start Reviewer: PASS.
  - Headless Chrome `getBBox()` across all `7` active SVGs (`6` in `assets/` + `site/public/og-image.svg`): **`0` `viewBox-overflow`, `0` `rect-overflow`**.
  - Reduced-motion (`prefers-reduced-motion: reduce`): **`0` `three-*.js` / `0` `gsap-*.js` / `0` `lenis-*.js` network requests**.
  - Deep-link & Keyboard QA (`1440x900`, `1024x768`, `375x812`): `12` deep-link runs landing at `rectTop === 72` (clearing `64px` fixed `Navbar`), keyboard `#main-content` skip link, `CommandPalette` `Tab` trap + `Escape` focus restore + navigation focus suppression, `Navbar` mobile drawer `Escape` + focus restore, and standalone `docs/index.html`: **PASS**.


---

## [MKT-C7] Cycle 7 — Reproducible Case Studies Explorer, `[SHIP-T2M-C3]` Red-Team Preview, Distribution Kits & Truth Tests (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 6 `df43674`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `6035893` / `bc29edd` (`[SHIP-T2M-C3]` Deep Red-Team Hardening, Offline Dogfood & `-214` Net Lines) alongside `a9b6364` (`[SHIP-T2M-C1]`) and `7b87d2d` (`[SHIP-T2M-C2]`)

### Cycle 7 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Reproducible Case Studies & Dogfood Explorer (`site/src/**`, `docs/index.html`)
- **Lazy Case Studies Showcase (`site/src/data/caseStudiesData.ts` + `site/src/components/CaseStudiesShowcase.tsx`):** Interactive `#case-studies` section with `#case=<id>` deep-linking (`ex01-cli`, `ex02-web-image`, `ex03-gron`, `ex14-caught-cheating`, and badged `Preview · feat/team-technical @ 6035893` `preview-cycle3-dogfood`), WAI-ARIA `tablist`/`tabpanel` (`ArrowLeft`/`ArrowRight`/`Home`/`End`), `case-study-copy-link`, and `case-study-copy-cmd`.
- **Navigation, Palette, 3-Up Preview Strip & `docs/index.html` (`App.tsx`, `Navbar.tsx`, `CommandPalette.tsx`, `VisualArchitectureStrip.tsx`, `docs/index.html`):** Preserved `< 45 kB` initial entry JS split (`import type` + `React.lazy`), added `#case-studies` nav link (`1024px` + `1440px` single-line fit) and `Cmd+K` jump items, upgraded `VisualArchitectureStrip` Preview row to 3-up adding `redteam-hardening-preview.svg`, and added compact `origin/master` walkthrough repro links to `docs/index.html` (`< 90,500` bytes).

#### M2 — Visual Proof SVG, Distribution Kits, Index & Tech Comms (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Visual Proof SVG (`assets/redteam-hardening-preview.svg` + byte-for-byte mirror `site/public/redteam-hardening-preview.svg`):** Added `viewBox="0 0 1120 460"` diagram badged `PREVIEW · feat/team-technical @ 6035893`, `20/20 red-team locks`, `-214 net lines`, `Not yet on master` across 4 stages (`01 · SSRF & DNS Pinning`, `02 · Bounded I/O & Locks`, `03 · Scrubbing & Proto`, `04 · Offline Dogfood`); `64` `<text>` nodes verified via headless Chrome `getBBox()` with `0` `viewBox-overflow` and `0` `rect-overflow`, all text fills `>= #94a3b8`, and `0` XSS/external URLs.
- **Strict `origin/master` `v0.5.0` Distribution Kits (`marketing/`):**
  - `marketing/comparisons/vs-snapshot-and-e2e.md`: Contrasts golden `.snap` & single-layer E2E scripts against SHA-256 tamper locks, `~/.vibecode-vault/`, exit-`0` CLI math drops (`examples/01-cli-rebuild`), HTTP `200` GraphQL partial errors, and perceptual `--strict` SSIM + XY-Cut IoU (`examples/02-web-image-rebuild`), citing `128 / 128` vs `0 / 128` (`18` tasks, `80` invariants, `9` categories), `0` runtime deps, and `@v0.4.0` Action pin.
  - `marketing/guides/agent-prompt-pack.md`: Copy-ready Claude Code, Cursor, Antigravity & Codex prompts (`discover` -> `lock` -> `verify --strict` -> `lock --check` and Goldfish `diagnose --brief` -> `vibecode_fix_failures` -> `verify --strict --cache`) enforcing exact `10` tools / `4` resources / `2` prompts, `vars?`/`skipFixtures?`, `--config` scope, and `flake --target` rules.
  - `marketing/launches/video-and-linkedin-kit.md`: 60-second demo video storyboard (`0:00–0:60` across `examples/14-caught-ai-cheating/run.ts --pretty`, `~/.vibecode-vault/`, `docs/demo/index.html`, and `benchmarks/run.ts`) + 3 LinkedIn/engineering post variants.
- **`[SHIP-T2M-C3]` Preview Guide, Index & Sync (`marketing/guides/redteam-dogfood-preview.md`, `marketing/README.md`, `comms/marketing-to-tech.md`):**
  - Documented `[SHIP-T2M-C3]` (`6035893`) with top-15-line `> [!IMPORTANT]` not-yet-merged banner, `node examples/tech-cycle3-dogfood/run.ts` walkthrough, `-214` net lines across `30` files, `20/20` `test/adversarial-cycle3-redteam.test.ts`, `1201/1202` `npm test`, `128/128` vs `0/128` (`2.53x` `--cache`), `379/379` `docs/sdk.md`, and `77`-line `SKILL.md`.
  - Updated `marketing/README.md` index and appended `## [MKT-C7] -> Tech & Orca Sync` in `comms/marketing-to-tech.md` (`[REQ-M2T-001]`..`[REQ-M2T-006]`).

#### M3 — Cycle 7 Regression Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Enforced Cycle 7 truth, `Preview · feat/team-technical @ 6035893` isolation, zero-puffery, `redteam-hardening-preview.svg` mirror/contrast, `#case-studies` / `#case=` deep-linking & WAI-ARIA tablist hooks, 3-up `VisualArchitectureStrip`, `< 46,080`-byte entry JS ceiling, and `docs/index.html` repro link invariants.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS `site/dist/assets/index-DbRhLhDf.js` = **`39,300` bytes** (`< 46,080` bytes / `45 KiB`), `CaseStudiesShowcase-C1HSXLyp.js` = `18,684` bytes async chunk, zero `three-`/`gsap-` `modulepreload` tags, **`0` `three-*.js` / `0` `gsap-*.js` / `0` `lenis-*.js` requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`85,213 / 90,500` bytes** (`5,287` bytes headroom, zero external requests/errors, pure shell copy in `#code-repro-proof`).
  - `assets/redteam-hardening-preview.svg`: `15,777` bytes, byte-for-byte identical to `site/public/redteam-hardening-preview.svg` (`SHA-256 6208c681...`), headless Chrome `getBBox()` **`0` `viewBox-overflow` / `0` `rect-overflow` / `0` `#475569`/`#64748b` text fills** across all `6` mirrored showcase SVGs.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`40 / 40` passed** (`0` failed, `0` skipped).
  - Full `npm test`: **`1,164 / 1,165` non-quarantined pass** (`1,163 / 1,166` under `--test-concurrency=4`, with `test/cycle12-consolidation-gauntlet.test.ts` passing `4/4` isolated, `1` skipped, and sole pre-existing quarantined `origin/master` failure `test/image-oracle.test.ts:261` fixed on `feat/team-technical @ 7b87d2d`).
- **Gate 2 — Cold-Start Reviewer & Empirical Challenger Chrome QA:**
  - `1440x900`, `1024x768`, `375x812`, single-row `65px` `Navbar` at `1024px` & `1440px`, cold `/#case=ex14-caught-cheating` & `/#case=preview-cycle3-dogfood` at `71.7px`, WAI-ARIA `ArrowLeft`/`ArrowRight`/`Home`/`End`, `Ctrl+K` jump with zero snap-back, `6/6` `VisualArchitectureStrip` SVGs, and standalone `docs/index.html`: **PASS**.


---

## [MKT-C8] Cycle 8 — Multi-Domain CLI Wizard, Live Report Explorer, Report Anatomy SVG, OG Contrast & Distribution Kits (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 7 `754e6f9`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `6035893` / `bc29edd` (`[SHIP-T2M-C3]`)

### Cycle 8 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Multi-Domain CLI Wizard & Live Report Explorer (`site/src/**`, `docs/index.html`)
- **Lazy Report Explorer & CLI Wizard (`site/src/data/reportExplorerData.ts` + `site/src/components/ReportExplorerShowcase.tsx`):** Interactive `#report-explorer` combining an 8-domain (`cli`, `api`, `web`, `test`, `android`, `image`, `video`, `repo`) / 4-action (`lock`, `ingest`, `verify`, `report`) CLI command builder with strict `origin/master` flag scoping and a WAI-ARIA `tablist`/`tabpanel` report explorer (`#report=pass-parity`, `#report=cheat-caught`, `#report=ci-sarif`, `#report=diagnose-flake`).
- **App Wiring, Palette, Quickstart CTA, 2x2 Live Grid & `docs/index.html` (`App.tsx`, `CommandPalette.tsx`, `QuickstartStrip.tsx`, `VisualArchitectureStrip.tsx`, `docs/index.html`):** Preserved `< 46,080`-byte initial entry JS split and `Navbar.tsx` single-row layout (`65px` at `1024px` & `1440px`), wired `VALID_REPORT_IDS` + `#report=` deep-linking + `Cmd+K` jump items + `quickstart-report-explorer-link`, updated `VisualArchitectureStrip` `Live on master` grid to `lg:grid-cols-2` adding `report-artifacts-anatomy.svg` (`7` total SVGs), and added `#report-artifacts-proof` in `docs/index.html` (`< 90,500` bytes).

#### M2 — Visual Proof SVG, OG Contrast Upgrade, Distribution Kits, Index & Tech Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Report & CI Artifacts Anatomy SVG (`assets/report-artifacts-anatomy.svg` + byte-for-byte mirror `site/public/report-artifacts-anatomy.svg`):** Added `viewBox="0 0 1120 460"` GA `v0.5.0` diagram (`01 Verify & Cache` -> `02 Report Engine` -> `03 5 Emitted Artifacts` -> `04 Triage & CI Gate`); `65` `<text>` nodes verified via headless Chrome `getBBox()` with `0` `viewBox-overflow` and `0` `rect-overflow`, zero `#475569`/`#64748b` fills, zero stale `v0.4.0`/`8 tools`, and zero XSS/external URLs.
- **OG Card Contrast & Render (`site/public/og-image.svg`, `site/public/og-image.png`):** Upgraded lines 85 & 122 from `#64748B` to `#94A3B8` (`25` `<text>` nodes verified via Chrome `getBBox()`, `0` overflows) and re-rendered `site/public/og-image.png` (`263,036` bytes, verified `1200x630` via `decodePng()`).
- **Strict `origin/master` `v0.5.0` Distribution Kits (`marketing/`):**
  - `marketing/guides/github-actions-sarif-and-badges.md`: Complete `@v0.4.0` GitHub Actions workflow (`report --out --sarif --junit --badge --markdown`, `upload-sarif@v3`, `$GITHUB_STEP_SUMMARY`, `.vibecode/cache` `2.20x` restore, `diff --baseline`, `diagnose --brief`, `flake --target ... --runs 3`) embedding `../../assets/report-artifacts-anatomy.svg` and linking `ci-parity-and-exporters-playbook.md`.
  - `marketing/comparisons/vs-property-based-and-fuzzing.md`: Honest comparison vs `fast-check`, `Hypothesis`, and coverage-guided fuzzers (`128 / 128` vs `0 / 128`, `18` tasks, `9` categories) cross-linking `vs-self-written-tests.md` and `../../assets/caught-cheating-ab.png`.
  - `marketing/launches/newsletter-and-podcast-pitch.md`: 100-word & 250-word developer newsletter pitches + podcast/CFP abstract grounded in `examples/14-caught-ai-cheating/run.ts --pretty` and `benchmarks/run.ts`, cross-linking `show-hn.md` and `devto-architecture-deepdive.md`.
- **Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed all 3 new docs + `../assets/report-artifacts-anatomy.svg` and appended `## [MKT-C8] -> Tech & Orca Sync`.

#### M3 — Cycle 8 Regression Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Enforced `reportExplorerData.ts` 8-domain / 4-action flag scoping, `strictMasterOnlyFiles` on the 3 new `marketing/` docs and `ReportExplorer*` files, `report-artifacts-anatomy.svg` mirror/contrast/bounds, `og-image.svg` zero `#64748b` text fills, lazy `ReportExplorerShowcase` + WAI-ARIA + `#report=` deep-linking, 2x2 + 3-up `VisualArchitectureStrip`, `< 46,080`-byte entry JS ceiling, and `docs/index.html` `#report-artifacts-proof` invariants.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS `site/dist/assets/index-BUeNDlBG.js` = **`40,745` bytes** (`< 46,080` bytes / `45 KiB`), `ReportExplorerShowcase-b7Gqag5T.js` = `25,401` bytes async chunk, `CaseStudiesShowcase-DO1M0b23.js` = `18,684` bytes, zero `three-`/`gsap-` `modulepreload`, **`0` `three-*.js` / `0` `gsap-*.js` / `0` `lenis-*.js` requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`86,745 / 90,500` bytes** (`3,755` bytes headroom, zero external requests/errors, pure shell copy in `#code-report-artifacts`).
  - `assets/report-artifacts-anatomy.svg` (`15,402` bytes, `SHA-256 811ca76f...` === `site/public/report-artifacts-anatomy.svg`) & `site/public/og-image.svg`: headless Chrome `getBBox()` **`0` `viewBox-overflow` / `0` `rect-overflow` / `0` `#475569`/`#64748b` text fills**; `site/public/og-image.png` verified via `decodePng()` at `1200x630` (`263,036` bytes).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`42 / 42` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - `1440x900`, `1024x768`, `375x812`, `65px` single-row `Navbar`, CLI Wizard flag scoping across all 8 domains & 4 actions, `/#report=ci-sarif` & `/#report=diagnose-flake` at `71.8px`, WAI-ARIA `ArrowLeft`/`ArrowRight`/`Home`/`End`, `Ctrl+K` `nav-report-sarif` jump, `7/7` `VisualArchitectureStrip` SVGs, and standalone `docs/index.html`: **PASS**.


---

## [MKT-C9] Cycle 9 — Periodic Audit, Hash-Click Realignment & `[SHIP-T2M-C4]` Live Compare Preview (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 8 `b2329df`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `bf505cc` / `0921c75` (`[SHIP-T2M-C4]` Instant Live A/B Differential Runner `compare` & `vibecode_compare`) alongside `[SHIP-T2M-C1..C3]` (`a9b6364`, `7b87d2d`, `6035893`)

### Cycle 9 Deliverables (M1 + M2 + M3)

#### M1 — Periodic Audit: Hash-Click Realignment & `2x2` Preview Strip (`site/src/**`)
- **Hash-Click + Lazy-Hydration Realignment (`site/src/hooks/useSmoothScroll.ts`, `site/src/App.tsx`):** Registered `handleHashClick` synchronously behind `if (!enabled ...)` gating (preserving `0` `lenis`/`gsap` requests under `prefers-reduced-motion: reduce`), updated `window.history.replaceState` on `#section` clicks, computed numeric `top - 72` (avoiding Lenis `scroll-mt-20` double-offset), returned `SmoothScrollToFn` to synchronize `MutationObserver`/`ResizeObserver` realignment with `lenis.resize()` + `lenis.scrollTo(..., { immediate: true, force: true })`, and added reduced-motion hash-click realignment in `App.tsx`.
- **`2x2` Preview Architecture Strip (`site/src/components/VisualArchitectureStrip.tsx`):** Promoted the `Preview · feat/team-technical` grid from `lg:grid-cols-3` to `lg:grid-cols-2` (`2x2`, matching `Live on master`) adding `live-compare-preview.svg` (`8` total `<img>` tags with `width`/`height`/`aspectRatio` and `Preview` + `feat/team-technical` within `±8` lines of preview commands).

#### M2 — `[SHIP-T2M-C4]` Preview SVG/Guide, Prerequisites Audit & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Live Compare Preview SVG (`assets/live-compare-preview.svg` + byte-for-byte mirror `site/public/live-compare-preview.svg`):** Added `viewBox="0 0 1120 460"` diagram badged `PREVIEW · feat/team-technical @ bf505cc`, `1222/1223 npm test`, `0 .vibecode/ residue`, `Not yet on master` across 4 stages (`01 Live Ref + Target`, `02 Ephemeral Isolation`, `03 Parity + Anti-Cheat`, `04 Graduate or Clean`); `64` `<text>` nodes verified via headless Chrome `getBBox()` with `0` `viewBox-overflow` and `0` `rect-overflow`, zero `#475569`/`#64748b` fills, and zero XSS/external URLs.
- **`[SHIP-T2M-C4]` Preview Guide (`marketing/guides/live-compare-preview.md`):** Documented `vibecode-anything compare`, `vibecode_compare`, `examples/tech-live-compare/run.ts` (`6.59s`), `--ref`, `--target`, `--target-map`, `--normalize crlf,ansi,timestamps,paths,trim`, `--save`, `--serve`, `--wait-on`, pre-WHATWG IPv4 SSRF guard, `skipWorkspaceHoldouts`, `1222/1223` `npm test`, `128/128` vs `0/128` (`2.74x` `--cache`), `32` CLI / `11` MCP, `10` SDK exports, `77`-line `SKILL.md`, and `0` runtime deps, with top-15-line `> [!IMPORTANT]` banner and inline backticks for branch-only files.
- **Periodic Audit Prerequisites (`marketing/comparisons/vs-snapshot-and-e2e.md`):** Added `## 4. When vibecode-anything Does Not Fit (Prerequisites)` (strictly `origin/master`-only, zero puffery) covering exploratory greenfield without baseline, component unit tests (`--domain test --no-default-probes`), subjective prose (`vs-llm-as-judge.md`), and `Node.js >= 20` / Chrome/Playwright/ADB runtime prerequisites; verified `vs-property-based-and-fuzzing.md` prerequisites.
- **Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed `bf505cc`, `guides/live-compare-preview.md`, and `../assets/live-compare-preview.svg`, and appended `## [MKT-C9] -> Tech & Orca Sync` updating `[REQ-M2T-001]`..`[REQ-M2T-006]`.

#### M3 — Cycle 9 Audit & Preview Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Updated `loadTechnicalPreviewSurface()`, `hasFileLevelPreviewBanner` / `previewDocs` (`live-compare-preview.md`), `vs-snapshot-and-e2e.md` & `vs-property-based-and-fuzzing.md` prerequisite checks, `live-compare-preview.svg` mirror/contrast/Preview checks, `VisualArchitectureStrip` `2x2` (`>= 8` `<img>` tags), and `useSmoothScroll.ts` + `App.tsx` hash-click realignment assertions.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS `site/dist/assets/index-B3o0auLR.js` = **`42,024` bytes** (`< 46,080` bytes / `45 KiB`), zero `three-`/`gsap-` `modulepreload` tags, **`0` `three-*.js` / `0` `gsap-*.js` / `0` `lenis-*.js` network requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: untouched at **`86,745 / 90,500` bytes** (`3,755` bytes headroom, zero external requests/errors, `docs/demo/index.html` untouched).
  - `assets/live-compare-preview.svg`: `15,419` bytes (`SHA-256 72e4b0a8...` identical across `assets/`, `site/public/`, `site/dist/`); headless Chrome `getBBox()` confirmed **`0` `viewBox-overflow`, `0` `rect-overflow`, `0` text overlaps, and `0` `#475569`/`#64748b` text fills** across all `9` Cycle 1–9 audited SVGs + `site/public/og-image.svg`.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`44 / 44` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - `1440x900`, `1024x768`, `375x812`, `65px` single-row `Navbar`, `8/8` `2x2 + 2x2` `VisualArchitectureStrip` SVGs, cold hash-clicks on `quickstart-report-explorer-link`, `#case-studies`, `#workbench`, and mobile drawer settling cleanly at `71.5px`–`72.4px` in both normal & `prefers-reduced-motion: reduce` modes: **PASS**.


---

## [MKT-C10] Cycle 10 — Interactive Goldfish `run` Loop & Stdio MCP Trace Simulator, `goldfish-mcp-loop.svg`, Guides & Truth Guards (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 9 `26bc18a`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `bf505cc` / `0921c75` (zero new `[SHIP-T2M-...]` commits since Cycle 4; Cycle 10 strictly targets GA `origin/master` `v0.5.0`)

### Cycle 10 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Goldfish `run` Loop & Live Stdio MCP Trace Simulator (`site/src/**`, `docs/index.html`)
- **Pure-TS Goldfish & MCP Data Module (`site/src/data/goldfishMcpData.ts`):** Added `GoldfishLoopId` (`converge-cli`, `halt-plateau`, `halt-tamper`, `mcp-stdio-trace`) and `GOLDFISH_LOOP_SCENARIOS` grounded in `origin/master` `v0.5.0` (`examples/04-autonomous-run-loop/run.ts` `9/12` `75.0%` -> `19/19` `100.0%`, `docs/demo/index.html` `pulseboard-fullstack` `38.0% -> 69.0% -> 89.0% -> 100.0%`, all `9` `RunStopReason` states, and NDJSON JSON-RPC 2.0 `initialize` `2025-06-18` -> `tools/list` (`10` tools) -> `tools/call` -> `resources/read` -> `prompts/get` frames).
- **Lazy WAI-ARIA Trace Simulator (`site/src/components/GoldfishMcpShowcase.tsx`):** Added `#goldfish-loop` (`scroll-mt-20`) with `role="tablist"`, `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation, interactive steppers (`goldfish-step-*` / `mcp-trace-step-*`), copy command (`goldfish-loop-copy-cmd`), `#loop=` deep-link copy (`goldfish-loop-copy-link`), `goldfish-mcp-loop.svg` embed (`width={1120}`, `height={460}`, `aspectRatio: "1120 / 460"`), and `text-slate-400`+ WCAG AA contrast.
- **App, Palette, Ecosystem & GitHub Pages Wiring (`site/src/App.tsx`, `CommandPalette.tsx`, `EcosystemHub.tsx`, `docs/index.html`):** Preserved `Navbar.tsx` (`8` links, `65px` single-row) and `VisualArchitectureStrip.tsx` (`2x2 + 2x2`), wired `VALID_LOOP_IDS` + `#loop=` deep-linking + named `lazy(` `<Suspense>` fallback, `CommandPalette` `copy-run` (`--target`) & `#loop=` jumps, `EcosystemHub` `ecosystem-goldfish-loop-link`, and `#goldfish-mcp-proof` in `docs/index.html` (`88,199 / 90,500` bytes).

#### M2 — Visual Proof SVG, `origin/master` Guides, Launch Kit, Index & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Goldfish & MCP Loop SVG (`assets/goldfish-mcp-loop.svg` + byte-for-byte mirror `site/public/goldfish-mcp-loop.svg`):** Added `15,859`-byte `viewBox="0 0 1120 460"` `v0.5.0` diagram (`01 Lock & Slice DAG` -> `02 Fresh-Context Agent` -> `03 Stdio MCP JSON-RPC 2.0` -> `04 Convergence & Halt Gates`); `66` `<text>` nodes verified via headless Chrome `getBBox()` with `0` `viewBox-overflow` and `0` `rect-overflow`, minimum text contrast `5.67:1`, zero `#475569`/`#64748b` fills, and zero XSS/external URLs.
- **Strict `origin/master` `v0.5.0` Guides & Distribution (`marketing/`):**
  - `marketing/guides/goldfish-autonomous-run-loop.md`: Quickstart (`node examples/04-autonomous-run-loop/run.ts`), CLI flags vs SDK `RunLoopOptions.plateauLimit` boundary, `RunStopReason` matrix (`passed`, `plateau`, `contract_tampered`, `quota_exceeded`, etc.), `snapshotProtectedFiles()` SHA-256 anti-tamper guard, both `kvfmt-cli` (`9/12 -> 19/19`) and `pulseboard-fullstack` (`38.0% -> 69.0% -> 89.0% -> 100.0%`), embedding `../../assets/goldfish-mcp-loop.svg` and linking `mcp-agent-loop-playbook.md`.
  - `marketing/guides/visual-image-video-parity.md`: Quickstart (`node examples/02-web-image-rebuild/run.ts`), pure-Node PNG vs optional `sharp`/`playwright`/`ffmpeg`, `inv-img-dimensions`/`inv-img-layout` (`minLayoutIoU: 0.75`)/`inv-img-perceptual` (`minSSIM: 0.85`), default soft-warn vs `--strict`, `--mode reskin` WCAG 2.1 thresholds (`4.5:1` normal / `3.0:1` large text for AA default, `7.0:1` normal / `4.5:1` large text for AAA), monotonic video alignment (`--scene-threshold 0.18`, `--max-frames 12`), and `128 / 128` vs `0 / 128` proof.
  - `marketing/launches/github-discussions-and-changelog.md`: Copy-ready `v0.5.0` Release Notes / Changelog Digest & GitHub Discussions "Show & Tell" / RFC (`31` CLI subcommands, `10` MCP tools / `4` resources / `2` prompts, `128 / 128` vs `0 / 128`, `0 runtime dependencies`, `nguyenthanhthe/vibecode-anything@v0.4.0`).
- **Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed all 3 new docs + `../assets/goldfish-mcp-loop.svg` and appended `## [MKT-C10] -> Tech & Orca Sync`.

#### M3 — Cycle 10 Truth & SEO/A11y Regression Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Added all 5 Cycle 10 `origin/master` files (`goldfish-autonomous-run-loop.md`, `visual-image-video-parity.md`, `github-discussions-and-changelog.md`, `goldfishMcpData.ts`, `GoldfishMcpShowcase.tsx`) to `strictMasterOnlyFiles`, asserted `RunStopReason` / JSON-RPC / `run` flag scoping & required tokens, and enforced `goldfish-mcp-loop.svg` mirror/contrast/bounds, lazy `GoldfishMcpShowcase` split, `#loop=` deep-linking, WAI-ARIA `tablist`, `Navbar` 8-link preservation, and `docs/index.html` `#goldfish-mcp-proof` (`< 90,500` bytes).

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS `site/dist/assets/index-Bwi2YmAS.js` (`42,992` bytes) / `site/dist/assets/index-CzSnzXQb.js` (`43,064` bytes, `< 46,080` bytes / `45 KiB`), `GoldfishMcpShowcase-BJf2eimQ.js` (`34,985` bytes async chunk), **`0` `three-` / `gsap-` / `lenis-` requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`88,199 / 90,500` bytes** (`2,301` bytes headroom, zero external requests/errors, `docs/demo/index.html` untouched).
  - `assets/goldfish-mcp-loop.svg`: `15,859` bytes (`SHA-256 b47e19d2...` identical across `assets/`, `site/public/`, `site/dist/`); headless Chrome `getBBox()` confirmed `66` `<text>` nodes with **`0` overflows** and minimum contrast **`5.67:1`**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`46 / 46` passed** (`17/17` `marketing-truth` + `17/17` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Headless Chrome QA at `1440x900`, `1024x768`, `375x812`, `65px` single-row `Navbar`, `#goldfish-loop` WAI-ARIA tabs/steppers/deep-links, `Ctrl+K` jump, and standalone `docs/index.html` `#goldfish-mcp-proof`: **PASS** (with WCAG AA/AAA threshold wording in `marketing/guides/visual-image-video-parity.md` verified against `src/core/visual-semantic.ts:310-312`).


---

## [MKT-C11] Cycle 11 — Interactive Multi-Domain `--target-map`, Streams, Perf/Reskin & `--affected` Matrix, SVG & Distribution Kits (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 10 `7389123`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `bf505cc` / `0921c75` (Cycle 11 strictly targets GA `origin/master` `v0.5.0`)

### Cycle 11 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Multi-Domain `--target-map`, Streams, Perf/Reskin & `--affected` Matrix (`site/src/**`, `docs/index.html`)
- **Pure-TS Multi-Domain Matrix Data Module (`site/src/data/multiDomainMatrixData.ts`):** Added `5` GA `origin/master` `v0.5.0` scenarios (`target-map-vars`, `streams-ws`, `perf-trends`, `reskin-wcag`, `impact-plugins`) with verifiable CLI commands, expected invariants/check outputs, and zero invented flags.
- **Lazy WAI-ARIA Matrix Showcase (`site/src/components/MultiDomainMatrixShowcase.tsx`):** Added lazy-loaded `#multidomain-matrix` section with WAI-ARIA `tablist`/`tabpanel` navigation, `1`-based check rows (`multidomain-check-1..`), `#matrix=` deep-link copy, and `multidomain-target-map.svg` embed.
- **App, Command Palette, Quickstart & GitHub Pages Wiring (`site/src/App.tsx`, `CommandPalette.tsx`, `QuickstartStrip.tsx`, `docs/index.html`):** Wired `VALID_MATRIX_IDS` + `#matrix=` deep-linking in `site/src/App.tsx`, `#matrix=` jumps + `verify --affected --target-map ...` + `status --trends --pretty` in `site/src/components/CommandPalette.tsx`, `quickstart-multidomain-link` in `site/src/components/QuickstartStrip.tsx`, and `#multidomain-impact-proof` in `docs/index.html` (`89,957 / 90,500` bytes).

#### M2 — Visual Proof SVG, Multi-Domain Guides, Comparison, Launch Kit & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`)
- **Multi-Domain Target-Map SVG (`assets/multidomain-target-map.svg` + byte-for-byte mirror `site/public/multidomain-target-map.svg`):** Added `15,902`-byte `viewBox="0 0 1120 460"` diagram (`66` `<text>` elements, `0` headless Chrome `getBBox()` overflows, minimum text contrast `5.67:1`).
- **Strict `origin/master` `v0.5.0` Guides, Comparison & Launch Kit (`marketing/`):**
  - `marketing/guides/fullstack-target-map-and-streams.md`: Grounded walkthrough covering `examples/multidomain-vars-uistates/run.ts`, `examples/stateful-stream-ws/run.ts`, `--target-map`, `[REDACTED_VAR]` scrubbing, `ws_protocol`, `perf_budget`, `status --trends`, `--mode reskin`, `--affected`, and `multidomain-target-map.svg`.
  - `marketing/comparisons/vs-postman-pact-and-openapi.md`: Engineering comparison vs Postman/Newman, Pact, and OpenAPI schema validators with `## When vibecode-anything Does Not Fit (Prerequisites)`, `128 / 128` vs `0 / 128`, `0 runtime dependencies`, `--target-map`, `ws_protocol`, and `perf_budget`.
  - `marketing/launches/discord-and-dev-communities.md`: Copy-ready Discord/community posts grounded in `128 / 128` vs `0 / 128`, `0 runtime dependencies`, `--target-map`, and `nguyenthanhthe/vibecode-anything@v0.4.0`.
- **Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed all Cycle 11 guides/comparisons/launch kits + `../assets/multidomain-target-map.svg` and appended `## [MKT-C11] -> Tech & Orca Sync`.

#### M3 — Cycle 11 Truth & SEO/A11y Regression Tests (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Added Cycle 11 `strictMasterOnlyFiles` and command-flag scoping guards (disallowing invented `--var-file`, `--perf-budget`, `--trend`, and base64-scrubbing claims; enforcing `--target-map`/`--target`/`--config` on `verify --affected` snippets), `multidomain-target-map.svg` mirror/contrast/bounds checks, `#matrix=` deep-linking, WAI-ARIA `tablist` + `1`-based `multidomain-check-1..`, `quickstart-multidomain-link`, and `docs/index.html` `#multidomain-impact-proof` (`< 90,500` bytes).

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS `index-Bh-ke9xk.js` (`44,506` bytes) / `index-PF6M-YSM.js` (`44,578` bytes, `< 46,080` bytes), `MultiDomainMatrixShowcase-H1EanOtF.js` (`24,922` bytes async chunk), **`0` `three-` / `gsap-` / `lenis-` requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`89,957 / 90,500` bytes** (`543` bytes headroom).
  - `assets/multidomain-target-map.svg` (`15,902` bytes === `site/public/multidomain-target-map.svg`, `viewBox="0 0 1120 460"`, `66` `<text>` elements): **`0` `getBBox()` overflows**, minimum contrast **`5.67:1`**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`48 / 48` passed** (`18/18` `marketing-truth` + `18/18` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Headless Chrome QA at `1440x900`, `1024x768`, `375x812` (`65px` single-row `Navbar`, `snapBackDeltaPx=0`) & standalone `docs/index.html`: **PASS**.


---

## [MKT-C12] Cycle 12 — Periodic Audit: Bundle Split (-13.0%), `docs/index.html` Headroom (-4,672 B), `scroll-mt-20`, All-13-SVG `getBBox()` & Comparison Prerequisites (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 11 `f59bbd5`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `bf505cc` / `0921c75` (Cycle 12 periodic audit strictly targets GA `origin/master` `v0.5.0`)

### Cycle 12 Deliverables (M1 + M2 + M3)

#### M1 — Web Bundle Split, `scroll-mt-20` Alignment & `docs/index.html` Size Headroom (`site/src/**`, `docs/index.html`)
- **Lazy-Loaded `QuickstartStrip` (`site/src/App.tsx`):** Converted `QuickstartStrip` to named `lazy(...)` wrapped in `<Suspense fallback={<SectionFallback id="quickstart" minHeight="560px" label="Loading 60-Second Role-Based Quickstart" />}>`, keeping `ThreeOracleHero` eager for LCP and dropping entry JS **`13.0%`** from `44,578` bytes -> **`38,787` bytes** (`38,715` bytes default base, `< 42,500`-byte ceiling) while emitting async chunk `QuickstartStrip-DY06my0q.js` (`6,281` bytes), with `0` `three-`/`gsap-`/`lenis-` requests under `prefers-reduced-motion: reduce`.
- **`scroll-mt-20` Consistency (`8` Components):** Added `scroll-mt-20` to `<section id="...">` in `QuickstartStrip.tsx`, `PipelineShowcase.tsx`, `VisualArchitectureStrip.tsx`, `CaughtCheatingShowcase.tsx`, `OraclePlayground.tsx`, `BenchmarkArena.tsx`, `InteractiveTerminal.tsx`, and `EcosystemHub.tsx` (preserving `Navbar.tsx` `8` links / `65px` and `VisualArchitectureStrip.tsx` `2x2 + 2x2` grid), so all `13` sections align cleanly at `top=72px` (`snapDelta=0px`).
- **Safe `docs/index.html` Trim (`docs/index.html`):** Minified non-`<pre>` `<style>`/`<script>` whitespace and deduplicated repeated inline `<svg>` attribute strings, reducing `docs/index.html` from `89,957` bytes -> **`85,285` bytes** (recovering **`4,672` bytes**, `<= 86,000`-byte ceiling) while preserving all `12` `<pre>` blocks verbatim and all `13` `[data-copy-target]` `aria-label` attributes (noting a minor pre-existing `3.6px` monospace overhang on `svg 4` `stub · overfit · secrets · tamper` for Cycle 13).

#### M2 — All-13-SVG Contrast Audit & Comparison Prerequisites (`assets/`, `marketing/comparisons/`, `comms/`, `docs/`)
- **`assets/architecture-v04.svg` Contrast Upgrade:** Replaced all `10` `<text>` elements using `#64748b` with `#94a3b8` (`v0.4.0` diagram preserved intact with zero `v0.5` tampering). Headless Chrome `getBBox()` confirmed `73` `<text>` elements with `0` overflows and `0` low-contrast fills across all `13` SVGs (`12` in `assets/*.svg` + `site/public/og-image.svg`).
- **Comparison Prerequisites Audit (`marketing/comparisons/*.md`):** Added explicit `When vibecode-anything Does Not Fit (Prerequisites)` sections with `Node.js >= 20` and optional domain adapter boundaries (`Playwright`/Chrome for `--domain web`, `ffmpeg` for `--domain video`, `adb` for `--domain android`) across `vs-llm-as-judge.md`, `vs-self-written-tests.md`, `vs-single-domain-tools.md`, and `vs-property-based-and-fuzzing.md` (all `6` comparison docs now enforce explicit prerequisites and zero puffery).
- **Tech Sync (`comms/marketing-to-tech.md`):** Appended `## [MKT-C12] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-008]` (`[REQ-M2T-006]` top priority).

#### M3 — Cycle 12 Periodic Audit Regression Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Enforced `Node >= 20` and explicit non-fit prerequisites across all `6` `marketing/comparisons/*.md` files.
- **`test/marketing-site-seo.test.ts`:** Added `architecture-v04.svg` to the `#475569`/`#64748b` guard (covering all `12` `assets/*.svg` + `site/public/og-image.svg`), tightened entry JS ceiling to `< 42,500` bytes, required `QuickstartStrip` lazy split (`QuickstartStrip-*.js`), asserted `scroll-mt-20` on all `13` `<section id=...>` components, and enforced `docs/index.html <= 86,000` bytes with all `13` `[data-copy-target]` `aria-label`s preserved.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,787` bytes** (`38,715` bytes default base, `-13.0%` vs Cycle 11 `44,578` bytes, `< 42,500` bytes), async `QuickstartStrip-DY06my0q.js` (`6,281` bytes), **`0` `three-`/`gsap-`/`lenis-` requests** under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`85,285 / 86,000` bytes** (`-4,672` bytes recovered from `89,957` bytes).
  - All `13` SVGs (`12` `assets/*.svg` + `site/public/og-image.svg`): **`0` `getBBox()` overflows**, **`0` low-contrast `<text>` fills** (`architecture-v04.svg` `73` `<text>` elements verified).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`50 / 50` passed** (`19/19` `marketing-truth` + `19/19` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Headless Chrome QA at `1440x900`, `1024x768`, `375x812` (`65px` single-row `Navbar`), cold deep-links (`#quickstart`, `#playground=test`, `#workbench=exporters`, `#loop=mcp-stdio-trace`, `#matrix=impact-plugins`) settling at `top=72px` (`snapDelta=0px`), `Ctrl+K` jump at `72px`, and standalone `docs/index.html`: **PASS**.


---

## [MKT-C13] Cycle 13 — `[SHIP-T2M-C5]` `--domain mcp` Preview Showcase, SVG, Guide, Teaser & `docs/index.html` SVG 4 Overhang Fix (2026-12-06)

- **Branch:** `feat/team-marketing` (base: Cycle 12 `ee5a7f6`, branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `1c6bb6a` / `14ed859` (`[SHIP-T2M-C5]` Zero-Dep MCP Protocol Differential Engine)

### Cycle 13 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Web Preview Wiring & `docs/index.html` SVG 4 Overhang Fix (`site/src/**`, `docs/index.html`)
- **Cycle 5 MCP Preview Case Study (`site/src/data/caseStudiesData.ts`, `CaseStudiesShowcase.tsx`, `App.tsx`):** Added `"preview-cycle5-mcp"` (`Preview · Cycle 5 MCP Differential ([SHIP-T2M-C5])`, `examples/tech-mcp-differential/run.ts`, `Preview · feat/team-technical @ 1c6bb6a (not yet merged to master)`) with 4 reproducible preview-scoped CLI steps (`compare --domain mcp`, self-dogfood `dist/cli.js mcp`, `ingest --domain mcp --probe`, `verify --strict`, `diagnose --brief`, `lint --strength`, `lock --domain mcp`), wired `"preview-cycle5-mcp"` into `VALID_CASE_IDS` (`site/src/App.tsx`), and fixed `CaseStudiesShowcase.tsx` to render `{selected.badgeLabel}` dynamically instead of hardcoding `6035893`.
- **Command Palette & Visual Architecture Strip (`site/src/components/CommandPalette.tsx`, `VisualArchitectureStrip.tsx`):** Added `nav-case-preview-mcp` (`#case=preview-cycle5-mcp`) and `copy-compare-mcp` (preview-scoped) in `CommandPalette.tsx`, updated the Preview header to include `[SHIP-T2M-C5]`, and added the full-width `lg:col-span-2` card embedding `mcp-protocol-preview.svg` (`1120x460`, `aspectRatio: "1120 / 460"`, `loading="lazy"`) inside `VisualArchitectureStrip.tsx`.
- **Surgical `docs/index.html` `svg 4` Overhang Fix:** Fixed the pre-existing `3.6px` monospace overhang on `stub · overfit · secrets · tamper` in `docs/index.html` `svg 4` while preserving strict `origin/master` `v0.5.0` purity (`docs/demo/index.html` untouched; `docs/index.html` **`85,287 / 86,000` bytes**, `+9.09px`/`+9.82px` right margin verified in Chrome).

#### M2 — Preview SVG Diagram, Guide, Launch Teaser & Index (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **MCP Protocol Differential Preview SVG (`assets/mcp-protocol-preview.svg` + byte-for-byte mirror `site/public/mcp-protocol-preview.svg`):** Added `15,833`-byte `viewBox="0 0 1120 460"` 4-stage diagram (`01 Stdio Spawn & Framing` -> `02 Catalog & Probe Parity` -> `03 Vault Holdouts & Guards` -> `04 Compare, Lock & Dogfood`), badged `PREVIEW · feat/team-technical @ 1c6bb6a`, `1244/1245 npm test`, `0 .vibecode/ residue`, `Not yet on master`. Headless Chrome `getBBox()` confirmed **`64` `<text>` elements with `0` overflows** (`>= 4px` margin) and `0` `#475569`/`#64748b` fills.
- **Preview Guide & Launch Teaser (`marketing/guides/mcp-differential-preview.md`, `marketing/launches/mcp-differential-teaser.md`):** Documented `compare --domain mcp`, self-dogfooding `dist/cli.js mcp`, NDJSON & UTF-8 `Content-Length` split headers, `requireCleanStdout`, HTTP/WS `CONFIG_INVALID`, `readOnlyHint` + `--probe`, `normalizeJsonLeaves`, `4` `~/.vibecode-vault/` holdouts (`-32601`, `-32602`, `-32700`, `__vibecode_unknown_tool__` + `mustSurviveAfter`), `sanitizeMcpJsonValue`, `diffContracts()`, `isSecretFreeText` + `--var`, SDK exports (`connectMcpClient`, `ingestMcp`, `verifyMcpProtocol`, `MAX_MCP_TIMEOUT_MS`, etc.), and verified `1c6bb6a` metrics (`1244/1245`, `16/16`, `128/128` vs `0/128`, `2.71x`, `6/6` Gate 2, `9` domains, `33` CLI, `11` MCP tools, `77`-line `SKILL.md`, `0 runtime dependencies`), with top-15-line `> [!IMPORTANT]` Preview banners and zero fluff/puffery.
- **Marketing Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Updated `marketing/README.md` for `1c6bb6a` `[SHIP-T2M-C5]` and indexed `launches/mcp-differential-teaser.md`, `guides/mcp-differential-preview.md`, and `../assets/mcp-protocol-preview.svg`; appended `## [MKT-C13] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-008]`, expanding `[REQ-M2T-006]` (TOP PRIORITY) to `[SHIP-T2M-C1..C5]`, and adding `[REQ-M2T-009]`.

#### M3 — Cycle 13 Truth, SEO/A11y & Bundle Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Scoped `marketing/guides/mcp-differential-preview.md` and `marketing/launches/mcp-differential-teaser.md` in `hasFileLevelPreviewBanner` + `previewDocs`, and added Cycle 13 truth assertions for `preview-cycle5-mcp`, `examples/tech-mcp-differential/run.ts`, `mcp-protocol-preview.svg`, `marketing/README.md`, and `docs/index.html` `v0.5.0` isolation.
- **`test/marketing-site-seo.test.ts`:** Mirrored `mcp-protocol-preview.svg` across `assets/`, `site/public/`, and `site/dist/`, asserted `6` `CASE_STUDIES` IDs, dynamic `{selected.badgeLabel}` rendering in `CaseStudiesShowcase.tsx`, `lg:col-span-2` SVG card wiring, SVG bounds/contrast, `< 42,500`-byte entry JS, and `docs/index.html <= 86,000` bytes.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,736` bytes** default / **`38.81 kB`** (`/vibecode-anything/` base, `< 42,500`-byte ceiling), `0` `three-`/`gsap-`/`lenis-` requests under `prefers-reduced-motion: reduce`.
  - `docs/index.html`: **`85,287 / 86,000` bytes** (`+9.09px`/`+9.82px` right margin on `svg 4` `stub · overfit · secrets · tamper` in headless Chrome; `docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - `assets/mcp-protocol-preview.svg` (`15,833` bytes === `site/public/mcp-protocol-preview.svg` === `site/dist/mcp-protocol-preview.svg`): **`64` `<text>` elements, `0` Chrome `getBBox()` overflows**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`52 / 52` passed** (`20/20` `marketing-truth` + `20/20` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `375x812`, `prefers-reduced-motion: reduce`, `#case=preview-cycle5-mcp`, `Ctrl+K`, standalone `docs/index.html`): **PASS**.


---

## [MKT-C14] Cycle 14 — Strictly `origin/master` `v0.5.0` Multi-Format API Ingestors, Deterministic `mock` Sandbox, `lint --strength` & `doctor` Showcase (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Truth Scope:** **Strictly `origin/master` (`v0.5.0` GA)** — zero Preview-only `feat/team-technical` commands/flags/domains/metrics (`record`, `compare`, `--serve`, `--wait-on`, `--domain mcp`, `32`/`33` CLI, `11` MCP tools, `9` domains) and zero invented CLI flags (`mock --host`, `mock --strict-query`, or `import`).

### Cycle 14 Deliverables (M1 + M2 + M3)

#### M1 — Workbench `"mock-lint"` Tab, Interactive API/Mock/Lint Explorer & CommandPalette (`site/src/**`)
- **Workbench Data & Tab (`site/src/data/workbenchData.ts`, `ConfigExportWorkbench.tsx`, `App.tsx`):** Extended `WorkbenchTabId` with `"mock-lint"` (`#workbench=mock-lint`, `VALID_WORKBENCH_IDS` in `App.tsx`) and added `API_INGEST_PRESETS` + `LINT_STRENGTH_SCENARIOS` covering all `11` `origin/master` API spec/trace formats via `ingest` (OpenAPI 3.x, AsyncAPI, Protobuf, OpenRPC verified via `test/openrpc-ingestor.test.ts` with `node --test`, GraphQL SDL/Introspection, Postman v2.1, Insomnia v4, Bruno, cURL, `.http`/`.rest`, W3C HAR 1.2 `--from-har`), `mock --port 0 --dry-run --pretty` (noting `host`/`strictQuery` are SDK-only options on `startContractMockServer`), `lint --strength --strict --pretty` (`12` lint codes + `0..100` A–F grading + redacted `<= 2000`-char `hardeningBrief`), and `doctor --scope project --pretty` (`7` checks, `7` MCP clients, `4` agent CLIs), with `aria-pressed` state on `workbench-api-format-*` and `workbench-lint-mode-*` controls and embedded `api-mock-and-lint-strength.svg` (`1120x460`, `aspectRatio: "1120 / 460"`, `loading="lazy"`).
- **Command Palette (`site/src/components/CommandPalette.tsx`):** Added `nav-workbench-mock-lint` (`#workbench=mock-lint`), `copy-mock-dry-run` (`vibecode-anything mock --port 0 --dry-run --pretty`), and `copy-lint-strength` (`vibecode-anything lint --strength --strict --pretty`).

#### M2 — Visual Proof SVG, Guide, Comparison, Launch Digest & Index (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **Pipeline Diagram (`assets/api-mock-and-lint-strength.svg` & byte-for-byte mirror `site/public/api-mock-and-lint-strength.svg`):** Created `15,733`-byte `viewBox="0 0 1120 460"` 4-stage diagram (`01 Multi-Format Ingest` -> `02 Deterministic Mock` -> `03 Lint & Strength` -> `04 Doctor & Exporters`), badged `v0.5.0`, `0 Deps · Node 20+`, `128/128 Caught`, `31 CLI · 10 MCP`. Headless Chrome `getBBox()` confirmed **`65` `<text>` elements with `0` overflows** (`>= #94a3b8` contrast, `28/28` dense `.mono` rows `< 8.5` px, zero `Preview`/`feat/team-technical`).
- **Guide, Comparison & Launch Digest (`marketing/`):**
  - `marketing/guides/api-ingestors-mock-and-lint.md`: Documents all `11` API ingestion formats via `ingest` (citing `examples/13-client-codegen-har-replay/run.ts` for W3C HAR 1.2 alongside `examples/12`, `15`, `16`, `17`, `18`), CLI vs SDK `mock` options, all `12` lint codes + `--strength` `0..100` A–F scoring, and `doctor` `7` checks / `7` MCP clients / `4` agent CLIs.
  - `marketing/comparisons/vs-wiremock-and-prism.md`: Honest matrix vs WireMock, Stoplight Prism & Mockoon (`128 / 128` vs `0 / 128`, `0 runtime dependencies`, `31` CLI, `10` MCP, `12` exporters, `lint --strength`, holdout-safe `mock`) with `## 3. When vibecode-anything Does Not Fit (Prerequisites)` (`Node.js >= 20.0.0` + optional adapter fallback caveats).
  - `marketing/launches/engineering-blog-release-digest.md`: Grounded `origin/master` `v0.5.0` engineering release digest with `31` CLI, `10` MCP, `8` core domains, `12` exporters, `9`-category `128 / 128` (`18` tasks, `80` invariants) benchmark table, `0 runtime dependencies`, and `nguyenthanhthe/vibecode-anything@v0.4.0`.
- **Marketing Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed all 3 new markdown files + `../assets/api-mock-and-lint-strength.svg`, and appended `## [MKT-C14] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-009]` (`[REQ-M2T-006]` TOP PRIORITY) and adding `[REQ-M2T-010]`.

#### M3 — Cycle 14 Truth, SEO/A11y & Bundle Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Added all 3 new markdown docs to `strictMasterOnlyFiles`, updated Cycle 12 `expectedComparisons` (`6 -> 7`), guarded against invented `mock --host` / `mock --strict-query`, and added Cycle 14 truth assertions for `workbenchData.ts`, `api-ingestors-mock-and-lint.md`, `vs-wiremock-and-prism.md`, and `engineering-blog-release-digest.md`.
- **`test/marketing-site-seo.test.ts`:** Added `api-mock-and-lint-strength.svg` parity/contrast/bounds checks across `assets/`, `site/public/`, and `site/dist/`, asserted `4` `WORKBENCH_TABS` matching `VALID_WORKBENCH_IDS`, `workbench-tab-mock-lint` / `workbench-api-format-` / `workbench-lint-mode-` hooks, `CommandPalette.tsx` wiring, `docs/index.html <= 86,000` bytes, and entry JS `< 42,500` bytes.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,748` bytes** default / **`38.82 kB`** (`/vibecode-anything/` base, `< 42,500`-byte ceiling).
  - `docs/index.html`: untouched at **`85,287 / 86,000` bytes** (`docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - `assets/api-mock-and-lint-strength.svg` (`15,733` bytes === `site/public/api-mock-and-lint-strength.svg` === `site/dist/api-mock-and-lint-strength.svg`): **`65` `<text>` nodes, `0` Chrome `getBBox()` overflows**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`54 / 54` passed** (`21/21` `marketing-truth` + `21/21` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA + Skeptical-HN Critic:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `375x812`, `prefers-reduced-motion: reduce`, `#workbench=mock-lint`, `Ctrl+K`) & Skeptical-HN Critic: **PASS** (`0` remaining issues).


---

## [MKT-C15] Cycle 15 — 3rd-Cycle Periodic Audit: All-16-SVG `getBBox()`, 14-Section A11y/ARIA Live Regions, JSON-LD `featureList`, Corpus Index & `< 40 KiB` Entry JS (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `1c6bb6a` / `14ed859`

### Cycle 15 Deliverables (M1 + M2 + M3)

#### M1 — Site A11y (`aria-live`, `aria-pressed`, `aria-expanded`, `data-testid`) & JSON-LD `featureList` (`site/index.html`, `14` components + `CommandPalette.tsx`)
- **JSON-LD `featureList` (`site/index.html`):** Added a 6-item `"featureList"` array inside `SoftwareApplication` JSON-LD (`"softwareVersion": "0.5.0"`), preserving valid JSON after `__VITE_*__` substitution.
- **100% Section `data-testid` Parity (`14/14`):** Added `data-testid="...-section"` to the 6 previously untagged `<section>` components (`hero-section` in `ThreeOracleHero.tsx`, `pipeline-section` in `PipelineShowcase.tsx`, `playground-section` in `OraclePlayground.tsx`, `benchmarks-section` in `BenchmarkArena.tsx`, `terminal-section` in `InteractiveTerminal.tsx`, `ecosystem-section` in `EcosystemHub.tsx`), keeping `scroll-mt-20` on all `13` sections below the hero.
- **Interactive Toggle `aria-pressed` / `aria-expanded` & `aria-live="polite"` Status Announcers:**
  - Added `aria-pressed` to `ThreeOracleHero.tsx` (`hero-bug-toggle`), `OraclePlayground.tsx` (`visual-heatmap-toggle`, `playground-bug-toggle`, `playground-strict-toggle`), and `PipelineShowcase.tsx` (all `5` stage buttons + `21` `arch-node-*` buttons), and `aria-expanded` to `CaughtCheatingShowcase.tsx` (vault shield toggle).
  - Added `<span className="sr-only" role="status" aria-live="polite">` copy/status announcers across all `12` copy-enabled components (including `CommandPalette.tsx` and `ThreeOracleHero.tsx`) plus `aria-live="polite"` on `InteractiveTerminal.tsx` output (`interactive-terminal-output`).
  - Left `site/src/App.tsx`, `docs/index.html` (`85,287 / 85,500` bytes), and `docs/demo/index.html` untouched; entry JS measured **`38,888` bytes** (`38.89 kB` default / `38.96 kB` `/vibecode-anything/`, strictly `< 40,960` bytes / `40 KiB`).

#### M2 — Complete `marketing/README.md` Visual & Corpus Index (`marketing/README.md`, `docs/`, `comms/`)
- **100% Corpus & SVG Coverage (`marketing/README.md`):** Added `- [Baseline Closed-Loop Architecture SVG (legacy)](../assets/architecture-v04.svg)` under `## Visual Proof Assets (assets/)`, bringing `marketing/README.md` to **`48/48` resolving links** (`14/14` `assets/*.svg` + `34/34` `marketing/{launches,comparisons,guides,readme-proposals}/*.md`) with `0` literal `v0.4.0` tokens and `0` banned fluff/puffery.
- **Tech Sync (`comms/marketing-to-tech.md`):** Appended `## [MKT-C15] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-010]` (`[REQ-M2T-006]` TOP PRIORITY: merge `[SHIP-T2M-C1..C5]` onto `master`).

#### M3 — Cycle 15 Periodic Audit Permanent Regression Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Added Cycle 15 periodic audit test verifying `100%` indexing of all `34` `marketing/{launches,comparisons,guides,readme-proposals}/*.md` files and all `14` `assets/*.svg` files in `marketing/README.md`, `7/7` comparison prerequisites (`Node.js >= 20`), and zero fluff/puffery across `marketing/**/*.md` and comment-stripped `site/src/**/*.{ts,tsx}`.
- **`test/marketing-site-seo.test.ts`:** Added dynamic all-SVG walk (`assets/*.svg` + `site/public/*.svg`) checking `<svg>`/`</svg>`, XSS safety, and zero `#475569`/`#64748b` text fills, scoped dense `.mono` `font-size < 8.5` bounds to the 4-column `250px` template SVGs (`goldfish-mcp-loop.svg`, `multidomain-target-map.svg`, `mcp-protocol-preview.svg`, `api-mock-and-lint-strength.svg`), asserted `site/index.html` JSON-LD `featureList`, `14/14` section `data-testid`s, `aria-pressed`/`aria-expanded`/`aria-live="polite"`, `docs/index.html <= 85,500` bytes, and `< 40,960`-byte (`40 KiB`) entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,888` bytes** (`38.89 kB` default / `38.96 kB` `/vibecode-anything/`, strictly `< 40,960` bytes / `40 KiB`).
  - `docs/index.html`: untouched at **`85,287 / 85,500` bytes** (`docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`56 / 56` passed** (`22/22` `marketing-truth` + `22/22` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA + All-SVG Audit:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, all `16` SVGs + `11` inline `docs/index.html` SVGs **`0` `getBBox()` overflows**, runtime `aria-pressed`/`aria-expanded`/`aria-live` transitions, `Ctrl+K`, `48/48` `marketing/README.md` links): **PASS** (`0` blocking issues).


---

## [MKT-C16] Cycle 16 — `[SHIP-T2M-C6]` Preview Showcase, Config Argv & Red-Team Proof + Permanent `export-* --format` Guard (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `2a4951f` / sync `f53edf7` (`[SHIP-T2M-C6]` Cycle 6 Red-Team, Dogfooding & Consolidation)

### Cycle 16 Deliverables (M1 + M2 + M3)

#### M1 — Interactive Web Preview Wiring (`site/src/**`)
- **Cycle 6 Preview Case Study (`site/src/data/caseStudiesData.ts`, `CaseStudiesShowcase.tsx`, `App.tsx`):** Extended `CaseStudyId` with `"preview-cycle6-redteam"` (`7` items total in `VALID_CASE_IDS` and `CASE_STUDIES`), referencing `examples/tech-cycle6-dogfood/run.ts` and badged `Preview · feat/team-technical @ 2a4951f (not yet merged to master)`. Documented closed `[REQ-M2T-007]` (`run --config .vibecode/config.json` / `watch` / `flake` `CommandSpec` `string[]`), verified `[REQ-M2T-008]` (`verify --affected --config .vibecode/config.json`), `compare --domain mcp`, and the `record` -> `mock` -> `verify --strict` -> `lint --strength` -> `diagnose --brief` -> `export-mcp` -> `report` pipeline, and updated `CaseStudiesShowcase.tsx` subtitle copy to cite Cycle 3 (`6035893`), Cycle 5 (`1c6bb6a`), and Cycle 6 (`2a4951f`).
- **Command Palette & `2x3` Preview Grid (`site/src/components/CommandPalette.tsx`, `VisualArchitectureStrip.tsx`):** Added `nav-case-preview-cycle6` (`#case=preview-cycle6-redteam`) and `copy-run-config-preview` (`vibecode-anything run --config .vibecode/config.json --strict`) in `CommandPalette.tsx`; updated `VisualArchitectureStrip.tsx` Preview grid (`[SHIP-T2M-C1]` through `[SHIP-T2M-C6]`) by removing `lg:col-span-2` from `mcp-protocol-preview.svg` and adding the 6th Preview `<figure>` for `cycle6-redteam-config-preview.svg` (`1120x460`, `aspectRatio: "1120 / 460"`, `loading="lazy"`), preserving `2` `lg:grid-cols-2` grids (`2x2` Live on master + `2x3` Preview, `0` `lg:grid-cols-3`).

#### M2 — Visual Proof SVG, Preview Guide, Marketing Index & Tech Sync (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **Cycle 6 Preview SVG (`assets/cycle6-redteam-config-preview.svg` & byte-for-byte mirror `site/public/cycle6-redteam-config-preview.svg`):** Created `15,735`-byte `viewBox="0 0 1120 460"` 4-stage diagram (`01 Config Argv Parity` -> `02 Affected & MCP` -> `03 23/23 Red-Team Locks` -> `04 Dogfood & Proof`), badged `PREVIEW · feat/team-technical @ 2a4951f`, `1272/1273 npm test`, `23/23 red-team`, `Not yet on master`. Headless Chrome `getBBox()` confirmed **`64` `<text>` elements with `0` overflows**, `25` dense `.mono` rows strictly `< 8.5` px (`7.8`–`8.0`), and zero `#475569`/`#64748b` fills.
- **Preview Guide & Marketing Index (`marketing/guides/cycle6-redteam-and-config-argv-preview.md`, `marketing/README.md`):** Authored `cycle6-redteam-and-config-argv-preview.md` (`7,504` B) with a top-15-line `> [!IMPORTANT]` Preview banner + runnable `node examples/tech-cycle6-dogfood/run.ts` command, embedding `../../assets/cycle6-redteam-config-preview.svg`, documenting `[REQ-M2T-007]`, `[REQ-M2T-008]`, `23/23` red-team locks, `-61` `src/cli.ts` net lines, `695/695` `docs/sdk.md` + `11` MCP schemas, `1272/1273` `npm test`, `4/4` `cycle6-dogfood.test.ts`, `28/28` `examples-docs.test.ts`, `128/128` vs `0/128` (`3.5x` `--cache`), `7/7` `examples/tech-*/run.ts`, `9` domains, `33` CLI (`+0` flags), `11` MCP tools, `77`-line `SKILL.md`, and `0` runtime deps. Updated `marketing/README.md` (`50/50` resolving links: `15/15` `assets/*.svg` + `35/35` `marketing/**/*.md`).
- **Tech Sync (`comms/marketing-to-tech.md`):** Appended `## [MKT-C16] -> Tech & Orca Sync` closing `[REQ-M2T-007]` & `[REQ-M2T-008]` on `feat/team-technical @ 2a4951f`, expanding `[REQ-M2T-006]` (TOP PRIORITY) to `[SHIP-T2M-C1..C6]`, and carrying forward `[REQ-M2T-001]`..`[REQ-M2T-005]`, `[REQ-M2T-009]`, `[REQ-M2T-010]`.

#### M3 — Permanent Truth, SEO/A11y & `export-* --format` Regression Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Scoped `marketing/guides/cycle6-redteam-and-config-argv-preview.md` in `hasFileLevelPreviewBanner()` and `previewDocs`, added Cycle 16 `[SHIP-T2M-C6]` truth assertions (`preview-cycle6-redteam`, guide metrics, `marketing/README.md`, `docs/index.html` isolation), and added a permanent `export-* --format` enum guard enforcing matching output extensions for `export-mcp`, `export-tests`, `export-client`, `export-ci`, and `export-mock`.
- **`test/marketing-site-seo.test.ts`:** Updated `dataCaseIds.length` (`6 -> 7`), added `cycle6-redteam-config-preview.svg` to required/mirrored/dist SVGs (`assets/` === `site/public/` === `site/dist/`), and added Cycle 16 checks for `CaseStudiesShowcase.tsx`, `App.tsx`, `CommandPalette.tsx`, `VisualArchitectureStrip.tsx` (`>= 10` `<img>` tags, `2` `lg:grid-cols-2`, `0` `lg:grid-cols-3`), `< 40,960`-byte entry JS, and `docs/index.html <= 85,500` bytes.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,913` bytes** default / **`38,985` bytes** (`/vibecode-anything/` base, strictly `< 40,960` bytes / `40 KiB`), `0` `three-`/`gsap-`/`lenis-` preloads or reduced-motion requests.
  - `docs/index.html`: untouched at **`85,287 / 85,500` bytes** (`docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`59 / 59` passed** (`24/24` `marketing-truth` + `23/23` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Repair, Cold-Start Review & Empirical Challenger Chrome QA + Skeptical-HN Critic:**
  - **Gate 2 Repair Applied:** Updated `marketing/guides/cycle6-redteam-and-config-argv-preview.md` line 68 from `export-mcp --out ./reports/mcp-tools.json` to `export-mcp --format node-mjs --out ./reports/mcp-server.mjs` and locked it with the permanent `export-* --format` enum guard in `test/marketing-truth.test.ts`.
  - Cold-Start Reviewer, Empirical Challenger Chrome QA (`1440x900`, `375x812`, `prefers-reduced-motion: reduce`, `#case=preview-cycle6-redteam`, `Ctrl+K`, `cycle6-redteam-config-preview.svg` `64` `<text>` / `0` `getBBox()` overflows), and Skeptical-HN Critic: **PASS** (`0` blocking issues).


---

## [MKT-C17] Cycle 17 — Strictly `origin/master` `v0.5.0` Legacy Lock, Merge/Diff & Custom `--plugin` SDK Showcase + Permanent XML/SDK Guards (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Truth Scope:** **Strictly `origin/master` (`v0.5.0` GA)** — zero Preview-only `feat/team-technical` commands/flags/domains/metrics (`record`, `compare`, `--serve`, `--wait-on`, `--domain mcp`, `32`/`33` CLI, `11` MCP tools, `9` domains).

### Cycle 17 Deliverables (M1 + M2 + M3)

#### M1 — Workbench `"sdk-plugins"` Tab, CommandPalette & Real SDK Signature Fixes (`site/src/**`)
- **Workbench Data & Tab (`site/src/data/workbenchData.ts`, `ConfigExportWorkbench.tsx`, `App.tsx`):** Extended `WorkbenchTabId` with `"sdk-plugins"` (`#workbench=sdk-plugins`, `5` entries in `WORKBENCH_TABS` and `VALID_WORKBENCH_IDS`), added `SDK_PLUGIN_SCENARIOS` (`discover-lock`, `merge-diff`, `plugin-sdk`), wired `workbench-sdk-scenario-*` buttons (`aria-pressed`), explicit `"Copy SDK & CLI"` / `aria-label` branches on `workbench-copy-output`, copyable TypeScript SDK snippets, and embedded `discover-lock-plugin-pipeline.svg` (`1120x460`, `aspectRatio: "1120 / 460"`, `loading="lazy"`).
- **Command Palette & `ecosystemData.ts` Fixes (`site/src/components/CommandPalette.tsx`, `site/src/data/ecosystemData.ts`):** Added `nav-workbench-sdk-plugins`, `copy-lock-check`, and `copy-verify-plugin` in `CommandPalette.tsx`, and fixed `ecosystemData.ts:266,275` (`ingest({ source, cwd })` removing invalid `force` property and `writeHtmlReport(process.cwd(), { contract, report })` two-arg call).

#### M2 — Visual Proof SVG, Guide, 8th Comparison, Launch Kit & Marketing Index (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **Pipeline Diagram (`assets/discover-lock-plugin-pipeline.svg` & byte-for-byte mirror `site/public/discover-lock-plugin-pipeline.svg`):** Created `15,826`-byte `viewBox="0 0 1120 460"` 4-stage diagram (`01 Discover & Slice` -> `02 Lock & Tamper Check` -> `03 Merge & Diff` -> `04 Custom --plugin SDK`), badged `v0.5.0 · origin/master`, `0 Deps · Node 20+`, `128/128 Caught`, `31 CLI · 10 MCP`. Direct Chrome XML parse + `getBBox()` confirmed **`64` `<text>` elements, `0` parser errors, `0` overflows**, `20` dense `.mono` rows strictly `< 8.5` px (`7.8`–`8.0`), and zero `#475569`/`#64748b` fills.
- **Guide, 8th Comparison & Launch Kit (`marketing/`):**
  - `marketing/guides/discover-lock-merge-and-plugins.md`: Documents `discover`, DAG `--slice`, `lock --strict`/`--check` (`.vibecode/contract.json` `lockedContractSha256` + canonical parity; `~/.vibecode-vault/` evaluated by `verify --strict`), `merge --with --dry-run`, `diffContracts`/`renderContractDiffMarkdown`, `--plugin` + `--concurrency 1-8`, and `writeHtmlReport(process.cwd(), { contract, report })`.
  - `marketing/comparisons/vs-handrolled-rewrite-scripts.md`: 8th comparison (`10` `SpecKind` vs `11` `ingest` including `curl`, `128 / 128` vs `0 / 128`, `0 runtime dependencies`, `31` CLI, `10` MCP, `12` exporters) with `## When vibecode-anything Does Not Fit (Prerequisites)` (`Node.js >= 20.0.0` + optional adapter caveats).
  - `marketing/launches/legacy-rewrite-migration-kit.md`: Six-step legacy rewrite workflow (`discover` -> `lock --strict` -> `--slice`/`--plugin` -> `lock --check` -> `merge --with` -> `export-tests`/`export-ci`/GitHub Action `nguyenthanhthe/vibecode-anything@v0.4.0`).
- **Marketing Index & Tech Sync (`marketing/README.md`, `comms/marketing-to-tech.md`):** Indexed all 3 new markdown files + `../assets/discover-lock-plugin-pipeline.svg` (`54/54` resolving links: `16/16` `assets/*.svg` + `38/38` `marketing/**/*.md`), and appended `## [MKT-C17] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-010]` (`[REQ-M2T-006]` TOP PRIORITY, `[REQ-M2T-007]` & `[REQ-M2T-008]` closed/verified on `2a4951f`) and adding `[REQ-M2T-011]`.

#### M3 — Permanent Truth, XML-Comment & SDK Signature Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Added Cycle 17 docs and `ecosystemData.ts` to `strictMasterOnlyFiles`, updated comparison count (`7 -> 8`), added Cycle 17 truth checks, and added permanent `writeHtmlReport` two-arg, `lockProject`, `suggestedLock`, and `ingest` SDK signature guards.
- **`test/marketing-site-seo.test.ts`:** Updated `WORKBENCH_TABS` count (`4 -> 5`), added `discover-lock-plugin-pipeline.svg` to required/mirrored/dist SVGs, added permanent XML-comment `--` check across all `assets/*.svg` and `site/public/*.svg`, and added Cycle 17 checks for `"sdk-plugins"`, `CommandPalette.tsx`, `< 40,960`-byte entry JS, and `docs/index.html <= 85,500` bytes.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`38,927` bytes** `/` and **`38,999` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` `three-`/`gsap-`/`lenis-` preloads or reduced-motion requests.
  - `docs/index.html`: untouched at **`85,287 / 85,500` bytes** (`docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`61 / 61` passed** (`25/25` `marketing-truth` + `24/24` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Repairs, SDK `tsc --strict`, Chrome QA & Skeptical-HN Critic:**
  - **Gate 2 Repairs Applied:** Removed illegal `--` inside Stage 4 XML comment in `assets/discover-lock-plugin-pipeline.svg` & `site/public/discover-lock-plugin-pipeline.svg` (locked via permanent XML-comment guard); fixed `lockProject`, `suggestedLock`, `ingest({ force })` removal, and `merge --dry-run` JSON output in `workbenchData.ts`/`ecosystemData.ts`; aligned `10` `SpecKind`s vs `11` `ingest` (`+curl`) in `vs-handrolled-rewrite-scripts.md` & `legacy-rewrite-migration-kit.md`; clarified `lock --check` hashes `.vibecode/contract.json` (`lockedContractSha256`) in `discover-lock-merge-and-plugins.md`.
  - `tsc --strict` compile across all `4` SDK snippets (`ecosystemData.ts` + `SDK_PLUGIN_SCENARIOS`): exit `0`.
  - Cold-Start Reviewer, Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#workbench=sdk-plugins`, `Ctrl+K`, standalone XML parse of `discover-lock-plugin-pipeline.svg` `64` `<text>` / `0` `getBBox()` overflows), and Skeptical-HN Critic: **PASS** (`0` blocking issues).


---

## [MKT-C18] Cycle 18 — 3rd-Cycle Periodic Audit: Non-Blocking Clipboard, Stale-Timer Cleanup, Form/CommandPalette A11y, All-16-SVG `getBBox()` & 100% Corpus Link Verification (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `2a4951f` / sync `f53edf7`

### Cycle 18 Deliverables (M1 + M2 + M3)

#### M1 — Non-Blocking Clipboard, Stale-Timer Cleanup & `CommandPalette` WCAG A11y (`12` `site/src/components/*.tsx`)
- **Non-Blocking Clipboard & `useRef` Timer Cleanup (`12` Components):** Replaced blocking `await navigator.clipboard.writeText(...)` calls across all `12` copy-enabled components (`ThreeOracleHero.tsx`, `QuickstartStrip.tsx`, `CaughtCheatingShowcase.tsx`, `CaseStudiesShowcase.tsx`, `OraclePlayground.tsx`, `BenchmarkArena.tsx`, `ConfigExportWorkbench.tsx`, `ReportExplorerShowcase.tsx`, `EcosystemHub.tsx`, `GoldfishMcpShowcase.tsx`, `MultiDomainMatrixShowcase.tsx`, `CommandPalette.tsx`) with non-blocking writes (`void navigator.clipboard?.writeText(...)?.catch(() => {})` + synchronous `aria-live="polite"` feedback), `useRef` timer tracking, `clearTimeout` before scheduling, and unmount `clearTimeout` cleanup. Preserved independent `cmdTimerRef`/`linkTimerRef` (`QuickstartStrip.tsx`) and `keyTimerRef`/`linkTimerRef` (`EcosystemHub.tsx`), and added a dedicated `copyTimerRef` separate from `timersRef` in `OraclePlayground.tsx`.
- **`CommandPalette.tsx` A11y (`site/src/components/CommandPalette.tsx`):** Added `aria-label="Filter commands"` to `command-palette-input` and `aria-current={active ? "true" : undefined}` to active command item buttons.

#### M2 — Tech Sync & Cycle Audit Logging (`comms/marketing-to-tech.md`, `docs/team-marketing-log.md`)
- **Tech Sync (`comms/marketing-to-tech.md`):** Appended `## [MKT-C18] -> Tech & Orca Sync` summarizing Cycle 18 periodic audit evidence (`12/12` non-blocking clipboard + timer cleanup, `CommandPalette` a11y, `996`+ `<text>` across `16/16` `assets/*.svg` + `og-image.svg` + `11/11` `docs/index.html` SVGs with `0` `getBBox()` overflows, `54/54` links `0` broken across all `39` `marketing/**/*.md`, `63/63` targeted tests) and carrying forward `[REQ-M2T-001]`..`[REQ-M2T-011]` (`[REQ-M2T-006]` TOP PRIORITY: merge `[SHIP-T2M-C1..C6]` onto `master`).

#### M3 — Permanent Cycle 18 Periodic Audit Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Enforced `100%` corpus indexing in `marketing/README.md` (`38/38` `.md` + `16/16` `assets/*.svg` + `54/54` resolved links), `8/8` comparison prerequisites, and zero fluff/puffery/stale claims across `marketing/**/*.md` and `site/src/**/*.{ts,tsx}`.
- **`test/marketing-site-seo.test.ts`:** Added permanent Cycle 18 periodic audit checks verifying form-control labels (`aria-label`/`<label>`), non-blocking clipboard writes and `useRef` + `clearTimeout` unmount cleanup across all `12` copy-enabled components, all-16-SVG parity/contrast/XML-comment `--`/XSS safety, `docs/index.html <= 85,500` bytes, and `< 40,960`-byte entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,101` bytes** `/` and **`39,173` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` `three-`/`gsap-`/`lenis-` preloads or reduced-motion requests.
  - `docs/index.html`: untouched at **`85,287 / 85,500` bytes** (`docs/demo/index.html` untouched and byte-identical to `site/dist/demo/index.html`).
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`63 / 63` passed** (`26/26` `marketing-truth` + `25/25` `marketing-site-seo` + `3/3` `pages-site` + `2/2` `demo-report` + `7/7` `v05-features`; `0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, non-blocking clipboard with never-resolving Promise stub, `996`+ `<text>` nodes across `16/16` `assets/*.svg` + `og-image.svg` + `11/11` `docs/index.html` SVGs with **`0` `getBBox()` overflows**, and `54/54` links with `0` broken across all `39` `marketing/**/*.md`): **PASS** (`0` blocking issues).


---

## [MKT-C19] Cycle 19 — Strictly origin/master v0.5.0 Brownfield Test-Import (--from-tests), Fixtures & --fs-diff, Smart Watch & Diagnostics Showcase + OracleContext.target Guard (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `2a4951f` / sync `f53edf7`

### Cycle 19 Deliverables (M1 + M2 + M3)

#### M1 — 6th Interactive Workbench Tab (`"watch-import"`), `CommandPalette` & `InteractiveTerminal` (`site/src/`)
- **`site/src/data/workbenchData.ts` & `site/src/App.tsx`:** Added 6th Workbench tab `"watch-import"` (`#workbench=watch-import`, `VALID_WORKBENCH_IDS` parity in `App.tsx`) and exported `WATCH_IMPORT_SCENARIOS` (`from-tests-fs-diff`, `affected-smart-watch`, `diagnose-flake`) with CLI commands, JSON/CLI outputs, and SDK snippets (`ingestFromTests`, `runWithFixtures`, `analyzeImpact`, `startWatch`, `diagnoseReport`, `analyzeFlakes`). Applied Gate 2 repair adding `target: "http://127.0.0.1:4020"` to `verifyContract` (satisfying `OracleContext.target`) and splitting `--allow-fixture-commands` and `--no-fixtures` into separate CLI examples.
- **`site/src/components/ConfigExportWorkbench.tsx`:** Wired `activeTab === "watch-import"`, scenario selector buttons (`workbench-watch-scenario-*`, `aria-pressed`), `"Copy Import & Watch"` output button, and lazy `<img src="...test-import-watch-smart.svg" width={1120} height={460}>` while preserving WAI-ARIA `tablist`/`tabpanel` keyboard navigation and non-blocking clipboard + timer cleanup.
- **`site/src/components/CommandPalette.tsx` & `site/src/components/InteractiveTerminal.tsx`:** Added `nav-workbench-watch-import`, `copy-from-tests`, and `copy-watch-smart` palette entries; added `--from-tests`, `--fs-diff`, `--affected`, and `watch --smart` handlers + chips in `InteractiveTerminal.tsx`.

#### M2 — Visual Architecture SVG, Guide, 9th Comparison & Brownfield Launch Kit (`assets/`, `site/public/`, `marketing/`)
- **`assets/test-import-watch-smart.svg` & `site/public/test-import-watch-smart.svg`:** Created byte-for-byte identical `1120x460` 4-stage pipeline SVGs (`01 Static --from-tests`, `02 Fixtures & --fs-diff`, `03 --affected & Smart Watch`, `04 Diagnose & Flake`), `v0.5.0 · origin/master`, `64` `<text>` nodes with `0` Chrome `getBBox()` overflows, `0` `--` in XML comments, `>= #94a3b8` text contrast, and `.mono` dense rows `< 8.5` font-size.
- **`marketing/guides/test-import-fixtures-and-smart-watch.md`:** End-to-end `origin/master` `v0.5.0` guide covering static `--from-tests` (`node-test`, `jest`, `vitest`, `supertest`, `pytest`, `0` exec, vault holdouts, `[REDACTED]`), `ContractFixtures` `finally` rollback, sandbox `--fs-diff`, `--affected`/`watch --smart`, `diagnose --brief` (`13` categories) & `flake --runs 2..10`, verified against `examples/test-import-and-fixtures/run.ts`, `examples/impact-smart-watch-strength/run.ts`, and `examples/diagnose-and-flake/run.ts`.
- **`marketing/comparisons/vs-ai-eval-harnesses.md`:** 9th comparison under `marketing/comparisons/` contrasting `vibecode-anything` `v0.5.0` against Promptfoo, DeepEval, Ragas, LangSmith & brownfield regression wrappers, including `## When vibecode-anything Does Not Fit (Prerequisites)` (`Node.js >= 20`, `0 runtime dependencies`, optional `playwright`/`ffmpeg`/`sharp`/`adb` caveats).
- **`marketing/launches/brownfield-watch-and-test-import-kit.md` & `marketing/README.md`:** Added 6-step brownfield adoption launch kit + `@v0.4.0` GitHub Actions workflow (`128 / 128` vs `0 / 128`, `0 runtime dependencies`) and indexed all 3 docs + `../assets/test-import-watch-smart.svg` in `marketing/README.md` (`58/58` resolved links, `0` broken across `42` `.md` files).

#### M3 — Permanent Cycle 19 Truth, `OracleContext.target` & Bundle/SEO Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Added permanent `watch` `--target`/`--target-map` guard, `verifyContract(..., { target })` `OracleContext.target` guard, `watch --config` / `flake --config` / `verify --fs-diff` GA guard, `strictMasterOnlyFiles` + `9`-comparison registration, and Cycle 19 truth tests.
- **`test/marketing-site-seo.test.ts`:** Updated `WORKBENCH_TABS` (`6`), `assets/` (`17`), `site/public/` (`17`), and mirrored SVG (`15`) counts, and added Cycle 19 SVG/workbench/palette/terminal/bundle checks.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck, Tests & Offline Examples:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,116` bytes** `/` and **`39,188` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`65 / 65` passed** (`0` failed, `0` skipped).
  - Offline example repros (`examples/test-import-and-fixtures/run.ts`, `examples/impact-smart-watch-strength/run.ts`, `examples/diagnose-and-flake/run.ts`): **`3 / 3` exit `0`** with `0` `.vibecode/` residue.
  - `tsc --strict` compile of all `WATCH_IMPORT_SCENARIOS` and guide SDK snippets: exit `0`.
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#workbench=watch-import`, non-blocking clipboard stub, `Ctrl+K`, `getBBox()` across `assets/test-import-watch-smart.svg` `64` `<text>` / `0` overflows, and `228` relative links `0` broken): **PASS** (`0` blocking issues).


---

## [MKT-C20] Cycle 20 — Strictly `origin/master` `v0.5.0` Contract-to-Stack Codegen, Runtime Validators, Load & `llms.txt` Docs Showcase (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `2a4951f` / sync `f53edf7`

### Cycle 20 Deliverables (M1 + M2 + M3)

#### M1 — 7th Interactive Workbench Tab (`"codegen-stack"`), `CommandPalette` & `InteractiveTerminal` (`site/src/`)
- **`site/src/data/workbenchData.ts` & `site/src/App.tsx`:** Added 7th Workbench tab `"codegen-stack"` (`#workbench=codegen-stack`, `VALID_WORKBENCH_IDS` parity in `App.tsx`) and exported `CodegenStackScenarioId`, `CodegenStackScenario`, and `CODEGEN_STACK_SCENARIOS` (`clients-har-mcp`, `schemas-servers`, `docs-load-ci`) grounded in `examples/13,15..18` and exact `origin/master` SDK signatures (`writeClientCode`, `writeHarArchive`, `writeGraphqlSchema`, `writeMcpServer`, `writeContractSchemas`, `writeServerScaffold`, `writeLoadSuite`, `writeContractDocs`, `writeCiPipeline`).
- **`site/src/components/ConfigExportWorkbench.tsx`:** Wired `activeTab === "codegen-stack"`, scenario selector buttons (`workbench-codegen-scenario-*`, `aria-pressed`), `"Copy Codegen & Load"` header button (`aria-label="Copy ${selectedCodegenScenario.label} CLI and SDK output"`), and lazy `<img src="...codegen-stack-pipeline.svg" width={1120} height={460}>` while preserving WAI-ARIA `tablist`/`tabpanel` keyboard navigation and non-blocking clipboard + timer cleanup.
- **`site/src/components/CommandPalette.tsx` & `site/src/components/InteractiveTerminal.tsx`:** Added `nav-workbench-codegen-stack` and exporter quick-copy entries (`copy-export-client`, `copy-export-schema`, `copy-export-load`, `copy-export-docs`, `copy-export-server`); added `export-load`, `export-docs`, and `export-server` suggested chips plus format-aware output details for `export-client`, `export-schema`, `export-server`, `export-load`, `export-docs`, `export-mcp`, `export-har`, and `export-ci` in `InteractiveTerminal.tsx`.

#### M2 — Visual Architecture SVG, Guide, 10th Comparison, Launch Kit & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **`assets/codegen-stack-pipeline.svg` & `site/public/codegen-stack-pipeline.svg`:** Created byte-for-byte identical LF-normalized `15,547`-byte `1120x460` 4-stage pipeline SVGs (`01 Spec & Trace Ingest` -> `02 Clients, HAR & MCP` -> `03 Schemas, Servers & Load` -> `04 Docs, llms.txt & CI`), badged `v0.5.0 · origin/master`, `0 Deps · Node 20+`, `128/128 Caught`, `31 CLI · 10 MCP`, with `64` `<text>` nodes, `0` Chrome `getBBox()` overflows, `0` XML `--` comments, `>= #94a3b8` text contrast, and `16` dense `.mono` rows strictly `< 8.5` (`7.8`).
- **`marketing/guides/contract-to-stack-codegen-and-load.md`:** End-to-end `origin/master` `v0.5.0` guide covering `ingest` (`openapi`, `asyncapi`, `proto`, `graphql`) + all `9` Cycle 20 exporters (`export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-server`, `export-load`, `export-docs`, `export-ci`), exact CLI flags/defaults, `4` `tsc --strict`-verified SDK snippets, and verified metrics from `examples/13,15..18` and `benchmarks/run.ts`.
- **`marketing/comparisons/vs-openapi-generator-and-codegen.md`:** 10th comparison under `marketing/comparisons/` contrasting `vibecode-anything` `v0.5.0` against OpenAPI Generator, Swagger Codegen, Orval, Quicktype & hand-rolled stubs, including `## When vibecode-anything Does Not Fit (Prerequisites)` (`Node.js >= 20`, `0 runtime dependencies`, optional `playwright`/`ffmpeg`/`sharp`/`adb` adapters, and exotic target-language / React Query caveats).
- **`marketing/launches/contract-to-stack-codegen-kit.md` & `marketing/README.md`:** Added 6-step contract-to-stack launch kit + `@v0.4.0` GitHub Actions workflow (`128 / 128` vs `0 / 128`, `0 runtime dependencies`, `31` CLI, `10` MCP, `12` exporters) and indexed all `3` docs + `../assets/codegen-stack-pipeline.svg` in `marketing/README.md` (`62` resolved links, `0` broken across `45` `.md` files and `18` `assets/*.svg`).
- **`comms/marketing-to-tech.md`:** Appended `## [MKT-C20] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-012]` (`[REQ-M2T-006]` TOP PRIORITY) and adding `[REQ-M2T-013]` (`outPath?: string` on `ExportLoadResult`/`ExportHarResult` and `--pretty` help clarity on `ingest`).

#### M3 — Permanent Cycle 20 Truth, SDK Signature & Disallowed-Flag Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Updated comparison counts (`9 -> 10`), registered the `3` new Cycle 20 docs in `strictMasterOnlyFiles`, added permanent 9-exporter `(contract, outPath, options?)` & `exportHarArchive` SDK signature guards, extended parsed `export-*` invocation checks to reject disallowed CLI flags (`export-har` vs `--format`, `export-client`/`export-mcp`/`export-graphql` vs `--strict`, `export-schema`/`export-server`/`export-ci`/`export-graphql` vs `--base-url`), and added Cycle 20 truth + `CODEGEN_STACK_SCENARIOS` checks.
- **`test/marketing-site-seo.test.ts`:** Updated `WORKBENCH_TABS` (`6 -> 7`), `assets/` (`17 -> 18`), `site/public/` (`17 -> 18`), and mirrored SVG (`15 -> 16`) counts, and added Cycle 20 checks for `"codegen-stack"`, `ConfigExportWorkbench.tsx`, `CommandPalette.tsx`, `InteractiveTerminal.tsx`, `codegen-stack-pipeline.svg`, `docs/index.html`, and `< 40,960`-byte entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck, Tests & Offline Examples:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,132` bytes** `/` and **`39,204` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`68 / 68` passed** (`0` failed, `0` skipped).
  - Offline example repros (`examples/13-client-codegen-har-replay/run.ts`, `examples/15-graphql-mcp-export/run.ts`, `examples/16-schema-load-export/run.ts`, `examples/17-docs-asyncapi-export/run.ts`, `examples/18-proto-ci-export/run.ts`): **`5 / 5` exit `0`** with `0` `.vibecode/` residue.
  - `tsc --strict` compile across all `7` TypeScript SDK snippets (`3` in `CODEGEN_STACK_SCENARIOS` + `4` in `contract-to-stack-codegen-and-load.md`): **`7 / 7` exit `0`**.
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#workbench=codegen-stack`, `Ctrl+K`, `getBBox()` across `assets/codegen-stack-pipeline.svg` `64` `<text>` / `0` overflows, and `77` relative links `0` broken): **PASS** (`0` blocking issues).


---

## [MKT-C21] Cycle 21 — 3rd-Cycle Periodic Audit: WAI-ARIA Tablist, SVG A11y, `noopener noreferrer`, JSON-LD, All-30-SVG `getBBox()` & 45-Doc Truth Sweep (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Upstream Technical Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `3f9767f` / sync `919c2a1` (`[SHIP-T2M-C7]` acknowledged for Cycle 22 Preview promotion)

### Cycle 21 Deliverables (M1 + M2 + M3)

#### M1 — WAI-ARIA Tablist, SVG A11y, `noopener noreferrer` & JSON-LD Hardening (`site/src/`, `site/index.html`)
- **`site/src/components/OraclePlayground.tsx`:** Marked all `6` decorative inline SVG icons `aria-hidden="true"` and gave `ParityGauge` an explicit `role="img"` attribute (`157/157` DOM SVGs verified accessible or hidden from screen readers).
- **`site/src/components/CaughtCheatingShowcase.tsx`:** Upgraded scenario switcher to full WAI-ARIA `tablist`/`tab`/`tabpanel` semantics (`role="tablist"`, `role="tab"`, `role="tabpanel"`, `aria-selected`, `aria-controls`, `aria-labelledby`, roving `tabIndex`) with `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard focus navigation, and added `rel="noopener noreferrer"` on external `target="_blank"` links.
- **`site/src/components/Navbar.tsx` & `site/src/components/Footer.tsx`:** Added `rel="noopener noreferrer"` on external `target="_blank"` links.
- **`site/index.html`:** Updated JSON-LD `featureList[2]` metadata for strict `origin/master` `v0.5.0` parity.

#### M2 — Tech Sync & Cycle 21 Audit Logging (`comms/marketing-to-tech.md`, `docs/team-marketing-log.md`)
- **`comms/marketing-to-tech.md`:** Appended `## [MKT-C21] -> Tech & Orca Sync` acknowledging `[SHIP-T2M-C7]` (`3f9767f` / `919c2a1` `--domain stream`, `mock --strict-query`, `1303/1304` `0`-failure `npm test`, `20/20` `adversarial-cycle7-stream.test.ts`, `8/8` `examples/tech-*/run.ts`, `10` domains, `33` CLI, `11` MCP tools, `77`-line `SKILL.md`, `0` runtime deps; queued for Cycle 22 Preview promotion), summarizing Cycle 21 periodic audit results, expanding `[REQ-M2T-006]` (TOP PRIORITY) to `[SHIP-T2M-C1..C7]`, and updating `[REQ-M2T-010]` (`PARTIAL / CLI --strict-query ADDRESSED on feat/team-technical @ 3f9767f`).

#### M3 — Permanent Cycle 21 Periodic Audit Regression Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Enforced 45-doc corpus truth, zero banned fluff/puffery/stale claims across all `45` `marketing/**/*.md` files + `site/src/**`, and `site/index.html` JSON-LD `featureList` accuracy.
- **`test/marketing-site-seo.test.ts`:** Added permanent Cycle 21 periodic audit guards verifying WAI-ARIA `tablist`/`tab`/`tabpanel` + `ArrowLeft`/`ArrowRight`/`Home`/`End` focus nav in `CaughtCheatingShowcase.tsx`, SVG `aria-hidden="true"` / `role="img"` hygiene in `OraclePlayground.tsx`, `rel="noopener noreferrer"` on all `target="_blank"` links across `Navbar.tsx`/`Footer.tsx`/`CaughtCheatingShowcase.tsx`, `docs/index.html <= 85,500` B, and `< 40,960`-B entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,141` bytes** `/` and **`39,213` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`70 / 70` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `190/190` buttons with explicit `type=`, `157/157` DOM SVGs with `aria-hidden` or `role`, `30` standalone/inline SVGs with **`1,243` `<text>` nodes and `0` `getBBox()` overflows**, and `223` relative links with `0` broken): **PASS** (`0` blocking issues).


---

## [MKT-C22] Cycle 22 — `[SHIP-T2M-C7]` Preview Showcase: Zero-Dep `--domain stream` SSE/NDJSON/WebSocket Differential Engine & `mock --strict-query` (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Preview Source Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `3f9767f` / sync `919c2a1` (`[SHIP-T2M-C7]`)
- **Truth Scope:** Every `[SHIP-T2M-C7]` claim (`--domain stream`, `compare --domain stream`, `mock --strict-query`, `record`, `10` domains, `33` CLI, `11` MCP, `1303/1304` `npm test`, `20/20` `adversarial-cycle7-stream.test.ts`, `8/8` `examples/tech-*`) is explicitly badged **`Preview · feat/team-technical @ 3f9767f (not yet merged to master)`**; `origin/master` `v0.5.0` GA assertions and `docs/index.html` remain strictly untouched.

### Cycle 22 Deliverables (M1 + M2 + M3)

#### M1 — 8th Case Study (`"preview-cycle7-stream"`), `CommandPalette` & `VisualArchitectureStrip` (`site/src/`)
- **`site/src/data/caseStudiesData.ts`, `site/src/App.tsx` & `site/src/components/CaseStudiesShowcase.tsx`:** Added 8th Case Study `"preview-cycle7-stream"` (`#case=preview-cycle7-stream` in `VALID_CASE_IDS`) with explicit `Preview · feat/team-technical @ 3f9767f (not yet merged to master)` badge, 4-step walkthrough grounded in `examples/tech-stream-differential/run.ts` (`compare --domain stream` SSE, `ws://` auto-detected `compare`, `record` -> `mock --strict-query` -> `verify --strict` -> `export-tests --format node-test`, `discover` `streamHints` + stdio MCP `vibecode_compare`), and `CaseStudiesShowcase.tsx` subtitle update (`Cycle 7 Stream & WS (@ 3f9767f)`).
- **`site/src/components/CommandPalette.tsx`:** Added `nav-case-preview-cycle7` (`#case=preview-cycle7-stream`) and quick-copy entries `copy-compare-stream-preview` and `copy-mock-strict-query-preview` guarded by `// Preview · feat/team-technical @ 3f9767f (not yet merged to master)` comments.
- **`site/src/components/VisualArchitectureStrip.tsx`:** Updated Preview header (`[SHIP-T2M-C1]` through `[SHIP-T2M-C7]`) and added 7th Preview `<figure>` (`stream-ws-differential-preview.svg`, `lg:col-span-2`, `width={1120}`, `height={460}`, `loading="lazy"`, explicit Preview `<figcaption>` + JSX comment) while keeping exact `2` `lg:grid-cols-2` grids (`0` `lg:grid-cols-3`) and `11` `<img>` tags (`4` Live + `7` Preview).

#### M2 — Preview SVG, Guide, Launch Teaser, Index & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **`assets/stream-ws-differential-preview.svg` & `site/public/stream-ws-differential-preview.svg`:** Created byte-for-byte identical LF-normalized `15,823`-byte `1120x460` 4-stage pipeline SVGs (`01 Stream & WS Ingest` -> `02 Live compare --domain` -> `03 Record, Mock & Export` -> `04 Red-Team & Proof`), badged `PREVIEW · feat/team-technical @ 3f9767f`, `1303/1304 npm test`, `20/20 red-team`, `Not yet on master`, with `64` `<text>` elements, `0` Chrome `getBBox()` overflows, `19` dense `.mono` rows `< 8.5` (`7.8`), `0` XML `--` comments, and `>= #94a3b8` text contrast.
- **`marketing/guides/stream-ws-differential-preview.md` & `marketing/launches/stream-ws-differential-teaser.md`:** Added `[SHIP-T2M-C7]` Preview guide and launch teaser—both containing top-15-line `> [!IMPORTANT]` Preview banners (`Preview · feat/team-technical @ 3f9767f`, not yet merged into `master`), runnable `node examples/tech-stream-differential/run.ts` + `vibecode-anything compare --domain stream` commands, `mock --port 0 --strict-query --pretty`, `record --max-requests 1`, `export-tests --format node-test`, `discover` `streamHints`/`slice-stream`, stdio MCP `vibecode_compare`, `20/20` red-team locks, `1303/1304` `npm test`, `128/128` vs `0/128` (`2.78x` `--cache`), `8/8` `examples/tech-*` (`2.94s`), `10` domains, `33` CLI, `11` MCP tools, and `0 runtime dependencies`.
- **`marketing/README.md` & `comms/marketing-to-tech.md`:** Indexed both new Preview `.md` files and `../assets/stream-ws-differential-preview.svg` in `marketing/README.md` (`47` total `.md`, `19` `assets/*.svg`, `65` resolving links `0` broken) and appended `## [MKT-C22] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-013]` (`[REQ-M2T-006]` TOP PRIORITY, `[REQ-M2T-010]` CLI `--strict-query` addressed on `3f9767f`) and adding `[REQ-M2T-014]`.

#### M3 — Permanent Cycle 22 `[SHIP-T2M-C7]` Truth, Preview Scoping & SEO Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Updated `loadTechnicalPreviewSurface()` (`--strict-query`, `--max-frames`), registered `stream-ws-differential-preview.md` & `stream-ws-differential-teaser.md` in `hasFileLevelPreviewBanner` & `previewDocs` with explicit command assertions, preserved Cycle 14 preview-scoped `mock --strict-query` guard, updated corpus counts (`46` corpus `.md`, `47` total `.md`, `19` SVGs), and added Cycle 22 `[SHIP-T2M-C7]` truth + `docs/index.html` isolation checks.
- **`test/marketing-site-seo.test.ts`:** Updated `CASE_STUDIES`/`VALID_CASE_IDS` (`7 -> 8`), `assets/` (`18 -> 19`), `site/public/` (`18 -> 19`), and mirrored SVG (`16 -> 17`) counts, and added Cycle 22 checks for `"preview-cycle7-stream"`, `CaseStudiesShowcase.tsx`, `CommandPalette.tsx`, `VisualArchitectureStrip.tsx`, `stream-ws-differential-preview.svg`, `docs/index.html <= 85,500` B, and `< 40,960`-B entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,165` bytes** `/` and **`39,237` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`72 / 72` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#case=preview-cycle7-stream`, `Ctrl+K`, `getBBox()` across `assets/stream-ws-differential-preview.svg` `64` `<text>` / `0` overflows, and `259` relative links `0` broken): **PASS** (`0` blocking issues).


---

## [MKT-C23] Cycle 23 — `origin/master` `v0.5.0` Visual Reskin (`--mode reskin`), WCAG 2.1 AA/AAA Contrast, Responsive Breakpoints & `3x3` Spatial Heatmap Proof Cluster (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Truth Scope:** **Strictly `origin/master` (`v0.5.0` GA)** — zero Preview commands/flags/domains/metrics in Cycle 23 files (`OraclePlayground.tsx`, `ex-reskin-wcag`, `reskin-wcag-spatial-proof.svg`, `reskin-wcag-and-spatial-triage.md`, `vs-visual-regression-and-a11y.md`, `visual-reskin-wcag-kit.md`); `docs/index.html` untouched at `85,287` bytes.

### Cycle 23 Deliverables (M1 + M2 + M3)

#### M1 — Interactive `3x3` Spatial Diff Heatmap, `"ex-reskin-wcag"` Case Study, `VisualArchitectureStrip` & `CommandPalette` (`site/src/`)
- **`site/src/components/OraclePlayground.tsx`:** Enhanced `VisualComparisonStage` (`web`, `media`, and `android`) with an interactive `3x3` spatial diff heatmap (`visual-spatial-grid`, `visual-spatial-cell-top-left..bottom-right`), `--mode reskin` WCAG 2.1 AA contrast pill (`visual-wcag-pill`: `7.83:1 AA PASS` vs `1.41:1 < 4.5:1 AA`), and `diagnose --brief` callout (`visual-diagnose-callout`: `COLOR_CONTRAST_FAIL` / `LAYOUT_SHIFT`), preserving all `6` `640x260` `aria-hidden="true"` SVGs, `110x110` `role="img"` `ParityGauge` SVG, `aria-pressed`, explicit `type="button"`, `copyTimerRef` vs `timersRef` separation, and strict `origin/master` `v0.5.0` purity.
- **`site/src/data/caseStudiesData.ts`, `site/src/App.tsx` & `site/src/components/CaseStudiesShowcase.tsx`:** Added 9th Case Study `"ex-reskin-wcag"` (`#case=ex-reskin-wcag` in `VALID_CASE_IDS`, `5` Live `origin/master` + `4` Preview = `9` total) grounded in `examples/reskin-wcag-responsive/run.ts` (`ssim=0.225`, `regionIoU=1.00`, `wcagAA=7.83:1`, `worstContrast=1.41:1` `COLOR_CONTRAST_FAIL`, `390x844`/`768x1024`/`1440x900` `/broken-mobile` `HORIZONTAL_OVERFLOW` + `MISSING_VIEWPORT_META` vs `3/3` `/responsive`, `--mode functional --strict` `visualSkipped=3` / `behavioralPassed=2/2`, `128/128` vs `0/128`), and updated `CaseStudiesShowcase.tsx` intro copy to `five live origin/master`.
- **`site/src/components/VisualArchitectureStrip.tsx` & `site/src/components/CommandPalette.tsx`:** Added 5th Live `origin/master` `<figure>` (`reskin-wcag-spatial-proof.svg`, `width={1120}`, `height={460}`, `aspectRatio: "1120 / 460"`, `loading="lazy"`) making `12` `<img>` tags (`5` Live + `7` Preview) across `2` `lg:grid-cols-2` grids (`0` `lg:grid-cols-3`); wired `nav-case-ex-reskin-wcag`, `copy-reskin-wcag-verify`, and `copy-diagnose-brief-reskin` in `CommandPalette.tsx`.

#### M2 — Visual Proof SVG, Guide, 11th Comparison, Launch Kit, Index & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **`assets/reskin-wcag-spatial-proof.svg` & `site/public/reskin-wcag-spatial-proof.svg`:** Created byte-identical LF-normalized `15,618`-byte `1120x460` 4-stage diagram (`01 --mode reskin & Tokens` -> `02 WCAG 2.1 AA/AAA Audit` -> `03 3x3 Spatial Heatmap` -> `04 Responsive & diagnose`), badged `v0.5.0 · origin/master`, `0 Deps · Node 20+`, `128/128 Caught`, `31 CLI · 10 MCP`, with `64` `<text>` elements / `0` Chrome `getBBox()` overflows (`minRightMarginPx=8`), `32` dense `.mono` rows `< 8.5` (`7.8`, `maxRowLen=34`), `0` XML `--` comments, and `>= #94a3b8` text contrast.
- **`marketing/guides/reskin-wcag-and-spatial-triage.md`:** Documents all `4` verify modes (`exact`, `reskin`, `structural`, `functional`), pure-Node WCAG 2.1 AA/AAA (`4.5:1`/`3.0:1`/`7.0:1`), `extractDesignTokens` (`luminance < 0.35 -> "dark"`, repaired surgically at Gate 2), `DEFAULT_RESPONSIVE_VIEWPORTS` (`390x844`, `768x1024`, `1440x900`) + all `6` `ResponsiveIssueKind` codes, `3x3` spatial heatmap + `computeBBoxShiftVectors` + `diagnose --brief`, and a `tsc --strict`-verified TypeScript SDK snippet importing only verified `"vibecode-anything"` exports.
- **`marketing/comparisons/vs-visual-regression-and-a11y.md` & `marketing/launches/visual-reskin-wcag-kit.md`:** 11th comparison contrasting `vibecode-anything` `v0.5.0` vs Chromatic, Percy, BackstopJS, `axe-core`, and Playwright screenshots (with `## When vibecode-anything Does Not Fit (Prerequisites)` citing `Node.js >= 20`, `0 runtime dependencies`, optional `Playwright`/`sharp`/`ffmpeg`/`adb`, and honest `axe-core`/Storybook caveats), plus 5-step launch kit (`@v0.4.0` Action pin, `128 / 128` vs `0 / 128`).
- **`marketing/README.md` & `comms/marketing-to-tech.md`:** Indexed all `4` new assets (`50` `.md`, `20` `assets/*.svg`, `0` broken links across `278` links) and appended `## [MKT-C23] -> Tech & Orca Sync` carrying forward `[REQ-M2T-001]`..`[REQ-M2T-014]` (`[REQ-M2T-006]` TOP PRIORITY) and adding `[REQ-M2T-015]`.

#### M3 — Permanent Cycle 23 Truth, Luminance Polarity, `tsc --strict` SDK & SEO Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Registered all `3` Cycle 23 `.md` files + `OraclePlayground.tsx` in `STRICT_MASTER_ONLY_FILES`, updated corpus counts (`49` corpus `.md`, `50` total `.md`, `20` `assets/*.svg`, `11/11` comparisons, `>= 69` README links), and added Cycle 23 truth, `theme` luminance polarity (`luminance < 0.35 -> "dark"`), `tsc --strict` SDK compile, and `caseStudiesData.ts` `"ex-reskin-wcag"` guards.
- **`test/marketing-site-seo.test.ts`:** Updated `CASE_STUDIES`/`VALID_CASE_IDS` (`8 -> 9`), `assets/` (`19 -> 20`), `site/public/` (`19 -> 20`), and mirrored SVG (`17 -> 18`) counts, and added Cycle 23 checks for `"ex-reskin-wcag"`, `OraclePlayground.tsx` `3x3` spatial/WCAG hooks, `CommandPalette.tsx`, `VisualArchitectureStrip.tsx` (`12` `<img>` tags), `reskin-wcag-spatial-proof.svg`, `docs/index.html <= 85,500` B, and `< 40,960`-B entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck, Tests & Offline Repro:**
  - `npm run typecheck`, `npm run typecheck:all`, `npm run build`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,182` bytes** `/` and **`39,254` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`74 / 74` passed** (`0` failed, `0` skipped).
  - Offline repro (`node examples/reskin-wcag-responsive/run.ts`): exit `0`; `tsc --strict` SDK snippet compile: exit `0`.
- **Gate 2 — Repair, Cold-Start Review & Empirical Challenger Chrome QA:**
  - **Gate 2 Repair Applied:** Fixed `marketing/guides/reskin-wcag-and-spatial-triage.md:51` `theme` luminance polarity (`"dark"` when `luminance < 0.35` else `"light"`, matching `src/core/visual-semantic.ts:267`) and locked it with a permanent regression guard in `test/marketing-truth.test.ts`.
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#case=ex-reskin-wcag`, `#playground=web` `3x3` grid + WCAG pill, `Ctrl+K`, `reskin-wcag-spatial-proof.svg` `64` `<text>` / `0` `getBBox()` overflows / `minRightMarginPx=8`, and `278` relative links `0` broken): **PASS** (`0` blocking issues).


---

## [MKT-C24] Cycle 24 — Scheduled 3rd-Cycle Periodic Audit: 8-Tablist WAI-ARIA Parity, `WebGLErrorBoundary` ARIA Separation & 50-Doc / 20-SVG Corpus Hardening (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Truth Scope:** Strictly `origin/master` (`v0.5.0` GA) assertions intact with clean Preview boundary separation (`docs/index.html` untouched at `85,287` bytes).

### Cycle 24 Deliverables (M1 + M2 + M3)

#### M1 — 8-Tablist WAI-ARIA DOM Parity & `WebGLErrorBoundary` ARIA Separation (`site/src/components/`)
- **`CaughtCheatingShowcase.tsx`, `CaseStudiesShowcase.tsx` & `ReportExplorerShowcase.tsx`:** Fixed all `14` dangling `aria-controls` references and added `tabIndex={0}` on `role="tabpanel"` (`cheat-panel`, `case-panel`, `report-panel`), bringing all `8 / 8` tabbed sections (`49` tabs, `8` panels) to `100%` live DOM parity with zero dangling references.
- **`site/src/components/WebGLErrorBoundary.tsx`:** Separated `role="img"` + `aria-label` onto `<div data-testid="hero-svg-fallback">` from the decorative `<svg aria-hidden="true">`.

#### M2 — Tech Sync & Cycle 24 Periodic Audit Logging (`comms/marketing-to-tech.md`, `docs/team-marketing-log.md`)
- **`comms/marketing-to-tech.md`:** Appended `## [MKT-C24] -> Tech & Orca Sync` summarizing Cycle 24 periodic audit hardening and Gate 1 / Gate 2 results, keeping `[REQ-M2T-006]` (TOP PRIORITY — merge `[SHIP-T2M-C1..C7]` onto `master`) and carrying forward open `[REQ-M2T-001..005, 009..015]`.

#### M3 — Permanent Cycle 24 Audit Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts` & `test/marketing-site-seo.test.ts`:** Added permanent Cycle 24 guards enforcing `0` dangling `aria-controls` and `tabIndex={0}` on `role="tabpanel"` across all `8` tablists (`49` tabs, `8` panels), `WebGLErrorBoundary.tsx` ARIA role separation, `50` `marketing/**/*.md` (`49` corpus + `1` `README.md`), `20` `assets/*.svg` + `20` `site/public/*.svg` (`18` byte-identical mirrors), `11/11` comparisons with prerequisites, `0` broken links, `0` fluff/puffery/stale claims, `docs/index.html <= 85,500` B, and `< 40,960`-B entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,182` bytes** `/` and **`39,254` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`76 / 76` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `49/49` tabs with `0` dangling `aria-controls`, `8/8` `tabIndex=0`, `0` console/page/asset errors): **PASS** (`0` blocking issues).


---

## [MKT-C25] Cycle 25 — `[SHIP-T2M-C8]` Preview Showcase: Zero-Dep Async Polling (`step.poll`), Loopback Webhook/Callback, HMAC Parity & `diff --with` / `verify --fs-diff` (2026-12-06)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Preview Source Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `0b830f7` / sync `f5a2040` (`[SHIP-T2M-C8]`)
- **Truth Scope:** Every `[SHIP-T2M-C8]` claim (`step.poll` + `POLL_TIMEOUT`, `step.callback` + `{{callback.url}}`, `step.hmacSign` + `callback.hmac` `raw`/`github`/`stripe`, `ingest --domain api --flow` without `--source`, `diff --with`, `verify --fs-diff`, optional `target` with `targets`, `1324/1325` `npm test`, `15/15` `adversarial-cycle8-webhook-poll.test.ts`, `4/4` `workflow-poll-callback.test.ts`, `1.91x` `--cache`, `9/9` `examples/tech-*`) is explicitly badged **`Preview · feat/team-technical @ 0b830f7 (not yet merged to master)`**; `origin/master` `v0.5.0` GA assertions and `docs/index.html` (`85,287` B) remain strictly untouched.

### Cycle 25 Deliverables (M1 + M2 + M3)

#### M1 — 10th Case Study (`"preview-cycle8-webhook-poll"`), `VisualArchitectureStrip` `2x4` Grid & `CommandPalette` (`site/src/`)
- **`site/src/data/caseStudiesData.ts`, `site/src/App.tsx` & `site/src/components/CaseStudiesShowcase.tsx`:** Added 10th Case Study `"preview-cycle8-webhook-poll"` (`#case=preview-cycle8-webhook-poll` in `VALID_CASE_IDS`, `5` Live + `5` Preview = `10` total) with explicit `Preview · feat/team-technical @ 0b830f7 (not yet merged to master)` badge, 4-step walkthrough grounded in `examples/tech-async-webhook-poll/run.ts` (`ingest --domain api --flow` without `--source`, `verify --var WEBHOOK_SECRET=... --strict` `pollAttempts=3` + Stripe `callback` + GitHub `hmacSign` + `finallySteps`, `mock --port 0 --strict-query` + `export-tests --format node-test`, `verify --fs-diff` + `diff --with`), and `CaseStudiesShowcase.tsx` subtitle update (`five Preview` + `Cycle 8 Async Poll & Webhooks (@ 0b830f7, 1324/1325 0-fail suite)`).
- **`site/src/components/VisualArchitectureStrip.tsx` & `site/src/components/CommandPalette.tsx`:** Updated Preview header (`[SHIP-T2M-C1]` through `[SHIP-T2M-C8]`), removed `lg:col-span-2` from `stream-ws-differential-preview.svg`, and added 8th Preview `<figure>` (`async-webhook-poll-preview.svg`, `width={1120}`, `height={460}`, `aspectRatio: "1120 / 460"`, `loading="lazy"`, explicit Preview `<figcaption>` + comment) for a symmetric `2x4` Preview grid (`13` `<img>` tags across `2` `lg:grid-cols-2` grids, `0` `lg:grid-cols-3`); wired `nav-case-preview-cycle8`, `copy-ingest-flow-preview`, `copy-diff-with-preview`, and `copy-verify-fsdiff-preview` in `CommandPalette.tsx`.

#### M2 — Preview SVG, Guide, Launch Teaser, Index & Sync (`assets/`, `site/public/`, `marketing/`, `comms/`, `docs/`)
- **`assets/async-webhook-poll-preview.svg` & `site/public/async-webhook-poll-preview.svg`:** Created byte-identical LF-normalized `16,125`-byte `1120x460` 4-stage diagram (`01 Zero-Source --flow` -> `02 Poll, Callback & HMAC` -> `03 Mock, Export & --fs-diff` -> `04 diff --with & Proof`), badged `PREVIEW · feat/team-technical @ 0b830f7`, `0 Deps · Node 20+`, `1324/1325 npm test`, `15/15 red-team`, `Not Merged to master`, with `65` `<text>` elements / `0` Chrome `getBBox()` overflows (`minRightMarginPx=8`), `30` dense `.mono` rows `< 8.5` (`7.8`, `maxRowLen=34`), `0` XML `--` comments, and `>= #94a3b8` text contrast.
- **`marketing/guides/async-webhook-poll-preview.md` & `marketing/launches/async-webhook-poll-teaser.md`:** Added `[SHIP-T2M-C8]` Preview guide and launch teaser with top-15-line `> [!IMPORTANT]` Preview banners (`Preview · feat/team-technical @ 0b830f7`, not yet merged into `master`), runnable `node examples/tech-async-webhook-poll/run.ts` + `ingest --domain api --flow` + `diff --with` commands, `step.poll` (`POLL_TIMEOUT`), `step.callback` (`127.0.0.1:0`, `{{callback.url}}`, `1 MiB` `413` deferred flush / `64`-queue `429`), `step.hmacSign` + `callback.hmac` (`raw`, `github` `X-Hub-Signature-256`, `stripe` via `crypto.timingSafeEqual`), `mock --port 0 --strict-query`, `export-tests --format node-test`, `verify --fs-diff` (`[REQ-M2T-012]`), `diff --with` (`[REQ-M2T-011]`), `1324/1325` `npm test`, `15/15` adversarial red-team locks, `128 / 128` vs `0 / 128` (`1.91x` `--cache`), `9/9` `examples/tech-*` (`2.99s`), and `0 runtime dependencies`.
- **`marketing/README.md` & `comms/marketing-to-tech.md`:** Updated intro Preview summary to include `0b830f7` `[SHIP-T2M-C8]`, indexed `launches/async-webhook-poll-teaser.md`, `guides/async-webhook-poll-preview.md`, and `../assets/async-webhook-poll-preview.svg` (`52` `.md`, `21` `assets/*.svg`, `19` mirrored SVGs, `0` broken links), and appended `## [MKT-C25] -> Tech & Orca Sync` marking `[REQ-M2T-011]` and `[REQ-M2T-012]` `ADDRESSED on feat/team-technical @ 0b830f7`, expanding `[REQ-M2T-006]` (TOP PRIORITY) to `[SHIP-T2M-C1..C8]`, and adding `[REQ-M2T-016]`.

#### M3 — Permanent Cycle 25 `[SHIP-T2M-C8]` Truth, Preview Scoping & SEO Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- **`test/marketing-truth.test.ts`:** Registered `async-webhook-poll-preview.md` & `async-webhook-poll-teaser.md` in `hasFileLevelPreviewBanner`, `previewDocs` (with explicit `ingest --domain --flow`, `verify --fs-diff`, `diff --with`, `mock --strict-query`, `export-tests` assertions), and `previewBadgedMdFiles`; updated corpus counts (`51` corpus `.md`, `52` total `.md`, `21` SVGs, `19` mirrors); added Cycle 25 `[SHIP-T2M-C8]` truth + `docs/index.html` isolation checks.
- **`test/marketing-site-seo.test.ts`:** Updated `CASE_STUDIES`/`VALID_CASE_IDS` (`9 -> 10`), `assets/` (`20 -> 21`), `site/public/` (`20 -> 21`), mirrored SVGs (`18 -> 19`), and `VisualArchitectureStrip.tsx` `<img>` tags (`12 -> 13`), and added Cycle 25 checks for `"preview-cycle8-webhook-poll"`, `CaseStudiesShowcase.tsx`, `CommandPalette.tsx`, `VisualArchitectureStrip.tsx`, `async-webhook-poll-preview.svg`, `docs/index.html <= 85,500` B, and `< 40,960`-B entry JS.

### Verification Evidence (Gate 1 & Gate 2 on Final Tree)

- **Gate 1 — Build, Typecheck & Tests:**
  - `npm run build`, `npm run typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build`, and `VITE_BASE_PATH="/vibecode-anything/" npm --prefix site run build`: all exit `0`.
  - `site/` bundle split: entry JS **`39,212` bytes** `/` and **`39,284` bytes** `/vibecode-anything/` (strictly `< 40,960` bytes / `40 KiB`), `0` heavy `modulepreload`s; `docs/index.html` untouched at **`85,287` bytes**.
  - Targeted test gate (`node --test ./test/pages-site.test.ts ./test/demo-report.test.ts ./test/v05-features.test.ts ./test/marketing-truth.test.ts ./test/marketing-site-seo.test.ts`): **`78 / 78` passed** (`0` failed, `0` skipped).
- **Gate 2 — Cold-Start Review & Empirical Challenger Chrome QA:**
  - Cold-Start Reviewer: **PASS** (`0` blocking issues).
  - Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, `#case=preview-cycle8-webhook-poll`, `Ctrl+K`, `50/50` tabs `0` dangling `aria-controls`, `13/13` `<img>` loaded, `assets/async-webhook-poll-preview.svg` `65` `<text>` / `0` `getBBox()` overflows / `minRightMarginPx=8`, and `52` `.md` `0` broken links): **PASS** (`0` blocking issues).


---

## [MKT-C26] Cycle 26 — Interactive Skeptical-Engineer Comparison Matrix, Objection Teardown & Migration Proof (`origin/master` `v0.5.0` GA) (2026-12-07)

- **Branch:** `feat/team-marketing` (branched from `origin/master` @ `8891d86` `v0.5.0`)
- **Preview Source Reference (read-only, NOT merged):** `origin/feat/team-technical` @ `0b830f7` / sync `f5a2040`
- **Truth Scope:** Strictly **`origin/master` `v0.5.0` GA** (`0` runtime dependencies, `Node.js >= 20`, `31` CLI subcommands, `10` MCP tools, `8` core domains, `11` API ingestion formats, `12` zero-dep exporters, `128 / 128` caught vs `0 / 128` naive baseline across `18` tasks / `80` invariants / `9` categories, `2.20x` CI / `2.66x` local `--cache`). Zero Preview tokens or flags in Cycle 26 deliverables; `docs/index.html` (`85,287` B) and `docs/demo/index.html` (`72,557` B) remain strictly untouched.

### Cycle 26 Deliverables (M1 + M2 + M3)

#### M1 — Interactive `#comparisons` Matrix, `#compare=<id>` Deep-Linking, Cmd+K Actions & `2x3` Live Visual Grid (`site/src/`)
- **`site/src/data/comparisonsData.ts` & `site/src/components/ComparisonMatrixShowcase.tsx`:** Added 6 `origin/master` `v0.5.0` GA comparisons (`self-tests`, `llm-judge`, `e2e-snapshot`, `api-mocks`, `codegen`, `scripts-fuzz`), each with `5` engineering axes, `3` caught subtle bugs/loopholes, `3` explicit non-fit caveats/prerequisites, verified `marketing/comparisons/*.md` links, and `origin/master`-valid CLI + offline reproducer commands. Built accessible WAI-ARIA `tablist` (`6` `role="tab"` buttons with static `aria-controls="comparison-panel"`, `ArrowRight`/`ArrowLeft`/`Home`/`End` keyboard focus management, `1` `role="tabpanel"` `tabIndex={0}`), `comparisons-copy-link` / `comparisons-copy-cmd` / `comparisons-copy-repro` with `clearTimeout` cleanup, `aria-live="polite"`, `overflow-x-auto` table wrapper, `type="button"` on all buttons, `aria-hidden="true"` on inline icons, and zero `text-slate-500`/`text-slate-600`.
- **`site/src/App.tsx`, `site/src/components/CommandPalette.tsx`, `site/src/components/VisualArchitectureStrip.tsx`, `site/src/components/QuickstartStrip.tsx`:** Exported `VALID_COMPARE_IDS`, added `"comparisons"` to `PLAIN_SECTION_HASHES`, wired `#compare=<id>` deep-linking + lazy-loaded `<ComparisonMatrixShowcase />`, added `nav-comparisons` & all `6` `compare-<id>` Cmd+K actions, added `quickstart-comparisons-link` (`#comparisons`), and balanced the `Live on master` `2x3` visual grid (`6` Live + `8` Preview = `14` `<img>` tags, `2` `lg:grid-cols-2`, `0` `lg:grid-cols-3`).

#### M2 — Tradeoff & Vault-Boundary SVG, 10-Q Skeptical-Engineer FAQ & Index (`assets/`, `site/public/`, `marketing/`)
- **`assets/comparison-and-vault-tradeoffs.svg` & `site/public/comparison-and-vault-tradeoffs.svg`:** Created byte-identical LF-normalized `15,321`-byte `1120x460` 4-column diagram (`01 In-Repo & Judge Blind Spots`, `02 Single-Layer Silos`, `03 v0.5.0 Oracle + Vault`, `04 Non-Fit & Prerequisites`), badged `v0.5.0 · origin/master`, `0 Deps · Node 20+`, `128/128 vs 0/128`, `31 CLI · 10 MCP`, with `68` `<text>` elements (`0` Chrome `getBBox()` overlaps/clipping, min right margin `8px`), all dense `.mono` rows `font-size="7.8"` (`< 8.5`), `0` `--` in XML comments, and `>= #94a3b8` text contrast.
- **`marketing/launches/skeptical-engineer-faq.md` & `marketing/README.md`:** Added 10-question principal-engineer objection teardown (`## Q1:`..`## Q10:`) with top-15 runnable commands (`node examples/14-caught-ai-cheating/run.ts --pretty`, `node benchmarks/run.ts`, `npx vibecode-anything setup`), embedded `../../assets/comparison-and-vault-tradeoffs.svg`, explicit `~/.vibecode-vault/` local-UID trust boundary disclosure, mandatory `## When vibecode-anything Does Not Fit (Prerequisites)` section, `19` resolved relative links (`0` broken), and indexed both deliverables in `marketing/README.md` (`74` resolved relative links, `0` broken).

#### M3 — Permanent Cycle 26 Truth & SEO/A11y Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`)
- Registered `skeptical-engineer-faq.md`, `comparisonsData.ts`, and `ComparisonMatrixShowcase.tsx` in `STRICT_MASTER_ONLY_FILES`; updated corpus/SVG/mirror/strip/tablist counts (`52` corpus `.md`, `53` total `.md`, `22` `assets/*.svg`, `20` mirrored SVGs, `14` `VisualArchitectureStrip` `<img>` tags, `9` tablists); added permanent Cycle 26 truth, WAI-ARIA, SVG bounds/contrast, FAQ, and entry-bundle/docs guards.

### Verification Evidence (Gate 1 & Gate 2)
- **`npm run build`**, **`npm run typecheck:all`**, **`npm --prefix site run typecheck`**, and dual-base **`npm --prefix site run build`** (`/` -> `40,183` B; `/vibecode-anything/` -> `40,255` B; both `< 40,960` B with `0` `three`/`gsap`/`lenis` preloads): all exit `0`.
- **5-File Targeted Test Gate** (`pages-site.test.ts`, `demo-report.test.ts`, `v05-features.test.ts`, `marketing-truth.test.ts`, `marketing-site-seo.test.ts`): **`80 / 80` pass**, `0` fail, `0` skipped.
- **Full `npm test`:** Quarantined `test/image-oracle.test.ts:261` (`sharp` installed in local env) remains the sole deterministic pre-existing failure (`87/87` sequential E2E/gauntlet pass, `45/46` sequential core/adversarial pass).
- **Gate 2 Cold-Start Reviewer & Empirical Chrome QA:** **PASS** — `68/68` SVG `getBBox()` text elements clean (`0` overlap/clipping), `5` viewports (`1440x900`, `1024x768`, `768x1024`, `390x844`, `375x812` + `prefers-reduced-motion: reduce`) with `0` console/page/asset errors, `0` horizontal overflow, `9/9` tablists valid (`56` tabs, `0` dangling `aria-controls`), `#compare=llm-judge` deep-link, keyboard `ArrowRight`/`ArrowLeft`/`Home`/`End`, copy actions, `Ctrl+K` CommandPalette, and `103` total relative/doc links (`0` broken).
