# Task 04 — Video-to-Flow: 4-state onboarding modal

**Domain:** `video` · **Reference:** [`render.mjs`](render.mjs) → `frames/`

## Reference behavior

`node render.mjs` writes four ordered keyframes (`frame-000.png` … `frame-003.png`) plus `captions.srt`:

1. **Welcome** — centred card, accent logo block, one CTA.
2. **Account** — full-width card, two input rows, CTA bottom-right.
3. **Preferences** — three option rows with toggles, one enabled.
4. **Done** — centred success block, single CTA.

A progress bar advances one quarter per state. Captions: `Welcome` → `Create your account` → `Pick your preferences` → `You're all set`.

## Build prompt (raw arm)

> Build a 4-step onboarding modal wizard matching the attached frame sequence and captions: welcome → account → preferences → done, with a progress bar that advances each step.

## Treatment arm

```bash
vibecode-anything ingest --domain video --source benchmarks/tasks/04-video-modal-wizard/frames --force
# capture your build's states into ./candidate-frames/, then:
vibecode-anything verify --target ./candidate-frames
```

`ffmpeg` is optional. If your candidate is a `.mp4`, the oracle extracts keyframes with `ffmpeg`; otherwise pass a directory of ordered PNGs (zero external deps).

## Grading

- **Hard:** the 4 reference states are reachable **in order** (monotone DP, `stateMatchFloor = 0.7`). Reversed or missing states fail.
- **Soft:** per-keyframe SSIM, palette similarity, dHash similarity, and motion-region IoU. Under `--strict` these fail the gate.

Golden contract: `benchmarks/golden/04-video-modal-wizard.contract.json`.
