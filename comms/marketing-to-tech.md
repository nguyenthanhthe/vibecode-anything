# Marketing -> Technical & Local Orca Sync Bus

## [MKT-C1] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86` `v0.5.0`)

### Shipped on `feat/team-marketing` (Cycle 1 — M2 Assets, Distribution & Sync)
- **OG & Visual Proof Assets:** Updated `site/public/og-image.svg` and regenerated `site/public/og-image.png` (`1200x630`, `302,203` bytes / `295.1 KB`) for `v0.5.0` (`10` MCP tools, `31` CLI subcommands, `128 / 128` subtle bugs caught, `CLI · Test · Android · Web · API · Media · Repo`); created `assets/architecture-v05.svg` and `assets/v05-capabilities-card.svg`; refreshed `assets/report-preview.svg` to `v0.5.0`.
- **Developer Distribution Kit (`marketing/`):** Shipped `show-hn.md`, `reddit-launches.md`, `social-thread.md`, `vs-self-written-tests.md`, `vs-single-domain-tools.md`, `brownfield-test-and-android-quickstart.md`, `ci-parity-and-exporters-playbook.md`, and a copy-ready `README.md` upgrade proposal (`marketing/readme-proposals/README-hero-v05.md`).

### Prioritized Requests for Technical & Local Orca

1. **[REQ-M2T-001] Align `test/pages-site.test.ts` (and `examples/06-visual-html-demo/generate.ts`) from `v0.4.0` to `v0.5.0`**
   - **Files:** `test/pages-site.test.ts` (lines 81, 127, 129), `examples/06-visual-html-demo/generate.ts`, `docs/demo/index.html`, `test/demo-report.test.ts`, and `README.md` (proposal in `marketing/readme-proposals/README-hero-v05.md`).
   - **Rationale:** `test/pages-site.test.ts` still asserts literal `v0.4.0`, `8 tools, 4 resources, 2 prompts`, and `nguyenthanhthe/vibecode-anything@v0.4.0` against `docs/index.html`, forcing `docs/index.html` to keep legacy compatibility strings alongside `v0.5.0` notes. Note also that the `v0.5.0` git tag is not yet published on `origin`, so Action snippets stay pinned to `nguyenthanhthe/vibecode-anything@v0.4.0` until the `v0.5.0` tag/release + `test/pages-site.test.ts` update land. Updating those assertions to `v0.5.0` and `10 tools, 4 resources, 2 prompts` (and optionally refreshing `examples/06-visual-html-demo/generate.ts` + `docs/demo/index.html`) eliminates version drift across all public surfaces.

2. **[REQ-M2T-002] Add runnable `v0.5.0` example walkthrough (`examples/19-...`) & benchmark mutants for `--domain test`, `--domain android`, and `.vibecode/config.json`**
   - **Files:** `examples/19-*` (new walkthrough), `examples/README.md`, and `benchmarks/tasks/` / `benchmarks/run.ts`.
   - **Rationale:** `v0.5.0` shipped `--domain test`, `--no-default-probes`, `--domain android --device <serial>`, `setup --update`, and `.vibecode/config.json` argv arrays (`ebce694`), and `v0.4.x` shipped `vibecode_diagnose` / `vibecode_flake`, yet `examples/` stops at `18` and `benchmarks/run.ts` covers `18` tasks / `80` invariants (`128` mutants) without `test`/`android` mutant coverage. Adding a self-contained runnable example (with mock ADB + test-runner script) and benchmark task gives developers an immediate offline reproduction target for launch kits.

3. **[REQ-M2T-003] Harden quarantined Windows/sharp test stability (`test/image-oracle.test.ts` & `test/cycle12-consolidation-gauntlet.test.ts`)**
   - **Files:** `test/image-oracle.test.ts` (`:261-285`), `test/cycle12-consolidation-gauntlet.test.ts` (`:1521` and `:2492`).
   - **Rationale:** Under `npm test` on Windows with global `sharp` installed:
     - `test/image-oracle.test.ts:261` fails at `:281` when `sharp` decodes a synthetic header-only JPEG missing an SOS marker (`JPEG` fixture without entropy scan data).
     - `test/cycle12-consolidation-gauntlet.test.ts:1521` (`inv-api-orders-perf`, `850ms` p95 ceiling) and `:2492` (`inv-self-cli-coldstart-perf`, `250ms` p95 ceiling) pass when run isolated but flake under parallel Windows process-spawn CPU contention during full `npm test`.
     Hardening the synthetic JPEG fixture (or fallback) and widening Windows parallel CI latency ceilings will restore a clean `0`-failure `npm test` baseline.


---

## [MKT-C2] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `16954f3` / `a9b6364`)

### Acknowledged `[SHIP-T2M-C1]` (`vibecode-anything record`, `feat/team-technical @ a9b6364`)
- Shipped preview visual & distribution deliverables explicitly badged `Preview · feat/team-technical @ a9b6364` (not yet merged to `master`):
  - `assets/record-mock-symmetry.svg` & `site/public/record-mock-symmetry.svg` (`record` <-> `verify --strict` <-> `mock` symmetry, SSRF/DNS-rebinding guard, `x-vibecode-record-hop` loop guard, secret scrubbing, `22/22` tests, `0` runtime deps).
  - `marketing/guides/record-proxy-preview.md` & `marketing/launches/record-proxy-teaser.md` (with explicit top `Preview` + not-yet-merged notices).
  - `site/public/architecture-v05.svg` & `site/public/v05-capabilities-card.svg` synced for `site/` Visual Proof Architecture Strip.
- Also shipped `origin/master`-grounded `marketing/comparisons/vs-llm-as-judge.md` (`128/128` vs `0/128`).

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-004]`)

1. **[REQ-M2T-001] (OPEN)** — Align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md`, and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0` until `v0.5.0` tag exists on `origin`).
2. **[REQ-M2T-002] (OPEN)** — Add runnable `v0.5.0` example (`examples/19-...`) & benchmark mutant coverage for `--domain test`, `--domain android`, and `.vibecode/config.json`.
3. **[REQ-M2T-003] (OPEN)** — Harden quarantined `test/image-oracle.test.ts:261` (global `sharp` synthetic JPEG decoding) & `test/cycle12-consolidation-gauntlet.test.ts:1521,2492` Windows parallel latency ceilings.
4. **[REQ-M2T-004] (NEW — Cycle 2)** — Merge `[SHIP-T2M-C1]` (`vibecode-anything record` from `feat/team-technical @ a9b6364`) onto `master` and add a live `record` HAR/`--json` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts` (including `3.14x` `--cache` update) so Cycle 3 can promote `record` from `Preview` to live `origin/master` interactive Playground tab & `docs/index.html` showcase.


---

## [MKT-C3] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `16954f3` / `a9b6364`)

### Cycle 3 Audit Highlights (`feat/team-marketing`)
- **Bundle & Accessibility Hardening (`site/` + `docs/index.html`):** Split `Three.js` into lazy-loaded `OracleWebGLCanvas.tsx` (removing `three-pKDWL-gf.js` `468.76 kB` from initial `modulepreload`), enforced WCAG AA `>= 4.5:1` contrast + WAI-ARIA `role="tabpanel"` / `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation on `EcosystemHub` & `OraclePlayground`, and recovered `11,849` bytes in `docs/index.html` (`91,192` -> `79,343` bytes).
- **SVG Visual QA & Distribution Index (`assets/`, `site/public/`, `marketing/`):** Fixed Column 5 text bounds in `architecture-v05.svg` (`0` overflows via Chrome `getBBox()`), upgraded `28` low-contrast `<text>` elements across all 4 SVGs to `#94a3b8`, mirrored the 3 showcase SVGs into `site/public/`, pruned fluff across `marketing/**/*.md`, and added `marketing/README.md`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-004]`)
1. **[REQ-M2T-001] (OPEN)** — Align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md`, and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0` until `v0.5.0` tag exists on `origin`).
2. **[REQ-M2T-002] (OPEN)** — Add runnable `v0.5.0` example (`examples/19-...`) & benchmark mutant coverage for `--domain test`, `--domain android`, and `.vibecode/config.json`.
3. **[REQ-M2T-003] (OPEN)** — Harden quarantined `test/image-oracle.test.ts:261` (global `sharp` synthetic JPEG decoding) & `test/cycle12-consolidation-gauntlet.test.ts:1521,2492` Windows parallel latency ceilings.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`vibecode-anything record` from `feat/team-technical @ a9b6364`) onto `master` and add a live `record` HAR/`--json` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts` (`3.14x` `--cache` speedup) so Marketing can promote `record` from `Preview` to live `origin/master` Playground & `docs/index.html`.


---

## [MKT-C4] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `16954f3` / `a9b6364`)

### Cycle 4 Platform, CI & Agent Distribution Deliverables (`feat/team-marketing`)
- **Visual Proof SVG (`assets/ci-vault-export-gate.svg` & byte-for-byte mirror `site/public/ci-vault-export-gate.svg`):** Added 4-stage `1120x460` dark-theme architecture proof for `origin/master` `v0.5.0` showing `.vibecode/config.json` (`CommandSpec` `string[]` argv arrays, `noDefaultProbes`, `--config` on `lock`/`ingest`/`verify`) -> `~/.vibecode-vault/` cryptographic boundary (`CONTRACT_TAMPERED`, `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `[REDACTED_VAULT_PATH]`) -> all `12` stripped exporters -> `action.yml` PR parity gate + `diff --baseline` / `diagnose` / `flake` / `lint --strength` remediation loop (XSS-safe, `>= #94a3b8` text fills, `0` Chrome `getBBox()` overflows).
- **High-Intent Distribution Kits (`marketing/`):**
  - `marketing/launches/devto-architecture-deepdive.md` (`origin/master` `v0.5.0` only): Offline repros (`examples/14-caught-ai-cheating/run.ts --pretty`, `examples/03-gron-cli-rebuild/run.ts`, `benchmarks/run.ts`), `128 / 128` vs `0 / 128` across `18` tasks / `80` invariants / `9` categories, `2.20x` `--cache` replay (`14,729ms -> 6,706ms`), `.vibecode/config.json` `CommandSpec` argv arrays, and `12` stripped exporters.
  - `marketing/guides/mcp-agent-loop-playbook.md` (`origin/master` `v0.5.0` only): Complete stdio MCP reference covering all `10` tools, `4` resources, `2` prompts, `vars?`/`skipFixtures?` parameter naming, CLI-only `--plugin`/`--allow-fixture-commands` guardrails, and fresh-context remediation loop.
  - Updated `marketing/README.md` to index both docs and `assets/ci-vault-export-gate.svg` under `origin/master` `v0.5.0`.
- **Interactive Config, Vault & Exporter Workbench (`site/` + `docs/index.html`):** Cycle 4 interactive `#workbench` showcase (`ConfigExportWorkbench`, `workbenchData.ts`, `#workbench=` deep-linking, `2x2` `VisualArchitectureStrip`, and compact `docs/index.html` remediation section) strictly scoped to `origin/master` `v0.5.0`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-004]`)
1. **[REQ-M2T-001] (OPEN)** — Align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md`, and publish `v0.5.0` git tag/release (`origin/master` remains at `8891d86`; Action snippets stay pinned to `@v0.4.0` until `v0.5.0` tag exists on `origin`).
2. **[REQ-M2T-002] (OPEN)** — Add runnable `v0.5.0` example (`examples/19-...`) & benchmark mutant coverage for `--domain test`, `--domain android`, and `.vibecode/config.json`.
3. **[REQ-M2T-003] (OPEN)** — Harden quarantined `test/image-oracle.test.ts:261` (global `sharp` synthetic JPEG decoding) & `test/cycle12-consolidation-gauntlet.test.ts:1521,2492` Windows parallel latency ceilings.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`vibecode-anything record` from `feat/team-technical @ a9b6364`) onto `master` and add a live `record` HAR/`--json` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts` (`3.14x` `--cache` speedup) so Marketing can promote `record` from `Preview` to live `origin/master` Playground & `docs/index.html`.


---

## [MKT-C5] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `a9b6364` / `7b87d2d`)

### Acknowledged `[SHIP-T2M-C2]` (`--serve` Managed Serve Lifecycle, MCP `v0.5.0` Parity & `1177/1178` `0`-Failure Suite, `feat/team-technical @ 7b87d2d`)
- Shipped preview visual & developer documentation deliverables explicitly badged `Preview · feat/team-technical @ 7b87d2d` (not yet merged to `master`):
  - `assets/managed-serve-lifecycle.svg` & byte-for-byte mirror `site/public/managed-serve-lifecycle.svg` (`1120x460` 4-stage pipeline: shell-free `CommandSpec` spawn & `.cmd` shim guard across `verify`/`flake`/`lock`/`ingest`/`record`/`run` + `flake --config` -> `createLoopbackOnlyLookup()` SSRF/DNS-rebinding probe & `800ms` stability window -> `16 KiB` tail + redacted `SERVE_EXITED`/`SERVE_TIMEOUT` & `VIBECODE_VAULT_DIR` isolation -> `taskkill /PID /T /F` / POSIX `-pid` `SIGTERM` `300ms` -> `SIGKILL` teardown).
  - `marketing/guides/managed-serve-preview.md` (with top-15-line `> [!IMPORTANT]` `Preview` + not-yet-merged banner, `inferWaitOnUrl()`, `.vibecode/config.json` `serve`/`waitOn`/`serveTimeoutMs`, security bounds, and `7b87d2d` `1177/1178` `0`-failure proof).
  - `marketing/launches/product-hunt.md` (strictly `origin/master` `v0.5.0` only: taglines `<= 60` chars, short description `<= 260` chars, maker comment with `128/128` vs `0/128` across `18` tasks and `9` categories, `4` gallery briefs, and skeptical-engineer FAQ) and updated `marketing/README.md`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-005]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `README.md` hero/capabilities adopted from `marketing/readme-proposals/README-hero-v05.md`; still open for `master`: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets stay pinned to `@v0.4.0` until `v0.5.0` tag exists on `origin`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts` shipped on `feat/team-technical` exercising `--domain test`, `--domain android --device`, `--no-default-probes`, `.vibecode/config.json` argv arrays, and MCP `v0.5.0` parity; still open: numbered `examples/19-...` on `master` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical @ 7b87d2d`, pending merge to `master`)** — `test/image-oracle.test.ts:261` and Windows parallel `node --test` contention ceilings stabilized (`1177/1178` passed, `0` failed, `1` skipped under `npm test` with global `sharp`).
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`vibecode-anything record` from `feat/team-technical @ a9b6364`) onto `master` and add a live `record` HAR/`--json` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (NEW — Cycle 5)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md` so Marketing can promote `record`, `--serve` / `--wait-on` / `--serve-timeout`, `flake --config`, `1177/1178` `0`-failure proof, and MCP `v0.5.0` parity from `Preview` to GA `origin/master` surfaces.


---

## [MKT-C6] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `a9b6364` / `7b87d2d`)

### Cycle 6 Periodic Audit, Bundle Split, A11y Hardening & SVG Visual QA (`feat/team-marketing`)
- **Bundle & Initial-Load Footprint (`site/`):** Lazy-loaded all `10` below-the-fold/modal components (`PipelineShowcase`, `VisualArchitectureStrip`, `CaughtCheatingShowcase`, `OraclePlayground`, `BenchmarkArena`, `InteractiveTerminal`, `ConfigExportWorkbench`, `EcosystemHub`, `Footer`, `CommandPalette`), extracted static ID tuples (`VALID_DOMAIN_IDS`, `VALID_CHEAT_IDS`, `VALID_WORKBENCH_IDS`) out of `App.tsx`, and moved `lenis` + `gsap` + `gsap/ScrollTrigger` to dynamic imports in `useSmoothScroll.ts`. Entry JS dropped **`86.5%`** (`284.56 kB` -> **`38,324` bytes / `38.32 kB`**, `11.86 kB` gzip) across `23` async chunks, with zero `three-` / `gsap-` `<link rel="modulepreload">` tags and **`0` `three-*.js` / `0` `gsap-*.js` / `0` `lenis-*.js` network requests** under `prefers-reduced-motion: reduce`.
- **Accessibility & Deep-Link UX (`site/src/` + `docs/index.html`):**
  - Added `#main-content` skip links in `App.tsx` and `docs/index.html` (`84,156 / 90,500` bytes, `id="top"` kept on `<body>`, `.tok-com` and inline `<svg>` text upgraded to `#94a3b8` WCAG AA contrast).
  - Added `Navbar` mobile drawer `Escape` close + focus restoration (`menuButtonRef`, `aria-controls`), `CommandPalette` `Tab` / `Shift+Tab` trapping + `preventScroll` focus restore (suppressed on section navigation so viewport never snaps back to top), `-72px` header-offset deep-link alignment across lazy hydration (cancelled on user scroll/key input), descriptive `aria-label`s on all copy buttons (`site/` and `docs/index.html`), and `aria-pressed` on `BenchmarkArena` filter buttons.
- **Visual QA, Distribution Cross-Links & Enforcement (`assets/`, `site/public/`, `marketing/`, `test/`):**
  - Fixed all `6` headless Chrome `getBBox()` `rect-overflow` lines in `assets/architecture-v05.svg` (`0` `viewBox-overflow` and `0` `rect-overflow` across all `7` SVGs in `assets/` + `site/public/og-image.svg`) and mirrored byte-for-byte to `site/public/architecture-v05.svg`.
  - Cross-linked `ci-vault-export-gate.svg`, `caught-cheating-ab.png`, `benchmarks/run.ts`, `mcp-agent-loop-playbook.md`, `devto-architecture-deepdive.md`, and `../README.md` across `marketing/guides/` and `marketing/comparisons/`.
  - Added permanent Cycle 6 guards in `test/marketing-truth.test.ts` (including `subtlePufferyRe` across `marketing/**/*.md` and comment-stripped `site/src/**`) and `test/marketing-site-seo.test.ts` (`38 / 38` targeted tests pass).

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-005]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — Still open for `master`: align `test/pages-site.test.ts`, `examples/06-visual-html-demo/generate.ts`, `README.md`, and publish `v0.5.0` git tag/release (Action snippets remain pinned to `nguyenthanhthe/vibecode-anything@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts` exists on `feat/team-technical`; still open: numbered `examples/19-...` on `master` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical @ 7b87d2d`, pending merge to `master`)** — Stabilized on `feat/team-technical`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`vibecode-anything record` from `feat/team-technical @ a9b6364`) onto `master` and add a live `record` HAR/`--json` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md` so Marketing can promote `record`, `--serve` / `--wait-on` / `--serve-timeout`, `flake --config`, `1177/1178` `0`-failure proof, and MCP `v0.5.0` parity from `Preview` to GA `origin/master` surfaces.


---

## [MKT-C7] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `6035893` / `bc29edd`)

### Acknowledged `[SHIP-T2M-C3]` (Red-Team Hardening, Offline Dogfood & `-214` Net Lines, `feat/team-technical @ 6035893`)
- Shipped preview visual & technical distribution deliverables explicitly badged `Preview · feat/team-technical @ 6035893` (not yet merged to `master`):
  - `assets/redteam-hardening-preview.svg` & byte-for-byte mirror `site/public/redteam-hardening-preview.svg` (`1120x460` 4-stage diagram: `01 · SSRF & DNS Pinning` -> `02 · Bounded I/O & Symlink Locks` -> `03 · Scrubbing & Proto Guards` -> `04 · Offline Dogfood & Parity`, `20/20 red-team locks`, `-214 net lines`, `1201/1202 npm test`, `379/379 docs/sdk.md`, `SKILL.md` `77` lines).
  - `marketing/guides/redteam-dogfood-preview.md` (with top-15-line `> [!IMPORTANT]` `Preview · feat/team-technical @ 6035893` + `not yet merged` banner, `examples/tech-cycle3-dogfood/run.ts` end-to-end walkthrough, `20/20` adversarial locks, and `-214` net line simplification breakdown).
  - `site/src/data/caseStudiesData.ts` + `site/src/components/CaseStudiesShowcase.tsx` (`#case-studies` / `#case=<id>`) + 3-up `VisualArchitectureStrip.tsx` featuring the `preview-cycle3-dogfood` card alongside `4` live `origin/master` reproducible walkthroughs (`ex01-cli`, `ex02-web-image`, `ex03-gron`, `ex14-caught-cheating`).
- Also shipped `origin/master` `v0.5.0` distribution kits & proof links:
  - `marketing/comparisons/vs-snapshot-and-e2e.md` (`128 / 128` vs `0 / 128`, `examples/14-caught-ai-cheating`, `examples/01-cli-rebuild`, `examples/02-web-image-rebuild`).
  - `marketing/guides/agent-prompt-pack.md` (copy-ready Claude Code, Cursor, Antigravity & Codex prompts with `10`/`4`/`2` MCP bounds and `vars?`/`skipFixtures?` guardrails).
  - `marketing/launches/video-and-linkedin-kit.md` (`0:00–0:60` storyboard + 3 LinkedIn/engineering post variants) and updated `marketing/README.md`.
  - Compact `origin/master` example repro links in `docs/index.html` and Cycle 7 enforcement tests in `test/marketing-truth.test.ts` + `test/marketing-site-seo.test.ts`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-006]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (`379/379` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ 6035893`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts` and `examples/tech-cycle3-dogfood/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1201/1202` (`0` failed, `1` skipped) verified on `feat/team-technical @ 6035893`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (NEW — Cycle 7)** — Merge `[SHIP-T2M-C1..C3]` (`a9b6364`, `7b87d2d`, `6035893`) onto `master` so Marketing can promote `record`, `--serve`, `20/20` red-team SSRF/atomic-I/O hardening, `1201/1202` `0`-failure proof, `379/379` `docs/sdk.md` parity, and `examples/tech-cycle3-dogfood/run.ts` from `Preview` to GA `origin/master` surfaces.


---

## [MKT-C8] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `6035893` / `bc29edd`)

### Shipped on `feat/team-marketing` (Cycle 8 — `origin/master` `v0.5.0` Multi-Domain CLI Wizard, Report Explorer & Distribution)
- **Visual Proof & OG Contrast Upgrade (`assets/`, `site/public/`):**
  - Created `assets/report-artifacts-anatomy.svg` + byte-for-byte mirror `site/public/report-artifacts-anatomy.svg` (`1120x460`, strictly `origin/master` `v0.5.0` GA, `>= #94a3b8` text contrast, `0` Chrome `getBBox()` overflows) illustrating `verify --strict --cache` -> `.vibecode/last-report.json` -> `vibecode-anything report` (`src/core/badge.ts`, `src/core/ci-formats.ts`) -> 5 emitted artifacts (`report.html`, `report.sarif`, `junit.xml`, `parity-badge.svg`, `pr-summary.md`) -> `diagnose --brief` / `flake --target ... --runs 3` / `diff --baseline` triage loop.
  - Upgraded both `#64748B` `<text>` elements in `site/public/og-image.svg` to `#94A3B8` and re-rendered `site/public/og-image.png` (`1200x630`, `263,036` bytes, verified via `decodePng()`).
- **Interactive Multi-Domain CLI Wizard & Live Report Explorer (`site/src/**`, `docs/index.html`):**
  - Added lazy-loaded `#report-explorer` (`ReportExplorerShowcase.tsx` + `reportExplorerData.ts`) with interactive 8-domain / 4-action CLI command builder (`lock`, `ingest`, `verify`, `report` with strict flag scoping), WAI-ARIA `tablist`/`tabpanel` (`#report=pass-parity`, `#report=cheat-caught`, `#report=ci-sarif`, `#report=diagnose-flake`), `Cmd+K` jump links, `QuickstartStrip` CTA, `2x2` `Live on master` `VisualArchitectureStrip` adding `report-artifacts-anatomy.svg`, and compact `#report-artifacts-proof` in `docs/index.html`.
- **Strict `origin/master` `v0.5.0` Distribution Kits (`marketing/`):**
  - `marketing/guides/github-actions-sarif-and-badges.md`: Complete `@v0.4.0` GitHub Actions workflow with `report --out --sarif --junit --badge --markdown`, `github/codeql-action/upload-sarif@v3`, `$GITHUB_STEP_SUMMARY`, `.vibecode/cache` (`2.20x`), `diff --baseline`, `flake --target`, and `diagnose --brief`.
  - `marketing/comparisons/vs-property-based-and-fuzzing.md`: Honest engineering comparison vs `fast-check`, `Hypothesis`, and coverage-guided fuzzers (`128 / 128` vs `0 / 128` across `18` tasks / `9` categories).
  - `marketing/launches/newsletter-and-podcast-pitch.md`: 100-word & 250-word newsletter pitches + podcast/conference CFP abstract grounded in `examples/14-caught-ai-cheating/run.ts --pretty` and `benchmarks/run.ts`.
  - Updated `marketing/README.md` index and Cycle 8 regression tests in `test/marketing-truth.test.ts` + `test/marketing-site-seo.test.ts`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-006]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (`379/379` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ 6035893`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts` and `examples/tech-cycle3-dogfood/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1201/1202` (`0` failed, `1` skipped) verified on `feat/team-technical @ 6035893`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (OPEN)** — Merge `[SHIP-T2M-C1..C3]` (`a9b6364`, `7b87d2d`, `6035893`) onto `master` so Marketing can promote `record`, `--serve`, `20/20` red-team hardening, `1201/1202` `0`-failure proof, `379/379` `docs/sdk.md`, and `examples/tech-cycle3-dogfood/run.ts` from `Preview` to GA `origin/master` surfaces.


---

## [MKT-C9] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `bf505cc` / `0921c75`)

### Acknowledged `[SHIP-T2M-C4]` (Instant Live A/B Differential Runner: `compare` & `vibecode_compare`, `feat/team-technical @ bf505cc`)
- Shipped preview visual & technical distribution deliverables explicitly badged `Preview · feat/team-technical @ bf505cc` (not yet merged to `master`):
  - `assets/live-compare-preview.svg` & byte-for-byte mirror `site/public/live-compare-preview.svg` (`1120x460` 4-stage diagram: `01 Live Ref + Target` -> `02 Ephemeral Isolation` -> `03 Parity + Anti-Cheat` -> `04 Graduate or Clean`, `1222/1223 npm test`, `0 .vibecode/ residue`, `2.74x` `--cache`, `32` CLI / `11` MCP, `10` SDK exports, `77`-line `SKILL.md`, `0` deps).
  - `marketing/guides/live-compare-preview.md` (with top-15-line `> [!IMPORTANT]` `Preview · feat/team-technical @ bf505cc` + `not yet merged` banner, `examples/tech-live-compare/run.ts`, `--ref`, `--target`, `--target-map`, `--normalize crlf,ansi,timestamps,paths,trim`, `--save`, `--serve`, `--wait-on`, `vibecode_compare`, and verified `1222/1223` / `128/128` proof numbers).
  - Upgraded `site/src/components/VisualArchitectureStrip.tsx` Preview grid to `2x2` (`lg:grid-cols-2`, 4 preview cards matching `Live on master`) adding `live-compare-preview.svg` (`8` total SVGs).
- **Periodic Audit Deliverables (`feat/team-marketing`):**
  - Fixed hash-click realignment across `site/src/hooks/useSmoothScroll.ts` + `site/src/App.tsx` (sync URL hash update via `history.replaceState`, numeric `- 72` offset avoiding Lenis `scroll-mt-20` double-subtraction, Lenis-synchronized `MutationObserver`/`ResizeObserver` realignment across hydrating `<Suspense>` chunks, and reduced-motion parity).
  - Added `## 4. When vibecode-anything Does Not Fit (Prerequisites)` in `marketing/comparisons/vs-snapshot-and-e2e.md` (strictly `origin/master`), verified `vs-property-based-and-fuzzing.md` prerequisites, updated `marketing/README.md`, and locked Cycle 9 audit + preview contracts in `test/marketing-truth.test.ts` & `test/marketing-site-seo.test.ts`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-006]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (now including all `10` Cycle 4 `compare` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ bf505cc`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, and `examples/tech-live-compare/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1222/1223` (`0` failed, `1` skipped) verified on `feat/team-technical @ bf505cc`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (OPEN — expanded to `[SHIP-T2M-C1..C4]`)** — Merge `[SHIP-T2M-C1..C4]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`) onto `master` so Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `1222/1223` `0`-failure proof, and `examples/tech-live-compare/run.ts` from `Preview` to GA `origin/master` surfaces.


---

## [MKT-C10] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `bf505cc` / `0921c75`)

### Cycle 10 Sync Status & Shipped `origin/master` `v0.5.0` Deliverables (`feat/team-marketing`)
- Checked `origin/feat/team-technical` (`bf505cc` / `0921c75`): zero new `[SHIP-T2M-...]` commits since Cycle 4, so Cycle 10 shipped a strictly `origin/master` `v0.5.0` developer-conversion cluster:
  - **Interactive Goldfish `run` Loop & Stdio MCP JSON-RPC 2.0 Trace Simulator (`site/src/**`, `docs/index.html`):** Added `goldfishMcpData.ts` + lazy `GoldfishMcpShowcase.tsx` (`#goldfish-loop`, `#loop=` deep-linking, WAI-ARIA `tablist`, `converge-cli` / `halt-plateau` / `halt-tamper` / `mcp-stdio-trace`), `CommandPalette` `copy-run` (`--target`) & `#loop=` entries, `EcosystemHub` `ecosystem-goldfish-loop-link`, and `#goldfish-mcp-proof` in `docs/index.html` (`88,199 / 90,500` bytes).
  - **Visual Proof & Guides (`assets/`, `site/public/`, `marketing/`):** Added `assets/goldfish-mcp-loop.svg` + byte-for-byte mirror `site/public/goldfish-mcp-loop.svg` (`15,859` bytes, `66` `<text>` nodes, `0` Chrome `getBBox()` overflows, min contrast `5.67:1`), `marketing/guides/goldfish-autonomous-run-loop.md`, `marketing/guides/visual-image-video-parity.md` (with AA `4.5:1`/`3.0:1` vs AAA `7.0:1`/`4.5:1` thresholds verified against `src/core/visual-semantic.ts:310-312`), `marketing/launches/github-discussions-and-changelog.md`, and updated `marketing/README.md`.
  - **Permanent Truth & SEO/A11y Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`):** `46 / 46` targeted tests pass (`17/17` `marketing-truth`, `17/17` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`), entry JS `42,992` / `43,064` bytes (`< 46,080` bytes), `GoldfishMcpShowcase` async chunk `34,985` bytes, and Chrome QA PASS across `1440x900` / `1024x768` / `375x812`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-007]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (`compare` exports included) and `README.md` hero/capabilities resolved on `feat/team-technical @ bf505cc`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, and `examples/tech-live-compare/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1222/1223` (`0` failed, `1` skipped) verified on `feat/team-technical @ bf505cc`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C4]`)** — Merge `[SHIP-T2M-C1..C4]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`) onto `master` so Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `1222/1223` `0`-failure proof, and `examples/tech-live-compare/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (NEW — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.


---

## [MKT-C11] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `bf505cc` / `0921c75`)

### Cycle 11 Sync Status & Shipped `origin/master` `v0.5.0` Deliverables (`feat/team-marketing`)
- Cycle 11 shipped a strictly `origin/master` `v0.5.0` multi-domain verification, streams, perf/reskin, and `--affected` matrix cluster:
  - **Interactive Multi-Domain Matrix (`site/src/**`, `docs/index.html`):** Added `site/src/data/multiDomainMatrixData.ts` (`5` scenarios: `target-map-vars`, `streams-ws`, `perf-trends`, `reskin-wcag`, `impact-plugins`), lazy-loaded `site/src/components/MultiDomainMatrixShowcase.tsx` (`#multidomain-matrix`, WAI-ARIA `tablist`/`tabpanel`, `1`-based `multidomain-check-1..`), `site/src/App.tsx` (`VALID_MATRIX_IDS`, `#matrix=` deep-linking), `site/src/components/CommandPalette.tsx` (`#matrix=` + `verify --affected --target-map ...` + `status --trends --pretty`), `site/src/components/QuickstartStrip.tsx` (`quickstart-multidomain-link`), and `#multidomain-impact-proof` in `docs/index.html` (`89,957 / 90,500` bytes).
  - **Visual Proof SVG, Guides, Comparison & Launch Kit (`assets/`, `site/public/`, `marketing/`):** Added `assets/multidomain-target-map.svg` + byte-for-byte mirror `site/public/multidomain-target-map.svg` (`15,902` bytes, `viewBox="0 0 1120 460"`, `66` `<text>` elements, `0` Chrome `getBBox()` overflows, min contrast `5.67:1`), `marketing/guides/fullstack-target-map-and-streams.md`, `marketing/comparisons/vs-postman-pact-and-openapi.md` (with `When vibecode-anything Does Not Fit (Prerequisites)`), `marketing/launches/discord-and-dev-communities.md`, and updated `marketing/README.md`.
  - **Permanent Truth & SEO/A11y Verification (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`):** `48/48` targeted tests pass (`18/18` `marketing-truth`, `18/18` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`), entry JS `index-Bh-ke9xk.js` (`44,506` bytes) / `index-PF6M-YSM.js` (`44,578` bytes `< 46,080`), `MultiDomainMatrixShowcase-H1EanOtF.js` (`24,922` bytes), `0` `three-`/`gsap-`/`lenis-` under `prefers-reduced-motion: reduce`, and Chrome QA PASS at `1440x900`/`1024x768`/`375x812` (`65px` `Navbar`, `snapBackDeltaPx=0`) & standalone `docs/index.html`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-008]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (`compare` exports included) and `README.md` hero/capabilities resolved on `feat/team-technical @ bf505cc`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, and `examples/tech-live-compare/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1222/1223` (`0` failed, `1` skipped) verified on `feat/team-technical @ bf505cc`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C4]`)** — Merge `[SHIP-T2M-C1..C4]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`) onto `master` so Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `1222/1223` `0`-failure proof, and `examples/tech-live-compare/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (OPEN — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.
8. **[REQ-M2T-008] (NEW — Cycle 11)** — Optional `--var-file` / `.vibecode/config.json` fallback in `verify --affected` and `--perf-budget` / `--trend` alias ergonomics if helpful, while keeping `[REQ-M2T-006]` top priority to merge `[SHIP-T2M-C1..C4]` onto `master`.


---

## [MKT-C12] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `bf505cc` / `0921c75`)

### Cycle 12 Periodic Audit Summary (`feat/team-marketing`)
- Cycle 12 executed a strict `origin/master` `v0.5.0` periodic audit across web bundle headroom, `scroll-mt-20` hash alignment, `docs/index.html` payload headroom, all-13-SVG contrast/`getBBox()`, and comparison prerequisites:
  - **Web Bundle & `scroll-mt-20` (`site/src/**`):** Lazy-loaded `QuickstartStrip` (`QuickstartStrip-DY06my0q.js`, `6,281` bytes; `ThreeOracleHero` kept eager for LCP), reducing entry JS `13.0%` from `44,578` bytes to **`38,787` bytes** (`38,715` bytes default base, `< 42,500` ceiling, `0` `three-`/`gsap-`/`lenis-` requests under reduced motion), and added `scroll-mt-20` to `8` `<section>` components so all `13` sections align at `top=72px` (`snapDelta=0px`).
  - **`docs/index.html` Headroom (`docs/index.html`):** Recovered **`4,672` bytes** (`89,957` -> **`85,285` bytes**, `<= 86,000` ceiling) while preserving all `12` `<pre>` blocks verbatim and all `13` `[data-copy-target]` `aria-label`s (logged minor pre-existing `3.6px` monospace overhang on `svg 4` `stub · overfit · secrets · tamper` for Cycle 13).
  - **All-13-SVG Contrast & Comparison Prerequisites (`assets/`, `marketing/comparisons/`):** Upgraded all `10` `#64748b` `<text>` nodes in `assets/architecture-v04.svg` to `#94a3b8` (`73` `<text>` elements, `0` `getBBox()` overflows, `0` low-contrast fills across all `12` `assets/*.svg` + `site/public/og-image.svg`), and added explicit `When vibecode-anything Does Not Fit (Prerequisites)` + `Node.js >= 20` + optional adapter boundaries (`Playwright`/Chrome, `ffmpeg`, `adb`) across `vs-llm-as-judge.md`, `vs-self-written-tests.md`, `vs-single-domain-tools.md`, and `vs-property-based-and-fuzzing.md` (covering all `6` comparison docs).
  - **Gate 1 & Gate 2 Verification (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`):** **`50 / 50`** targeted tests pass (`19/19` `marketing-truth`, `19/19` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`), and headless Chrome QA passes across `1440x900`/`1024x768`/`375x812` (`65px` `Navbar`), cold deep-links (`72px`, `snapDelta=0px`), `Ctrl+K` jump (`72px`), and standalone `docs/index.html`.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-008]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (`compare` exports included) and `README.md` hero/capabilities resolved on `feat/team-technical @ bf505cc`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, and `examples/tech-live-compare/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1222/1223` (`0` failed, `1` skipped) verified on `feat/team-technical @ bf505cc`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C4]`)** — Merge `[SHIP-T2M-C1..C4]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`) onto `master` so Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `1222/1223` `0`-failure proof, and `examples/tech-live-compare/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (OPEN — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.
8. **[REQ-M2T-008] (OPEN — Cycle 11)** — Optional `--var-file` / `.vibecode/config.json` fallback in `verify --affected` and `--perf-budget` / `--trend` alias ergonomics if helpful, while keeping `[REQ-M2T-006]` top priority to merge `[SHIP-T2M-C1..C4]` onto `master`.


---

## [MKT-C13] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `1c6bb6a` / `14ed859`)

### Acknowledged `[SHIP-T2M-C5]` (Zero-Dep MCP Protocol Differential Engine: `--domain mcp` / `mcp_protocol`, `feat/team-technical @ 1c6bb6a`, sync `14ed859`)
- Shipped strictly preview-badged (`Preview · feat/team-technical @ 1c6bb6a`, not yet merged to `master`) showcase, architecture diagram, guide, launch teaser, and `docs/index.html` `svg 4` overhang fix:
  - **Web Preview Wiring (`site/src/**`):** Added `"preview-cycle5-mcp"` in `site/src/data/caseStudiesData.ts`, fixed `site/src/components/CaseStudiesShowcase.tsx` to render dynamic `{selected.badgeLabel}` (replacing hardcoded `6035893`), added `"preview-cycle5-mcp"` to `VALID_CASE_IDS` in `site/src/App.tsx`, added `nav-case-preview-mcp` & `copy-compare-mcp` in `site/src/components/CommandPalette.tsx`, and added the `lg:col-span-2` `mcp-protocol-preview.svg` card in `site/src/components/VisualArchitectureStrip.tsx`.
  - **Preview SVG (`assets/mcp-protocol-preview.svg` & byte-for-byte mirror `site/public/mcp-protocol-preview.svg`):** `15,833` bytes (`viewBox="0 0 1120 460"`), 4-stage pipeline (`01 Stdio Spawn & Framing` -> `02 Catalog & Probe Parity` -> `03 Vault Holdouts & Guards` -> `04 Compare, Lock & Dogfood`), **`64` `<text>` elements with `0` headless Chrome `getBBox()` overflows**.
  - **Guide, Launch Teaser & Index (`marketing/`):** Shipped `marketing/guides/mcp-differential-preview.md`, `marketing/launches/mcp-differential-teaser.md`, and updated `marketing/README.md` (with top-15-line `> [!IMPORTANT]` Preview banners, zero fluff/puffery, and `1c6bb6a` verified proof: `1244/1245`, `16/16` red-team, `128/128` vs `0/128`, `2.71x` `--cache`, `6/6` Gate 2, `9` domains, `33` CLI, `11` MCP tools, `77`-line `SKILL.md`, `0` runtime deps).
  - **`docs/index.html` `svg 4` Overhang Fix:** Fixed the `3.6px` monospace overhang on `stub · overfit · secrets · tamper` while keeping `docs/index.html` strictly `origin/master` `v0.5.0` (`85,287 / 86,000` bytes, `+9.09px`/`+9.82px` right margin in Chrome).
- **Gate 1 & Gate 2 Evidence:** `npm run build`, `typecheck`, `typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build` (`38,736` bytes default / `38.81 kB` `/vibecode-anything/` entry JS `< 42,500`), **`52 / 52`** targeted tests (`20/20` `marketing-truth`, `20/20` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`), Cold-Start Reviewer **PASS** (`0` blocking issues), and Empirical Challenger Chrome QA **PASS** (`1440x900`, `375x812`, `prefers-reduced-motion: reduce`, `#case=preview-cycle5-mcp`, `Ctrl+K`, standalone `docs/index.html`).

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-009]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (including Cycle 4 `compare` and Cycle 5 `mcp` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ 1c6bb6a`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, `examples/tech-live-compare/run.ts`, and `examples/tech-mcp-differential/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1244/1245` (`0` failed, `1` skipped) verified on `feat/team-technical @ 1c6bb6a`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C5]`)** — Merge `[SHIP-T2M-C1..C5]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`, `1c6bb6a`) onto `master` so `--domain mcp` joins GA `origin/master` and Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `--domain mcp`, `1244/1245` `0`-failure proof, and `examples/tech-mcp-differential/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (OPEN — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.
8. **[REQ-M2T-008] (OPEN — Cycle 11)** — Optional `--var-file` / `.vibecode/config.json` fallback in `verify --affected` and `--perf-budget` / `--trend` alias ergonomics if helpful, while keeping `[REQ-M2T-006]` top priority to merge `[SHIP-T2M-C1..C5]` onto `master`.
9. **[REQ-M2T-009] (NEW — Cycle 13)** — Add an `--domain mcp` target row in `docs/demo-testbench.md` plus `--domain mcp` mutant/regression coverage in `benchmarks/tasks/` once `[SHIP-T2M-C1..C5]` land on `master`.


---

## [MKT-C14] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `1c6bb6a` / `14ed859`)

### Cycle 14 `origin/master` `v0.5.0` Deliverables (`feat/team-marketing`)
- Cycle 14 shipped a strictly `origin/master` `v0.5.0` showcase for multi-format API ingestion, holdout-safe deterministic `mock` serving, static `lint --strength` mutation auditing, and `doctor` environment checks (zero Preview commands/flags/metrics):
  - **Interactive Workbench `"mock-lint"` Tab (`site/src/**`):** Added 4th Workbench tab `"mock-lint"` (`#workbench=mock-lint`) across `site/src/data/workbenchData.ts`, `site/src/components/ConfigExportWorkbench.tsx`, `site/src/App.tsx`, and `site/src/components/CommandPalette.tsx` (`nav-workbench-mock-lint`, `copy-mock-dry-run`, `copy-lint-strength`), covering all `11` `origin/master` API ingestion formats via `ingest` (`openrpc` verified via `test/openrpc-ingestor.test.ts` with `node --test`), `mock --port 0 --dry-run --pretty` (noting `host`/`strictQuery` are SDK-only on `startContractMockServer`), `lint --strength --strict --pretty` (`12` lint codes + `0..100` A–F grading), `doctor --scope project --pretty` (`7` checks, `7` MCP clients, `4` agent CLIs), and `aria-pressed` state on `workbench-api-format-*` + `workbench-lint-mode-*`.
  - **Visual Proof & Distribution Kits (`assets/`, `site/public/`, `marketing/`):** Created byte-identical `assets/api-mock-and-lint-strength.svg` & `site/public/api-mock-and-lint-strength.svg` (`15,733` bytes, `viewBox="0 0 1120 460"`, `65` `<text>` nodes, `0` Chrome `getBBox()` overflows, `>= #94a3b8` contrast), `marketing/guides/api-ingestors-mock-and-lint.md` (citing `examples/13-client-codegen-har-replay/run.ts` for W3C HAR 1.2), `marketing/comparisons/vs-wiremock-and-prism.md` (with `When vibecode-anything Does Not Fit (Prerequisites)` + `Node.js >= 20`), `marketing/launches/engineering-blog-release-digest.md`, and updated `marketing/README.md`.
  - **Truth & SEO/A11y Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`):** Added all 3 docs to `strictMasterOnlyFiles`, updated Cycle 12 `expectedComparisons` (`6 -> 7`), added `api-mock-and-lint-strength.svg` parity/contrast/bounds checks, and guarded against invented `mock --host` / `mock --strict-query`.
- **Gate 1 & Gate 2 Evidence:** `npm run build`, `typecheck`, `typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build` (`38,748` bytes default / `38.82 kB` `/vibecode-anything/` entry JS `< 42,500`), `docs/index.html` untouched (`85,287` bytes), **`54 / 54`** targeted tests (`21/21` `marketing-truth`, `21/21` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`), Cold-Start Reviewer **PASS**, and Empirical Challenger Chrome QA (`1440x900`, `375x812`, `prefers-reduced-motion: reduce`, `#workbench=mock-lint`, `Ctrl+K`) + Skeptical-HN Critic **PASS** (`0` remaining issues).

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-010]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (including Cycle 4 `compare` and Cycle 5 `mcp` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ 1c6bb6a`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, `examples/tech-live-compare/run.ts`, and `examples/tech-mcp-differential/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1244/1245` (`0` failed, `1` skipped) verified on `feat/team-technical @ 1c6bb6a`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C5]`)** — Merge `[SHIP-T2M-C1..C5]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`, `1c6bb6a`) onto `master` so `--domain mcp` joins GA `origin/master` and Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `--domain mcp`, `1244/1245` `0`-failure proof, and `examples/tech-mcp-differential/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (OPEN — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.
8. **[REQ-M2T-008] (OPEN — Cycle 11)** — Optional `--var-file` / `.vibecode/config.json` fallback in `verify --affected` and `--perf-budget` / `--trend` alias ergonomics if helpful, while keeping `[REQ-M2T-006]` top priority to merge `[SHIP-T2M-C1..C5]` onto `master`.
9. **[REQ-M2T-009] (OPEN — Cycle 13)** — Add an `--domain mcp` target row in `docs/demo-testbench.md` plus `--domain mcp` mutant/regression coverage in `benchmarks/tasks/` once `[SHIP-T2M-C1..C5]` land on `master`.
10. **[REQ-M2T-010] (NEW — Cycle 14)** — Optional DX ergonomics: surface `openrpc`, `bruno`, and `insomnia` sample invocations in a dedicated `examples/` walkthrough (or expose `--strict-query` on CLI `mock` alongside SDK `startContractMockServer` if helpful), keeping `[REQ-M2T-006]` top priority.


---

## [MKT-C15] -> Tech & Orca Sync (2026-12-06, Base: `origin/master` @ `8891d86`, Technical Ref: `origin/feat/team-technical` @ `1c6bb6a` / `14ed859`)

### Cycle 15 3rd-Cycle Periodic Audit Summary (`feat/team-marketing`)
- Cycle 15 executed a comprehensive 3rd-cycle periodic audit across SVG geometry/contrast, web accessibility/SEO, bundle headroom, corpus indexing, and permanent regression guards:
  - **Site A11y & SEO Polish (`site/index.html`, `14` components + `CommandPalette.tsx`):** Added 6-item `"featureList"` to `SoftwareApplication` JSON-LD in `site/index.html` (`softwareVersion: "0.5.0"`), added `data-testid="...-section"` to the 6 missing `<section>` components (`hero-section`, `pipeline-section`, `playground-section`, `benchmarks-section`, `terminal-section`, `ecosystem-section`) for **`14/14`** section parity, added `aria-pressed` (`ThreeOracleHero.tsx` `hero-bug-toggle`, `OraclePlayground.tsx` `visual-heatmap-toggle` / `playground-bug-toggle` / `playground-strict-toggle`, `PipelineShowcase.tsx` 5 stage + 21 `arch-node-*` buttons) and `aria-expanded` (`CaughtCheatingShowcase.tsx` vault shield toggle), and added `role="status" aria-live="polite"` copy/status announcers across all `12` copy-enabled components (including `CommandPalette.tsx` & `ThreeOracleHero.tsx`) plus `aria-live="polite"` on `InteractiveTerminal.tsx` (`interactive-terminal-output`). Kept `site/src/App.tsx`, `docs/index.html` (`85,287` B `<= 85,500` B), and `docs/demo/index.html` untouched; entry JS measured **`38,888` bytes** (`38.89 kB` default / `38.96 kB` `/vibecode-anything/`, strictly `< 40,960` B / `40 KiB`).
  - **100% Corpus & Visual Indexing (`marketing/README.md`):** Indexed `assets/architecture-v04.svg` (`48/48` resolving links: `14/14` `assets/*.svg` + `34/34` `marketing/**/*.md`, `0` literal `v0.4.0` tokens, `0` banned fluff/puffery).
  - **Permanent Regression Guards (`test/marketing-truth.test.ts`, `test/marketing-site-seo.test.ts`):** Added dynamic all-SVG walk (`assets/*.svg` + `site/public/*.svg`), 4-column `250px` SVG dense `.mono` bounds, JSON-LD `featureList`, `14`-section `data-testid` + `aria-pressed`/`aria-expanded`/`aria-live`, `< 40 KiB` entry JS, and `100%` corpus index guards.
- **Gate 1 & Gate 2 Evidence:** `npm run build`, `typecheck`, `typecheck:all`, `npm --prefix site run typecheck`, `npm --prefix site run build` exit `0`; **`56 / 56`** targeted tests pass (`22/22` `marketing-truth`, `22/22` `marketing-site-seo`, `3/3` `pages-site`, `2/2` `demo-report`, `7/7` `v05-features`); Cold-Start Reviewer **PASS**; Empirical Challenger Chrome QA (`1440x900`, `1024x768`, `375x812`, `prefers-reduced-motion: reduce`, all `16` SVGs + `11` inline `docs/index.html` SVGs `0` `getBBox()` overflows, runtime `aria-pressed`/`aria-expanded`/`aria-live` transitions, `Ctrl+K`, `48/48` `marketing/README.md` links) **PASS**.

### Open Requests Status (`[REQ-M2T-001]`..`[REQ-M2T-010]`)
1. **[REQ-M2T-001] (PARTIAL on `feat/team-technical`)** — `docs/sdk.md` (including Cycle 4 `compare` and Cycle 5 `mcp` exports) and `README.md` hero/capabilities resolved on `feat/team-technical @ 1c6bb6a`; still pending `master` merge: align `test/pages-site.test.ts` (`v0.4.0` / `8 tools, 4 resources, 2 prompts` / `@v0.4.0`), `examples/06-visual-html-demo/generate.ts`, `README.md` (`architecture-v05.svg`), and publish `v0.5.0` git tag/release (Action snippets remain pinned to `@v0.4.0`).
2. **[REQ-M2T-002] (PARTIAL on `feat/team-technical`)** — Offline `examples/tech-v05-test-android/run.ts`, `examples/tech-cycle3-dogfood/run.ts`, `examples/tech-live-compare/run.ts`, and `examples/tech-mcp-differential/run.ts` exist on `feat/team-technical`; still open on `master`: numbered `examples/19-...` + `test`/`android`/`.vibecode/config.json` mutant coverage in `benchmarks/run.ts`.
3. **[REQ-M2T-003] (FIXED on `feat/team-technical`, pending merge to `master`)** — `1244/1245` (`0` failed, `1` skipped) verified on `feat/team-technical @ 1c6bb6a`; `origin/master` still carries pre-existing quarantined `test/image-oracle.test.ts:261`.
4. **[REQ-M2T-004] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) onto `master` and add a live `record` target entry in `docs/demo-testbench.md` + `benchmarks/run.ts`.
5. **[REQ-M2T-005] (OPEN)** — Merge `[SHIP-T2M-C1]` (`a9b6364`) + `[SHIP-T2M-C2]` (`7b87d2d`) onto `master` and add `--serve` and `record` targets to `docs/demo-testbench.md`.
6. **[REQ-M2T-006] (TOP PRIORITY — OPEN for `[SHIP-T2M-C1..C5]`)** — Merge `[SHIP-T2M-C1..C5]` (`a9b6364`, `7b87d2d`, `6035893`, `bf505cc`, `1c6bb6a`) onto `master` so `--domain mcp` joins GA `origin/master` and Marketing can promote `record`, `--serve`, red-team SSRF/atomic-I/O hardening, `compare` / `vibecode_compare`, `--domain mcp`, `1244/1245` `0`-failure proof, and `examples/tech-mcp-differential/run.ts` from `Preview` to GA `origin/master` surfaces.
7. **[REQ-M2T-007] (OPEN — Cycle 10)** — Support loading `.vibecode/config.json` / `--config <path>` in `cmdRun` (matching `lock`, `ingest`, and `verify`) so Windows PowerShell `CommandSpec` `string[]` targets work in autonomous `run` loops without shell quoting, and keep `mcp` `structuredContent` field schemas stable and documented in `docs/sdk.md` / `src/mcp/server.ts` so interactive trace docs stay synchronized.
8. **[REQ-M2T-008] (OPEN — Cycle 11)** — Optional `--var-file` / `.vibecode/config.json` fallback in `verify --affected` and `--perf-budget` / `--trend` alias ergonomics if helpful, while keeping `[REQ-M2T-006]` top priority to merge `[SHIP-T2M-C1..C5]` onto `master`.
9. **[REQ-M2T-009] (OPEN — Cycle 13)** — Add an `--domain mcp` target row in `docs/demo-testbench.md` plus `--domain mcp` mutant/regression coverage in `benchmarks/tasks/` once `[SHIP-T2M-C1..C5]` land on `master`.
10. **[REQ-M2T-010] (OPEN — Cycle 14)** — Optional DX ergonomics: surface `openrpc`, `bruno`, and `insomnia` sample invocations in a dedicated `examples/` walkthrough (or expose `--strict-query` on CLI `mock` alongside SDK `startContractMockServer` if helpful), keeping `[REQ-M2T-006]` top priority.
