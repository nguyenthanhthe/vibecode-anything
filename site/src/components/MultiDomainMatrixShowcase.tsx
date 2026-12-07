import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Layers,
  Link2,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import {
  MULTIDOMAIN_MATRIX_SCENARIOS,
  type MultiDomainMatrixId,
} from "../data/multiDomainMatrixData";

interface MultiDomainMatrixShowcaseProps {
  activeId: MultiDomainMatrixId;
  onSelectId: (id: MultiDomainMatrixId) => void;
}

export function MultiDomainMatrixShowcase({
  activeId,
  onSelectId,
}: MultiDomainMatrixShowcaseProps) {
  const [checkIdx, setCheckIdx] = useState(0);
  const [copiedKey, setCopiedKey] = useState<"cmd" | "link" | "output" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeScenario =
    MULTIDOMAIN_MATRIX_SCENARIOS.find((item) => item.id === activeId) ??
    MULTIDOMAIN_MATRIX_SCENARIOS[0];

  useEffect(() => {
    setCheckIdx(0);
  }, [activeScenario.id]);

  const clampedIdx = Math.min(
    checkIdx,
    Math.max(0, activeScenario.checks.length - 1)
  );
  const activeCheck = activeScenario.checks[clampedIdx];

  const triggerCopied = (key: "cmd" | "link" | "output") => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const handleCopyCommand = () => {
    triggerCopied("cmd");
    try {
      void navigator.clipboard?.writeText(activeScenario.command)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyDeepLink = () => {
    window.history.replaceState(null, "", `#matrix=${activeScenario.id}`);
    triggerCopied("link");
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyOutput = () => {
    triggerCopied("output");
    try {
      void navigator.clipboard?.writeText(activeCheck?.output ?? "")?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % MULTIDOMAIN_MATRIX_SCENARIOS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + MULTIDOMAIN_MATRIX_SCENARIOS.length) %
        MULTIDOMAIN_MATRIX_SCENARIOS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = MULTIDOMAIN_MATRIX_SCENARIOS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectId(MULTIDOMAIN_MATRIX_SCENARIOS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const statusPillStyle = (status: "pass" | "fail" | "skipped") => {
    switch (status) {
      case "pass":
        return "border-emerald-500/45 bg-emerald-950/35 text-emerald-300";
      case "fail":
        return "border-rose-500/45 bg-rose-950/35 text-rose-200";
      case "skipped":
        return "border-amber-500/45 bg-amber-950/35 text-amber-200";
    }
  };

  return (
    <section
      id="multidomain-matrix"
      data-testid="multidomain-matrix-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-24"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Multi-Domain Target-Map, Streams, Perf &amp; Impact Matrix · v0.5.0 GA</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Route <code className="font-mono text-cyan-300">--target-map</code> across domains, streams &amp; impact
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Inspect 5 verified <code className="font-mono text-emerald-300">origin/master</code> workflows:
              secret-scrubbed <code className="font-mono text-cyan-300">--var</code> + static{" "}
              <code className="font-mono text-slate-200">web_ui_states</code>, SSE/NDJSON &amp; RFC 6455 WebSocket,
              uncached <code className="font-mono text-slate-200">perf_budget</code> +{" "}
              <code className="font-mono text-slate-200">status --trends</code>,{" "}
              <code className="font-mono text-cyan-300">--mode reskin</code> WCAG 2.1, and transitive{" "}
              <code className="font-mono text-emerald-300">--affected</code> + <code className="font-mono text-emerald-300">--concurrency 1..8</code>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyDeepLink}
              data-testid="multidomain-copy-link"
              aria-label={`Copy deep link to ${activeScenario.tabLabel}`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-[#0A0F18] px-3.5 py-2 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
            >
              {copiedKey === "link" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Link copied</span>
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                  <span>Copy deep link</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleCopyCommand}
              data-testid="multidomain-copy-cmd"
              aria-label={`Copy ${activeScenario.tabLabel} CLI command`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/70 hover:bg-emerald-500/20"
            >
              {copiedKey === "cmd" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                  <span>Command copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                  <span>Copy CLI command</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* WAI-ARIA Scenario Tablist */}
        <div
          role="tablist"
          aria-label="Multi-domain target-map and impact scenarios"
          className="mt-8 flex flex-wrap gap-2"
        >
          {MULTIDOMAIN_MATRIX_SCENARIOS.map((scenario, idx) => {
            const active = scenario.id === activeScenario.id;
            return (
              <button
                key={scenario.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`multidomain-matrix-tab-${scenario.id}`}
                aria-selected={active}
                aria-controls="multidomain-matrix-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`multidomain-matrix-tab-${scenario.id}`}
                onClick={() => onSelectId(scenario.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-xs font-semibold transition-colors ${
                  active
                    ? "border-cyan-400/75 bg-cyan-950/35 text-cyan-200"
                    : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                <Terminal className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                <span>{scenario.tabLabel}</span>
              </button>
            );
          })}
        </div>

        {/* Tabpanel */}
        <div
          role="tabpanel"
          id="multidomain-matrix-panel"
          aria-labelledby={`multidomain-matrix-tab-${activeScenario.id}`}
          tabIndex={0}
          className="glass-panel mt-5 overflow-hidden rounded-2xl border border-slate-800/90"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
            <div className="max-w-3xl">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-lg font-bold text-slate-50">{activeScenario.title}</h3>
                <span className="rounded-md border border-emerald-500/45 bg-emerald-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-200">
                  {activeScenario.verdictBadge}
                </span>
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                {activeScenario.subtitle}
              </p>
            </div>
            <span className="rounded-lg border border-slate-800 bg-[#05070B] px-3 py-1.5 font-mono text-[11px] text-cyan-300">
              {activeScenario.exampleRef}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 p-5 sm:p-6 lg:grid-cols-12">
            {/* Left Column: Commands & 1-Based Check Selector */}
            <div className="space-y-4 lg:col-span-5">
              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Primary CLI Invocation
                </div>
                <pre className="precision-scroll mt-2 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-3 font-mono text-xs leading-5 text-cyan-200 whitespace-pre-wrap break-all">
                  <code>{activeScenario.command}</code>
                </pre>
              </div>

              {activeScenario.secondaryCommand && (
                <div>
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Paired Verify / Triage Command
                  </div>
                  <pre className="precision-scroll mt-2 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-3 font-mono text-xs leading-5 text-emerald-200 whitespace-pre-wrap break-all">
                    <code>{activeScenario.secondaryCommand}</code>
                  </pre>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Verified Oracle Checks
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    Check {clampedIdx + 1} / {activeScenario.checks.length}
                  </span>
                </div>

                <div className="mt-2 space-y-2">
                  {activeScenario.checks.map((check, idx) => {
                    const selected = idx === clampedIdx;
                    return (
                      <button
                        key={check.step}
                        type="button"
                        data-testid={`multidomain-check-${idx + 1}`}
                        aria-pressed={selected}
                        onClick={() => setCheckIdx(idx)}
                        className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                          selected
                            ? "border-cyan-400/70 bg-cyan-950/30 text-slate-50"
                            : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-xs font-semibold text-slate-100">
                            #{check.step} · {check.label}
                          </div>
                          <div className="truncate font-mono text-[11px] text-slate-400">
                            {check.domainOrOracle}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${statusPillStyle(
                            check.status
                          )}`}
                        >
                          {check.status}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Right Column: Active Check Summary + Output */}
            <div className="flex flex-col justify-between gap-4 lg:col-span-7">
              {activeCheck && (
                <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono text-xs font-semibold text-slate-100">
                      {activeCheck.status === "fail" ? (
                        <ShieldAlert className="h-4 w-4 text-rose-400" aria-hidden="true" />
                      ) : activeCheck.status === "skipped" ? (
                        <Activity className="h-4 w-4 text-amber-400" aria-hidden="true" />
                      ) : (
                        <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                      )}
                      <span>
                        Check #{activeCheck.step}: {activeCheck.label}
                      </span>
                    </div>
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${statusPillStyle(
                        activeCheck.status
                      )}`}
                    >
                      {activeCheck.domainOrOracle} · {activeCheck.status}
                    </span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-slate-300">
                    {activeCheck.summary}
                  </p>
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                  <span className="font-mono text-xs text-slate-300">
                    Redacted Verification Output &amp; Diagnostics
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyOutput}
                    aria-label={`Copy ${activeScenario.tabLabel} check output`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition-colors hover:border-cyan-400/50 hover:text-cyan-200"
                  >
                    {copiedKey === "output" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copy output</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="precision-scroll max-h-[320px] overflow-auto p-4 font-mono text-xs leading-5 text-slate-200">
                  <code>{activeCheck?.output ?? ""}</code>
                </pre>
              </div>

              {activeScenario.remediationCommand && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/90 bg-[#080D16] px-4 py-3 font-mono text-xs">
                  <div className="flex items-center gap-2 text-slate-300">
                    <ArrowRight className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                    <span>Reproduce offline:</span>
                    <code className="text-emerald-300">{activeScenario.remediationCommand}</code>
                  </div>
                  <span className="text-[11px] text-slate-400">
                    0 runtime dependencies · Pure Node.js &gt;=20
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Visual Architecture Diagram: Multi-Domain Target-Map, Streams, Perf & Impact */}
        <figure className="glass-panel mt-8 overflow-hidden rounded-2xl border border-slate-800/90 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <span className="font-mono text-xs font-semibold text-cyan-300">
              Multi-Domain --target-map, Secret Redaction, Streams &amp; Impact Architecture
            </span>
            <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
              Live on master · v0.5.0
            </span>
          </div>
          <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
            <img
              src={`${import.meta.env.BASE_URL}multidomain-target-map.svg`}
              alt="vibecode-anything v0.5.0 multi-domain --target-map architecture diagram showing --var secret redaction, SSE/NDJSON and RFC 6455 WebSocket streams, --mode reskin WCAG 2.1 and perf_budget trends, plus --affected impact and --concurrency 1..8"
              width={1120}
              height={460}
              style={{ aspectRatio: "1120 / 460" }}
              loading="lazy"
              className="h-auto w-full object-contain"
            />
          </div>
          <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
            Routes <code className="font-mono text-cyan-300">--target-map</code> per domain with{" "}
            <code className="font-mono text-emerald-300">[REDACTED_VAR]</code> scrubbing, pure-Node
            SSE/WS/WCAG/perf oracles, and fail-closed <code className="font-mono text-cyan-300">--affected</code> selection.
          </figcaption>
        </figure>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedKey ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
