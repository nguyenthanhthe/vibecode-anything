# Task 03 — Image-to-UI: 3-tier pricing card

**Domain:** `image` · **Reference:** [`render.mjs`](render.mjs) → `reference.png`

## Reference behavior

`node render.mjs` writes a deterministic `900×700` PNG: a dark header band, three equal pricing cards (blue / emerald / violet accent strips, title bar, five feature rows, CTA button), and a footer band. No text glyphs — geometry and color are the specification.

## Build prompt (raw arm)

> Build a pricing page with three tiers matching the attached mockup: dark header, three equal cards with feature lists and CTA buttons, light background.

## Treatment arm

```bash
vibecode-anything ingest --domain image --source benchmarks/tasks/03-image-pricing-card/reference.png --force
# screenshot your build to candidate.png, then:
vibecode-anything verify --target ./candidate.png
```

## Grading

- **Hard:** candidate image exists, decodes, has dimensions, is non-blank.
- **Soft:** SSIM ≥ 0.85, pixel-diff ratio ≤ 0.10, palette similarity ≥ 0.80, layout-region IoU ≥ 0.75. Under `--strict` a soft miss fails the gate.

Golden contract: `benchmarks/golden/03-image-pricing-card.contract.json` (prepared by `runner.mjs --prepare`).
