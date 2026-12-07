import { Layers, Sparkles } from "lucide-react";

export function VisualArchitectureStrip() {
  const baseUrl = import.meta.env.BASE_URL;

  return (
    <section
      id="visual-architecture"
      data-testid="visual-architecture-strip"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-20"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-emerald-400">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Visual Proof Diagrams &amp; Architecture</span>
            </div>
            <h2 className="mt-2 text-2xl font-bold tracking-[-0.02em] text-slate-50 sm:text-4xl">
              Closed-loop verification, v0.5.0 domains &amp; technical branch previews
            </h2>
          </div>
          <span className="font-mono text-xs text-slate-400">
            Zero-external-asset SVGs · Inspectable offline
          </span>
        </div>

        {/* Live on master (v0.5.0 GA) */}
        <div className="mt-8">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-400">
              Live on master · v0.5.0 GA
            </span>
            <span className="font-mono text-xs text-slate-400">
              Verified on origin/master @ 8891d86
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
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

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
              <div>
                <div className="flex items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    Report Artifacts &amp; Triage Loop Anatomy
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on master
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}report-artifacts-anatomy.svg`}
                    alt="vibecode-anything v0.5.0 report artifacts anatomy diagram showing verify --strict --cache to .vibecode/last-report.json, report emitting HTML, SARIF 2.1.0, JUnit XML, SVG badge, PR Markdown, and diagnose --brief / flake triage loop"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </div>
              <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
                Turns <code className="font-mono text-cyan-300">.vibecode/last-report.json</code> into
                redacted HTML, SARIF 2.1.0, JUnit XML, SVG badge, and PR Markdown, feeding{" "}
                <code className="font-mono text-emerald-300">diagnose --brief</code> and{" "}
                <code className="font-mono text-emerald-300">flake</code>.
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
              <div>
                <div className="flex items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    Visual Reskin, WCAG 2.1 AA/AAA, Responsive &amp; 3x3 Spatial Triage
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on master
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}reskin-wcag-spatial-proof.svg`}
                    alt="vibecode-anything v0.5.0 proof diagram showing --mode reskin layout IoU parity (ssim=0.225 to regionIoU=1.00), WCAG 2.1 AA/AAA contrast audit (7.83:1 pass vs 1.41:1 COLOR_CONTRAST_FAIL), 3x3 spatial quadrant heatmap, and 390x844/768x1024/1440x900 responsive verification"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </div>
              <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
                Verifies dark/light theme migrations via{" "}
                <code className="font-mono text-cyan-300">--mode reskin</code>, pure-Node WCAG 2.1
                AA/AAA contrast, <code className="font-mono text-emerald-300">390x844</code> /{" "}
                <code className="font-mono text-emerald-300">768x1024</code> /{" "}
                <code className="font-mono text-emerald-300">1440x900</code> responsive breakpoints,
                and <code className="font-mono text-cyan-300">3x3</code> spatial heatmaps in{" "}
                <code className="font-mono text-emerald-300">diagnose --brief</code>.
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 sm:p-5">
              <div>
                <div className="flex items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    Skeptical-Engineer Tradeoffs, Vault Boundary &amp; Non-Fit Matrix
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on master
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}comparison-and-vault-tradeoffs.svg`}
                    alt="vibecode-anything v0.5.0 skeptical-engineer comparison matrix showing self-tests, LLM-as-judge, E2E/visual snapshots, API mocks, codegen, and scripts/fuzzers vs ~/.vibecode-vault/ holdouts, 128/128 vs 0/128 parity, and explicit non-fit boundaries"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </div>
              <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
                Contrasts <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts,{" "}
                <code className="font-mono text-emerald-300">128/128</code> vs{" "}
                <code className="font-mono text-rose-300">0/128</code> mutant catch rate, and{" "}
                <code className="font-mono text-cyan-300">--mode reskin</code> against single-layer tools,
                while documenting explicit <code className="font-mono text-slate-200">Node.js &gt;= 20</code> and non-fit boundaries.
              </figcaption>
            </figure>
          </div>
        </div>

        {/* Preview · feat/team-technical (8 preview diagrams) */}
        <div className="mt-10 border-t border-slate-800/80 pt-8">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold uppercase tracking-wider text-amber-300">
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Preview · feat/team-technical (Not Yet Merged to master)</span>
            </span>
            <span className="font-mono text-xs text-slate-400">
              Technical branch previews · [SHIP-T2M-C1] through [SHIP-T2M-C8]
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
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

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Managed Serve Lifecycle &amp; SSRF Guard ([SHIP-T2M-C2])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 7b87d2d</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}managed-serve-lifecycle.svg`}
                    alt="Preview diagram for feat/team-technical @ 7b87d2d showing managed --serve, --wait-on loopback SSRF and DNS-rebinding probe, secret-scrubbed contract verification, and process-tree teardown"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 7b87d2d, not yet merged to master):</strong>{" "}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything verify --serve &quot;node server.js&quot; --wait-on http://127.0.0.1:3000 --serve-timeout 15000 --strict
                  </code>{" "}
                  spawns shell-free servers, checks loopback readiness across 6 commands plus{" "}
                  <code className="font-mono text-cyan-200">flake --config</code>, and tears down the full process tree.
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Cycle 3 Red-Team Hardening &amp; Dogfood ([SHIP-T2M-C3])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 6035893</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}redteam-hardening-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ 6035893 showing SSRF redirect/DNS pinning, bounded HTTP/WS streams, O_NOFOLLOW atomic writes, secret/prototype scrubbing, 20/20 red-team locks, -214 net lines, and offline dogfood"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 6035893, not yet merged to master):</strong>{" "}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    examples/tech-cycle3-dogfood/run.ts
                  </code>{" "}
                  chains <code className="font-mono text-cyan-200">record --serve</code>,{" "}
                  <code className="font-mono text-cyan-200">verify --strict</code>,{" "}
                  <code className="font-mono text-cyan-200">lint --strength</code>,{" "}
                  <code className="font-mono text-cyan-200">diagnose</code>,{" "}
                  <code className="font-mono text-cyan-200">flake --target http://127.0.0.1:4000</code>,{" "}
                  <code className="font-mono text-cyan-200">export-tests</code>, and{" "}
                  <code className="font-mono text-cyan-200">report</code> (
                  <code className="font-mono text-cyan-200">--sarif</code>,{" "}
                  <code className="font-mono text-cyan-200">--junit</code>,{" "}
                  <code className="font-mono text-cyan-200">--badge</code>,{" "}
                  <code className="font-mono text-cyan-200">--markdown</code>), backed by 20/20 red-team
                  locks, -214 net lines, 1201/1202 <code className="font-mono text-slate-200">npm test</code>,
                  and 379/379 <code className="font-mono text-slate-200">docs/sdk.md</code>.
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Instant Live A/B Compare ([SHIP-T2M-C4])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ bf505cc</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}live-compare-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ bf505cc showing vibecode-anything compare comparing live --ref and --target in an isolated scratch workspace with --normalize modes and optional --save graduation"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ bf505cc, not yet merged to master):</strong>{" "}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything compare --ref &quot;node ./old.mjs&quot; --target &quot;node ./new.mjs&quot; --normalize crlf,ansi,timestamps,paths,trim --save --strict
                  </code>{" "}
                  compares live targets in ephemeral scratch dirs with <code className="font-mono text-cyan-200">--target-map</code>,{" "}
                  <code className="font-mono text-cyan-200">--serve</code>/<code className="font-mono text-cyan-200">--wait-on</code>, and{" "}
                  <code className="font-mono text-cyan-200">vibecode_compare</code> (1222/1223 <code className="font-mono text-slate-200">npm test</code>, 2.74x cache).
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Zero-Dep MCP Protocol Differential Engine ([SHIP-T2M-C5])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 1c6bb6a</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}mcp-protocol-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ 1c6bb6a showing --domain mcp NDJSON and Content-Length framing, initialize/tools/resources/prompts probes, 4 ~/.vibecode-vault/ holdouts, prototype-pollution guards, and compare --domain mcp"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 1c6bb6a, not yet merged to master):</strong>{" "}
                  {/* Preview · feat/team-technical @ 1c6bb6a (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything compare --domain mcp --ref &quot;node ./old-mcp.mjs&quot; --target &quot;node ./new-mcp.mjs&quot; --normalize crlf,ansi,timestamps,paths,trim --pretty
                  </code>{" "}
                  plus <code className="font-mono text-cyan-200">examples/tech-mcp-differential/run.ts</code> (16/16 red-team tests, 1244/1245{" "}
                  <code className="font-mono text-slate-200">npm test</code>, 9 domains with <code className="font-mono text-cyan-200">+mcp</code>, 33 CLI, 11 MCP tools, 0 runtime deps).
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Cycle 6 Red-Team &amp; Config Argv ([SHIP-T2M-C6])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 2a4951f</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}cycle6-redteam-config-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ 2a4951f showing run/watch/flake --config CommandSpec string[] argv parity, verify --affected --config, 23/23 red-team locks, 1272/1273 npm test, 695/695 docs/sdk.md exports, and 3.5x cache speedup"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 2a4951f, not yet merged to master):</strong>{" "}
                  {/* Preview · feat/team-technical @ 2a4951f (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything run --config .vibecode/config.json --strict
                  </code>{" "}
                  and{" "}
                  {/* Preview · feat/team-technical @ 2a4951f (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything verify --affected --config .vibecode/config.json
                  </code>{" "}
                  with 23/23 red-team locks, 1272/1273 <code className="font-mono text-slate-200">npm test</code>, 695/695{" "}
                  <code className="font-mono text-slate-200">docs/sdk.md</code>, and 3.5x{" "}
                  <code className="font-mono text-cyan-200">--cache</code>.
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Zero-Dep Streaming &amp; WebSocket Differential Engine ([SHIP-T2M-C7])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 3f9767f</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}stream-ws-differential-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ 3f9767f showing --domain stream for SSE, NDJSON, and RFC 6455 WebSocket ws:// and wss://, compare --domain stream, record, mock --strict-query, export-tests, 20/20 red-team locks, and 1303/1304 npm test"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 3f9767f, not yet merged to master):</strong>{" "}
                  {/* Preview · feat/team-technical @ 3f9767f (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything compare --domain stream --ref &quot;http://localhost:3001/events&quot; --target &quot;http://localhost:3002/events&quot; --normalize timestamps,trim --pretty
                  </code>{" "}
                  and{" "}
                  {/* Preview · feat/team-technical @ 3f9767f (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything mock --port 0 --strict-query --pretty
                  </code>{" "}
                  plus bounded <code className="font-mono text-cyan-200">record</code>,{" "}
                  <code className="font-mono text-cyan-200">export-tests</code>, and{" "}
                  <code className="font-mono text-cyan-200">ws://</code> auto-detection (20/20 red-team, 1303/1304{" "}
                  <code className="font-mono text-slate-200">npm test</code>, 10 domains with{" "}
                  <code className="font-mono text-cyan-200">+stream</code>).
                </span>
              </figcaption>
            </figure>

            <figure className="glass-panel flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border-amber-500/35 p-4 sm:p-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    Async Job Polling, Webhook Callback &amp; HMAC Engine ([SHIP-T2M-C8])
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>Preview · feat/team-technical @ 0b830f7</span>
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${baseUrl}async-webhook-poll-preview.svg`}
                    alt="Preview diagram for feat/team-technical @ 0b830f7 showing zero-source ingest --domain api --flow, step.poll, 127.0.0.1:0 step.callback with {{callback.url}} (1 MiB 413 / 64-queue 429), step.hmacSign and callback.hmac (raw/github/stripe), mock --strict-query, export-tests, verify --fs-diff, and diff --with"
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
                  <strong className="font-mono text-amber-300">Preview (feat/team-technical @ 0b830f7, not yet merged to master):</strong>{" "}
                  {/* Preview · feat/team-technical @ 0b830f7 (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force
                  </code>{" "}
                  plus{" "}
                  {/* Preview · feat/team-technical @ 0b830f7 (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything diff --with ./candidate-contract.json --strict --pretty
                  </code>{" "}
                  and{" "}
                  {/* Preview · feat/team-technical @ 0b830f7 (not yet merged to master) */}
                  <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-cyan-200">
                    vibecode-anything verify --target &quot;node ./cli.mjs&quot; --fs-diff --strict
                  </code>{" "}
                  (15/15 red-team, 1324/1325 <code className="font-mono text-slate-200">npm test</code>, 1.91x{" "}
                  <code className="font-mono text-cyan-200">--cache</code>).
                </span>
              </figcaption>
            </figure>
          </div>
        </div>
      </div>
    </section>
  );
}
