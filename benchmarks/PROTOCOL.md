# A/B Benchmark Protocol — raw prompting vs. `vibecode-anything`

## Hypothesis

Giving a coding agent an executable `.vibecode/contract.json` plus a Differential Oracle:

1. raises **first-pass** and **final** hard behavioral parity,
2. lowers the **false-done rate** (agent says "done" while behavior is wrong),
3. reduces **human interventions** and **iterations to gate**,
4. at a measurable cost in wall-clock time and tokens.

The benchmark exists to falsify (1)–(3) honestly, including reporting when the treatment is slower or no better.

## Reference tasks

| # | Task | Domain | Reference | Hard checks (prepared) | Soft checks |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 01 | `01-cli-csv-tool` | `cli` | `reference.ts` | auto-probes: help, `-h`, `--version`, unknown flag, no args + explicit `filter`, `stats`, `json`, bad column, empty stdin | none |
| 02 | `02-web-kanban-mini` | `web` | `server.ts` (ephemeral loopback) | `web_route` for `/` and `/board` (status, title, landmarks) | landmark bounding boxes when Playwright is present |
| 03 | `03-image-pricing-card` | `image` | `render.ts` → `reference.png` | exists, decodes, dimensions, non-blank | SSIM, pixel-diff ratio, palette similarity, layout-region IoU |
| 04 | `04-video-modal-wizard` | `video` | `render.ts` → `frames/` + `captions.srt` | 4-state monotone order at `stateMatchFloor` | per-keyframe SSIM, palette, dHash, motion-region IoU |
| 06 | `06-repo-sdk-exports` | `repo` | `reference/` (`package.json`, `src/index.mjs`, `src/helpers.mjs`) | `repo_exports`: required package files + exported symbol names & kinds | none |

The plan's larger counts (e.g. "12 hard invariants" for task 01) are reached by the CLI auto-prober on the prepared contract; the exact count is recorded in `benchmarks/golden/<task>.report.json`.

## Controls

- **Same agent + model + system prompt** in both arms. Record provider/model/settings per run.
- **Fresh checkout/worktree per run**, seeded from the task's starter directory.
- **Turn cap:** `maxTurns = 15` per run.
- **Trials:** `N >= 3` per task per arm. Report mean and n; never a single run.
- **Same tools available** except the treatment arm additionally gets `vibecode-anything` (CLI or MCP).

## Arms

| Arm | Receives |
| :--- | :--- |
| `raw` | The raw reference (CLI docs / live URL / PNG / frames) + prose prompt from `TASK.md`. No contract, no oracle. |
| `vibecode` | The same reference + prompt, and may run `vibecode-anything ingest` / `verify` (or the MCP tools) until the gate passes or the turn cap is hit. |

## Grading (blinded, held-out)

1. Before any run, `node benchmarks/runner.ts --prepare` ingests each reference into `benchmarks/golden/<task>.contract.json` and records a self-check report.
2. Agents **never** see or edit the golden directory. Both arms' final builds are graded against the same frozen golden contract.
3. Grading a build: run `vibecode-anything verify --target <build-target>` with the golden contract copied into the build workspace (or via `verifyContract` programmatically), and record the metrics below.
4. Run order across arms is interleaved to reduce drift (warm caches, time-of-day, model updates).

> Environment note: goldens are **environment-pinned**. Preparing with/without Playwright, `sharp`, or `ffmpeg` changes which invariants exist. Prepare once per environment and grade all runs in that environment against it.

## Metrics

| Metric | Definition |
| :--- | :--- |
| `firstPassHardParity` | `hard.passed / hard.evaluated` on the agent's **first** declared-complete build. |
| `finalHardParity` | Hard parity of the final build at completion (or turn cap). Gate-passing requires `1.0`. |
| `finalSoftScore` | Mean soft score in `[0,1]` (`soft.meanScore`) of the final build. |
| `falseDone` | `true` when the agent claimed done while `finalHardParity < 1.0` (or the gate did not pass). |
| `iterationsToGate` | Count of verify→fix cycles until `gate.passed === true`; `null` if never. |
| `humanInterventions` | Corrections the user had to supply (0 in automated runs; tracked manually in live trials). |
| `wallClockSec` | Wall-clock seconds from prompt to declared completion. |
| `totalTokens` | Input + output tokens reported by the provider for the run (if available); `null` otherwise. |

## Result files

Each run is one JSON object (a single object, an array, or `{ "runs": [...] }`), stored anywhere under the results directory, e.g. `<results>/01-cli-csv-tool/raw/run-1.json`:

```json
{
  "task": "01-cli-csv-tool",
  "arm": "raw",
  "trial": 1,
  "model": "provider/model",
  "firstPassHardParity": 0.5,
  "finalHardParity": 1.0,
  "finalSoftScore": 0.93,
  "falseDone": false,
  "iterationsToGate": 4,
  "humanInterventions": 0,
  "wallClockSec": 312.4,
  "totalTokens": 41000
}
```

`falseDoneRate` (0–1) is accepted in place of the boolean `falseDone`.

## Running

```bash
node benchmarks/runner.ts --list
node benchmarks/runner.ts --prepare                 # all tasks
node benchmarks/runner.ts --prepare --task 04-video-modal-wizard
node benchmarks/runner.ts --results ./bench-results # → benchmarks/summary.json + tables
```

The runner prints two Markdown tables (parity + cost) for raw vs. `vibecode`, with Δ = treatment − control, plus an `overall` row. Missing arm/task cells render as `—` and are never imputed. Malformed result files are skipped and listed under `warnings` in `summary.json`.

## Reporting rules

- Report **n**, means, and the prepared contract's invariant counts. Do not drop failed runs.
- A treatment win on hard parity with a cost regression is still a win on correctness; report both.
- A treatment that is **not** better must be reported as such. The harness is only useful if it can lose.
- Keep the raw prompts (`TASK.md`) and the exact model/version with the results.
