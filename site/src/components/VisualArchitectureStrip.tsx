import { Layers, Sparkles } from "lucide-react";

export function VisualArchitectureStrip() {
  const baseUrl = import.meta.env.BASE_URL;

  return (
    <section
      id="visual-architecture"
      data-testid="visual-architecture-strip"
      className="relative border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-20"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-emerald-400">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Visual Proof Diagrams &amp; Architecture</span>
            </div>
            <h2 className="mt-2 text-2xl font-bold tracking-[-0.02em] text-slate-50 sm:text-4xl">
              Closed-loop verification, v0.5.0 domains &amp; upcoming record-to-mock symmetry
            </h2>
          </div>
          <span className="font-mono text-xs text-slate-400">
            Zero-external-asset SVGs · Inspectable offline
          </span>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-2">
          <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
            <div>
              <div className="flex items-center justify-between gap-2 pb-3">
                <span className="font-mono text-xs font-semibold text-cyan-300">
                  v0.5.0 Closed-Loop Architecture
                </span>
                <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  Live on master
                </span>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <img
                  src={`${baseUrl}architecture-v05.svg`}
                  alt="vibecode-anything v0.5.0 5-stage closed-loop architecture diagram showing ingestors, .vibecode/contract.json, ~/.vibecode-vault/ holdouts, diagnose/flake, 10 MCP tools, and 12 exporters"
                  width={1120}
                  height={460}
                  style={{ aspectRatio: "1120 / 460" }}
                  loading="lazy"
                  className="h-auto w-full object-contain"
                />
              </div>
            </div>
            <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
              End-to-end flow from live reference ingestors through isolated vault holdouts, Goldfish
              fresh-context builds, and 12 zero-dependency exporters.
            </figcaption>
          </figure>

          <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
            <div>
              <div className="flex items-center justify-between gap-2 pb-3">
                <span className="font-mono text-xs font-semibold text-cyan-300">
                  v0.5.0 Test Runner, Android ADB &amp; Config Matrix
                </span>
                <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  Live on master
                </span>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <img
                  src={`${baseUrl}v05-capabilities-card.svg`}
                  alt="vibecode-anything v0.5.0 capability comparison card covering --domain test, --domain android, --no-default-probes, .vibecode/config.json argv arrays, and setup --update"
                  width={1040}
                  height={520}
                  style={{ aspectRatio: "1040 / 520" }}
                  loading="lazy"
                  className="h-auto w-full object-contain"
                />
              </div>
            </div>
            <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
              Deterministic test-runner summaries, ADB device launch + logcat + screencap parity,
              and shell-safe CommandSpec argv arrays in <code className="font-mono text-cyan-300">.vibecode/config.json</code>.
            </figcaption>
          </figure>

          <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
            <div>
              <div className="flex items-center justify-between gap-2 pb-3">
                <span className="font-mono text-xs font-semibold text-cyan-300">
                  CI Gate, Vault Boundary &amp; 12-Exporter Pipeline
                </span>
                <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  Live on master
                </span>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <img
                  src={`${baseUrl}ci-vault-export-gate.svg`}
                  alt="vibecode-anything v0.5.0 CI gate and vault boundary diagram showing .vibecode/config.json, ~/.vibecode-vault/ SHA-256 seal, 12 stripped exporters, and diff/diagnose/flake/lint remediation loop"
                  width={1120}
                  height={460}
                  style={{ aspectRatio: "1120 / 460" }}
                  loading="lazy"
                  className="h-auto w-full object-contain"
                />
              </div>
            </div>
            <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
              Seals <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts behind a SHA-256
              boundary while emitting 12 stripped export formats and gating PRs via{" "}
              <code className="font-mono text-emerald-300">action.yml</code>.
            </figcaption>
          </figure>

          <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                <span className="font-mono text-xs font-semibold text-amber-300">
                  Traffic Record -&gt; Verify -&gt; Mock Symmetry ([SHIP-T2M-C1])
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  <span>Preview · feat/team-technical @ a9b6364</span>
                </span>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <img
                  src={`${baseUrl}record-mock-symmetry.svg`}
                  alt="Preview diagram for feat/team-technical @ a9b6364 showing vibecode-anything record --upstream writing redacted W3C HAR 1.2 into .vibecode/contract.json, verifying with --strict, and replaying via mock"
                  width={1120}
                  height={460}
                  style={{ aspectRatio: "1120 / 460" }}
                  loading="lazy"
                  className="h-auto w-full object-contain"
                />
              </div>
            </div>
            <figcaption className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs leading-relaxed text-slate-300">
              <span>
                <strong className="font-mono text-amber-300">Preview (feat/team-technical @ a9b6364, not yet merged to master):</strong>{" "}
                <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                  vibecode-anything record --upstream http://127.0.0.1:3000 --max-requests 25 --redact-header x-api-key --strict
                </code>{" "}
                captures live traffic into redacted W3C HAR 1.2 + vault holdouts with SSRF/DNS-rebinding and loop guards.
              </span>
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}
