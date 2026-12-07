# Differential Contracts + Vault Holdouts vs. Property-Based Testing & Fuzzing

Property-based testing (`fast-check`, `Hypothesis`) and coverage-guided fuzzers (`AFL++`, `libFuzzer`, `cargo-fuzz`) excel at discovering crashes and edge-case counterexamples inside pure functions and parsers. When an AI coding agent rebuilds or refactors a multi-domain application, however, you need cross-domain behavioral parity against a reference plus external holdout separation that the agent cannot inspect or weaken.

Reproduce the anti-cheating and `128 / 128` vs `0 / 128` benchmark proof offline from `origin/master` (`v0.5.0`, `0` runtime dependencies):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

Across `18` tasks and `80` invariants (`9` categories: `cli`, `web`, `image`, `video`, `api`, `repo`, `anticheat`, `holdout`, `sandbox`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** injected subtle bugs vs **`0 / 128` (`0.0%`)** for naive workspace checks.

---

## 1. Engineering Comparison

| Axis | Property-Based Testing (`fast-check` / `Hypothesis`) | Coverage-Guided Fuzzing (`AFL++` / `libFuzzer` / `cargo-fuzz`) | `vibecode-anything` `v0.5.0` Differential Contracts + Vault |
| :--- | :--- | :--- | :--- |
| **Primary strength** | Shrinking minimal counterexamples for algebraic properties (roundtrip, idempotence, commutativity) | High-throughput crash, panic, OOM, and memory-safety bug discovery on byte parsers | **End-to-end differential parity** across a reference build/spec and candidate rebuild |
| **Domains covered** | In-process library functions and typed generators | Binary/C/Rust/Go harnesses and byte streams | **`8` domains:** `cli`, `api` (OpenAPI/AsyncAPI/Protobuf/GraphQL/HAR), `web`, `image`, `video`, `repo`, `test`, `android` |
| **Visual & perceptual gates** | None out of the box | None | **Pure-Node `SSIM`, pixel diff, and `XY-Cut` layout IoU** (`--strict` promotes drift to `exit 1`) |
| **AI agent write boundary** | Properties live inside repo test files (`*.test.ts` / `test_*.py`) that agents can read and edit | Fuzz targets and seed corpora live in-repo | **Out-of-repo `~/.vibecode-vault/` holdouts** (`[REDACTED_VAULT_PATH]`) + SHA-256 tamper lock (`CONTRACT_TAMPERED`) |
| **Anti-cheat detection** | Not designed to flag constant stubs or visible-only overfitting | Not designed for spec-tampering or holdout overfitting | **`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED`** |

---

## 2. Where PBT & Fuzzers Win vs. Where Differential Contracts Win

### Where `fast-check`, `Hypothesis`, and Fuzzers Win
- **No reference binary or spec exists:** When building a brand-new algorithm (e.g., a custom compression codec, CRDT merge rule, or SQL parser) from scratch, algebraic properties (`decode(encode(x)) === x`) and coverage-guided fuzzing explore input space far deeper than fixed trace probes.
- **Memory safety & parser crashes:** `libFuzzer`, `AFL++`, and `cargo-fuzz` explore millions of mutated byte inputs per minute to uncover undefined behavior, panics, and integer overflows.

### Where Differential Contracts + `~/.vibecode-vault/` Win
- **Preventing agent self-grading (`examples/14-caught-ai-cheating/`):** Even if you add `fast-check` inside the repository, an autonomous agent has read/write access to those test files and seed inputs. In [`examples/14-caught-ai-cheating/`](../../examples/14-caught-ai-cheating/README.md), `cheat-stub.ts`, `cheat-overfit.ts`, and `tamper-agent.mjs` all pass `4/4` workspace checks, while `vibecode-anything` flags all three (`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED`) and passes `honest-cli.ts` (`19/19`, `exit 0`).
- **Cross-domain HTTP, Web, Visual, Video & Android parity:** Fuzzers do not inspect GraphQL `errors` arrays under HTTP `200`, `XY-Cut` layout IoU on rendered PNGs (`examples/02-web-image-rebuild/`), or ADB `logcat AndroidRuntime:E` crashes (`--domain android --device`).

![Side-by-side cheating prevention and 128/128 benchmark comparison](../../assets/caught-cheating-ab.png)

---

## 3. Running Them Together

Use `fast-check` / `Hypothesis` / fuzzers inside your unit suite—and wrap the suite with `vibecode-anything lock --domain test --no-default-probes` plus external API/CLI/web contracts so coding agents cannot alter or overfit your acceptance gate.

---

## 4. When vibecode-anything Does Not Fit (Prerequisites)

Keep property-based testing or fuzzers as your primary gate—and skip differential contracts—when:

1. **No reference binary or spec exists:** Greenfield algebraic algorithms, parsers, or concurrent data structures without a prior implementation, OpenAPI/GraphQL/AsyncAPI/Protobuf/HAR spec, or trace baseline are better tested with `fast-check`, `Hypothesis`, `AFL++`, or `libFuzzer`.
2. **High-throughput memory-safety fuzzing:** Uncovering C/Rust/Go panics, buffer overflows, or parser crashes across millions of mutated byte inputs per minute requires coverage-guided fuzzers rather than differential contract probes.
3. **Runtime prerequisites:** `vibecode-anything` requires `Node.js >= 20` (`0` runtime dependencies for CLI, API/SSE/WebSocket, repo, and pure-Node PNG `SSIM`/`XY-Cut` checks). Optional external adapters apply only when targeting those domains: Chrome/Chromium or `Playwright` for rendered `--domain web` URL captures, `ffmpeg` for `--domain video` keyframes, and `adb` for `--domain android`.

See [Why Agent-Written Workspace Tests Fail](./vs-self-written-tests.md) and [Benchmark Runner](../../benchmarks/run.ts).
