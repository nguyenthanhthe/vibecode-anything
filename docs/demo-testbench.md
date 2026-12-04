# Vibecode-Anything Autonomous Demo Testbench

Rotating pool of self-contained demo targets used when the scheduled improvement loop runs without manual user input. Pick the next unverified target in order (and wrap around after #6).

| # | Domain | Source Target | What It Tests | Last Tested |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `web` | `https://example.com` | Basic HTML/route landmarks, title, headings, HTTP fallback vs Playwright | done (2026-12-04: fixed `<p>` fallback landmark for minimal pages) |
| 2 | `api` | `https://jsonplaceholder.typicode.com/posts/1` | REST JSON schema inference, status codes, field parity | done (2026-12-04: preserve non-root endpoint path+query when ingesting single URL) |
| 3 | `cli` | `node -e "console.log(JSON.stringify({ok:true,items:[1,2,3]}))"` | CLI stdout JSON parity, exit codes, sandboxed probe | done (2026-12-04: 5/5 CLI probes, antiCheat, & JSON parity clean) |
| 4 | `web` | Local Vite/HTML 3D/scroll page in `os.tmpdir()` | SPA `networkidle`, `playwright-core` + Chrome discovery, scroll milestones | done (2026-12-04: use launchBrowser in image URL capture so playwright-core passes system Chrome executablePath) |
| 5 | `video` | Generated 4-second multi-scene `.mp4` via `ffmpeg` in `os.tmpdir()` | `ffmpeg` keyframe extraction, `--max-frames`, `dHash`/palette/timeline | done (2026-12-04: ffmpeg multi-scene ingest & verify passed 2/2 invariants, parity 1.0) |
| 6 | `image` | Generated 2-panel UI `.png` via Node PNG encoder in `os.tmpdir()` | Pure-Node PNG decode, SSIM, layout region IoU | done (2026-12-04: fixed `referencePath`/`candidatePath` metrics so `.vibecode/report.html` renders interactive Before/After PNG slider + Diff Heatmap) |

## Rules for Automated Runs
- Always run `ingest` and candidate builds inside a fresh `os.tmpdir()` directory — never pollute `D:/Project/vibecode-anything`.
- Fix **at most 1 concrete issue per run** in `D:/Project/vibecode-anything`.
- Before finishing, run `npm run typecheck && npm run typecheck:all && npm run build && npm test`.
- Never publish to npm, never create tags/releases, and never weaken tests or `.vibecode/contract.json`.
