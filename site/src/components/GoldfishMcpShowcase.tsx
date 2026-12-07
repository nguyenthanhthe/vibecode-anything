import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Link2,
  Lock,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import {
  GOLDFISH_LOOP_SCENARIOS,
  MCP_PROTOCOL_VERSIONS,
  MCP_SURFACE_SUMMARY,
  type GoldfishLoopId,
} from "../data/goldfishMcpData";

interface GoldfishMcpShowcaseProps {
  activeId: GoldfishLoopId;
  onSelectId: (id: GoldfishLoopId) => void;
}

export function GoldfishMcpShowcase({
  activeId,
  onSelectId,
}: GoldfishMcpShowcaseProps) {
  const [stepIdx, setStepIdx] = useState(0);
  const [copiedKey, setCopiedKey] = useState<"cmd" | "link" | "payload" | null>(null);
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
    GOLDFISH_LOOP_SCENARIOS.find((item) => item.id === activeId) ??
    GOLDFISH_LOOP_SCENARIOS[0];

  useEffect(() => {
    setStepIdx(0);
  }, [activeScenario.id]);

  const isMcpTrace = activeScenario.mcpTrace.length > 0;
  const maxStepIdx = isMcpTrace
    ? Math.max(0, activeScenario.mcpTrace.length - 1)
    : Math.max(0, activeScenario.iterations.length - 1);
  const clampedStepIdx = Math.min(stepIdx, maxStepIdx);

  const activeIter = !isMcpTrace ? activeScenario.iterations[clampedStepIdx] : undefined;
  const activeFrame = isMcpTrace ? activeScenario.mcpTrace[clampedStepIdx] : undefined;

  const triggerCopied = (key: "cmd" | "link" | "payload") => {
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
    window.history.replaceState(null, "", `#loop=${activeScenario.id}`);
    triggerCopied("link");
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyPayload = () => {
    const text = isMcpTrace
      ? (activeFrame?.payload ?? "")
      : (activeIter?.promptPreview ?? "");
    triggerCopied("payload");
    try {
      void navigator.clipboard?.writeText(text)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % GOLDFISH_LOOP_SCENARIOS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + GOLDFISH_LOOP_SCENARIOS.length) % GOLDFISH_LOOP_SCENARIOS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = GOLDFISH_LOOP_SCENARIOS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectId(GOLDFISH_LOOP_SCENARIOS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const statusBadgeStyle = (kind: (typeof GOLDFISH_LOOP_SCENARIOS)[number]["statusKind"]) => {
    switch (kind) {
      case "pass":
        return "border-emerald-500/45 bg-emerald-950/35 text-emerald-200";
      case "halt":
        return "border-amber-500/45 bg-amber-950/35 text-amber-200";
      case "tamper":
        return "border-rose-500/45 bg-rose-950/35 text-rose-200";
      case "mcp":
        return "border-cyan-500/45 bg-cyan-950/35 text-cyan-200";
    }
  };

  return (
    <section
      id="goldfish-loop"
      data-testid="goldfish-loop-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-24"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Autonomous Goldfish Loop &amp; Stdio MCP Trace · v0.5.0 GA</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Fresh-context <code className="font-mono text-cyan-300">run</code> loop &amp; live JSON-RPC 2.0 MCP
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Step through fresh-context Goldfish convergence (<code className="font-mono text-emerald-300">38.0% -&gt; 100.0%</code>),
              stagnant plateau and SHA-256 anti-tamper halts, and the newline-delimited{" "}
              <code className="font-mono text-cyan-300">vibecode-anything mcp</code> wire trace across all{" "}
              {MCP_SURFACE_SUMMARY.toolsCount} tools, {MCP_SURFACE_SUMMARY.resourcesCount} resources, and{" "}
              {MCP_SURFACE_SUMMARY.promptsCount} prompts.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyDeepLink}
              data-testid="goldfish-loop-copy-link"
              aria-label={`Copy deep link to ${activeScenario.label}`}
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
              data-testid="goldfish-loop-copy-cmd"
              aria-label={`Copy ${activeScenario.label} CLI command`}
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
          aria-label="Goldfish loop and stdio MCP scenarios"
          className="mt-8 flex flex-wrap gap-2"
        >
          {GOLDFISH_LOOP_SCENARIOS.map((scenario, idx) => {
            const active = scenario.id === activeScenario.id;
            return (
              <button
                key={scenario.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`goldfish-loop-tab-${scenario.id}`}
                aria-selected={active}
                aria-controls="goldfish-loop-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`goldfish-loop-tab-${scenario.id}`}
                onClick={() => onSelectId(scenario.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-xs font-semibold transition-colors ${
                  active
                    ? "border-cyan-400/75 bg-cyan-950/35 text-cyan-200"
                    : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                {scenario.statusKind === "tamper" ? (
                  <ShieldAlert className="h-3.5 w-3.5 text-rose-400" aria-hidden="true" />
                ) : scenario.statusKind === "halt" ? (
                  <Activity className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                ) : scenario.statusKind === "mcp" ? (
                  <Terminal className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                )}
                <span>{scenario.label}</span>
              </button>
            );
          })}
        </div>

        {/* Scenario Panel */}
        <div
          role="tabpanel"
          id="goldfish-loop-panel"
          aria-labelledby={`goldfish-loop-tab-${activeScenario.id}`}
          tabIndex={0}
          className="glass-panel mt-5 overflow-hidden rounded-2xl border border-slate-800/90"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
            <div className="max-w-3xl">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-lg font-bold text-slate-50">{activeScenario.label}</h3>
                <span
                  className={`rounded-md border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${statusBadgeStyle(
                    activeScenario.statusKind
                  )}`}
                >
                  {activeScenario.badge}
                </span>
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                {activeScenario.summary}
              </p>
            </div>
            <span className="rounded-lg border border-slate-800 bg-[#05070B] px-3 py-1.5 font-mono text-[11px] text-cyan-300">
              {activeScenario.sourceRef}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 p-5 sm:p-6 lg:grid-cols-12">
            {/* Left Column: Command, Step Selector, Highlights */}
            <div className="space-y-4 lg:col-span-5">
              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Origin/Master v0.5.0 Command
                </div>
                <pre className="precision-scroll mt-2 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-3 font-mono text-xs leading-5 text-cyan-200 whitespace-pre-wrap break-all">
                  <code>{activeScenario.command}</code>
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {isMcpTrace ? "JSON-RPC 2.0 Frames" : "Goldfish Iteration Stepper"}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    Step {clampedStepIdx + 1} / {maxStepIdx + 1}
                  </span>
                </div>

                <div className="mt-2 space-y-2">
                  {isMcpTrace
                    ? activeScenario.mcpTrace.map((frame, idx) => {
                        const selected = idx === clampedStepIdx;
                        return (
                          <button
                            key={frame.step}
                            type="button"
                            data-testid={`mcp-trace-step-${frame.step}`}
                            aria-pressed={selected}
                            onClick={() => setStepIdx(idx)}
                            className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                              selected
                                ? "border-cyan-400/70 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="font-mono text-xs font-semibold text-cyan-300">
                                #{frame.step} · {frame.method}
                              </div>
                              <div className="truncate text-xs text-slate-300">{frame.summary}</div>
                            </div>
                            <span className="shrink-0 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300">
                              {frame.direction}
                            </span>
                          </button>
                        );
                      })
                    : activeScenario.iterations.map((step, idx) => {
                        const selected = idx === clampedStepIdx;
                        return (
                          <button
                            key={step.iteration}
                            type="button"
                            data-testid={`goldfish-step-${step.iteration}`}
                            aria-pressed={selected}
                            onClick={() => setStepIdx(idx)}
                            className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                              selected
                                ? "border-cyan-400/70 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="font-mono text-xs font-semibold text-slate-100">
                                {step.label}
                              </div>
                              <div className="truncate font-mono text-[11px] text-slate-400">
                                slice: {step.sliceId} · {step.hardSummary}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                                step.gateStatus === "pass"
                                  ? "border-emerald-500/45 bg-emerald-950/35 text-emerald-300"
                                  : "border-amber-500/45 bg-amber-950/35 text-amber-200"
                              }`}
                            >
                              {step.parityPct}%
                            </span>
                          </button>
                        );
                      })}
                </div>
              </div>

              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Verified Mechanics
                </div>
                <ul className="mt-2 space-y-2">
                  {activeScenario.highlights.map((bullet) => (
                    <li
                      key={bullet}
                      className="flex items-start gap-2 text-xs leading-relaxed text-slate-300"
                    >
                      <CheckCircle2
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400"
                        aria-hidden="true"
                      />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {/* Right Column: Live Parity Meter / Payload Preview */}
            <div className="flex flex-col justify-between gap-4 lg:col-span-7">
              <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                {isMcpTrace && activeFrame ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-mono text-xs font-semibold text-cyan-300">
                        <Lock className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>
                          Frame {activeFrame.step}: {activeFrame.method} ({activeFrame.direction})
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-slate-400">
                        Protocols: {MCP_PROTOCOL_VERSIONS.join(" · ")}
                      </span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-300">
                      {activeFrame.note}
                    </p>
                  </>
                ) : activeIter ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-mono text-xs font-semibold text-slate-100">
                        {activeIter.label} ·{" "}
                        <span className="text-cyan-300">{activeIter.hardSummary}</span>
                      </div>
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                          activeIter.gateStatus === "pass"
                            ? "border-emerald-500/45 bg-emerald-950/35 text-emerald-300"
                            : "border-rose-500/45 bg-rose-950/35 text-rose-200"
                        }`}
                      >
                        gate: {activeIter.gateStatus} · {activeIter.parityPct}%
                      </span>
                    </div>

                    <div
                      className="mt-3 h-2.5 w-full overflow-hidden rounded-full border border-slate-800 bg-slate-900"
                      aria-hidden="true"
                    >
                      <div
                        className={`h-full transition-all duration-300 ${
                          activeIter.gateStatus === "pass"
                            ? "bg-emerald-400"
                            : activeScenario.statusKind === "tamper"
                              ? "bg-rose-400"
                              : "bg-cyan-400"
                        }`}
                        style={{ width: `${activeIter.parityPct}%` }}
                      />
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-300">
                      <span>{activeIter.agentStatus}</span>
                      <span className="text-slate-400">{activeScenario.curveNote}</span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-300">
                      {activeIter.detail}
                    </p>
                  </>
                ) : null}
              </div>

              <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                  <span className="font-mono text-xs text-slate-300">
                    {isMcpTrace
                      ? "Stdio JSON-RPC 2.0 Payload"
                      : "Redacted Goldfish Prompt / Run Result"}
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyPayload}
                    aria-label={`Copy ${activeScenario.label} step payload`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition-colors hover:border-cyan-400/50 hover:text-cyan-200"
                  >
                    {copiedKey === "payload" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copy payload</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="precision-scroll max-h-[320px] overflow-auto p-4 font-mono text-xs leading-5 text-slate-200">
                  <code>
                    {isMcpTrace
                      ? (activeFrame?.payload ?? "")
                      : (activeIter?.promptPreview ?? "")}
                  </code>
                </pre>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/90 bg-[#080D16] px-4 py-3 font-mono text-xs">
                <div className="flex items-center gap-2 text-slate-300">
                  <ArrowRight className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Next check:</span>
                  <code className="text-emerald-300">{activeScenario.remediationCommand}</code>
                </div>
                <span className="text-[11px] text-slate-400">
                  Resources: {MCP_SURFACE_SUMMARY.resources.join(" · ")}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Visual Architecture Diagram: Goldfish Loop & Stdio MCP Wire Flow */}
        <figure className="glass-panel mt-8 overflow-hidden rounded-2xl border border-slate-800/90 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <span className="font-mono text-xs font-semibold text-cyan-300">
              Goldfish Fresh-Context Loop &amp; Stdio MCP JSON-RPC 2.0 Architecture
            </span>
            <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
              Live on master · v0.5.0
            </span>
          </div>
          <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
            <img
              src={`${import.meta.env.BASE_URL}goldfish-mcp-loop.svg`}
              alt="vibecode-anything v0.5.0 Goldfish fresh-context run loop and stdio MCP JSON-RPC 2.0 diagram showing topological slices, VIBECODE_PROMPT_FILE, 10 MCP tools, 4 resources, 2 prompts, and SHA-256 tamper and plateau gates"
              width={1120}
              height={460}
              style={{ aspectRatio: "1120 / 460" }}
              loading="lazy"
              className="h-auto w-full object-contain"
            />
          </div>
          <figcaption className="mt-3 text-xs leading-relaxed text-slate-400">
            Zero-dependency loop orchestrating locked contract slices, redacted{" "}
            <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts, SHA-256
            tamper guards, and stdio MCP JSON-RPC 2.0 tools.
          </figcaption>
        </figure>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedKey ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
