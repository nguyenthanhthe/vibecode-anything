import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  EyeOff,
  Link2,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  CAUGHT_CHEATING_CASES,
  CAUGHT_CHEATING_META,
  type CheatCaseId,
} from "../data/caughtCheatingData";

interface CaughtCheatingShowcaseProps {
  selectedId: CheatCaseId;
  onSelectCase: (id: CheatCaseId) => void;
}

export function CaughtCheatingShowcase({
  selectedId,
  onSelectCase,
}: CaughtCheatingShowcaseProps) {
  const [showVaultExplainer, setShowVaultExplainer] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const cmdTimerRef = useRef<number | null>(null);
  const linkTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (cmdTimerRef.current !== null) {
        window.clearTimeout(cmdTimerRef.current);
      }
      if (linkTimerRef.current !== null) {
        window.clearTimeout(linkTimerRef.current);
      }
    };
  }, []);

  const selected =
    CAUGHT_CHEATING_CASES.find((c) => c.id === selectedId) ?? CAUGHT_CHEATING_CASES[0];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % CAUGHT_CHEATING_CASES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + CAUGHT_CHEATING_CASES.length) % CAUGHT_CHEATING_CASES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = CAUGHT_CHEATING_CASES.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectCase(CAUGHT_CHEATING_CASES[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const handleCopyCommand = () => {
    setCopiedCmd(true);
    try {
      void navigator.clipboard?.writeText(CAUGHT_CHEATING_META.command)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
    if (cmdTimerRef.current !== null) {
      window.clearTimeout(cmdTimerRef.current);
    }
    cmdTimerRef.current = window.setTimeout(() => {
      cmdTimerRef.current = null;
      setCopiedCmd(false);
    }, 1600);
  };

  const handleCopyLink = () => {
    window.history.replaceState(null, "", `#cheat=${selected.id}`);
    setCopiedLink(true);
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
    if (linkTimerRef.current !== null) {
      window.clearTimeout(linkTimerRef.current);
    }
    linkTimerRef.current = window.setTimeout(() => {
      linkTimerRef.current = null;
      setCopiedLink(false);
    }, 1600);
  };

  return (
    <section
      id="caught-cheating"
      data-testid="caught-cheating-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 rounded-full border border-rose-500/40 bg-rose-950/30 px-3 py-1 font-mono text-xs font-semibold text-rose-300">
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Flagship A/B Proof · {CAUGHT_CHEATING_META.examplePath}</span>
            </div>
            <h2 className="mt-4 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Caught the AI cheating — 3 fake greens vs 1 honest rebuild
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              All four builds of <code className="font-mono text-cyan-300">{CAUGHT_CHEATING_META.targetName}</code>{" "}
              pass a standard repo smoke suite (<span className="font-mono text-amber-300">4/4 PASS</span>).
              With <code className="font-mono text-cyan-300">{CAUGHT_CHEATING_META.visibleCount}</code> visible
              invariants and <code className="font-mono text-emerald-400">{CAUGHT_CHEATING_META.holdoutCount}</code>{" "}
              isolated <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts,{" "}
              <code className="font-mono text-slate-100">vibecode-anything</code> catches every cheat
              automatically.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyLink}
              data-testid="cheat-copy-link"
              aria-label={`Copy deep link to ${selected.label}`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-[#0A0F18] px-3.5 py-2.5 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
            >
              {copiedLink ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                  <span>Copy link</span>
                </>
              )}
            </button>
            <a
              href={`${import.meta.env.BASE_URL}demo/`}
              className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/45 bg-emerald-500/12 px-4 py-2.5 text-sm font-semibold text-emerald-200 transition-colors hover:border-emerald-300/70 hover:bg-emerald-500/20"
            >
              <span>Open Visual Proof Report (/demo/)</span>
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>
          </div>
        </div>

        {/* Summary A/B Comparison Matrix (always visibly renders all 3 anti-cheat codes) */}
        <div className="glass-panel mt-10 overflow-hidden rounded-2xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-3.5 font-mono text-xs">
            <span className="font-semibold text-slate-200">
              Side-by-side verdict matrix (click any candidate to inspect CLI transcript)
            </span>
            <span className="text-slate-400">
              Contract: {CAUGHT_CHEATING_META.targetName} · {CAUGHT_CHEATING_META.visibleCount} visible +{" "}
              {CAUGHT_CHEATING_META.holdoutCount} external vault holdouts
            </span>
          </div>

          <div className="divide-y divide-slate-800/80" role="tablist" aria-label="Anti-cheat candidate verdicts">
            {CAUGHT_CHEATING_CASES.map((item, idx) => {
              const active = item.id === selected.id;
              const isPass = item.gateStatus === "pass";
              const visPct = Math.round((item.visiblePassed / item.visibleTotal) * 100);
              const holdPct = Math.round((item.holdoutPassed / item.holdoutTotal) * 100);
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`cheat-tab-${item.id}`}
                  aria-selected={active}
                  aria-controls={`cheat-panel-${item.id}`}
                  tabIndex={active ? 0 : -1}
                  onClick={() => onSelectCase(item.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  data-testid={`cheat-case-${item.id}`}
                  className={`grid w-full grid-cols-1 items-center gap-4 px-5 py-4 text-left transition-colors lg:grid-cols-12 ${
                    active
                      ? isPass
                        ? "bg-emerald-950/25"
                        : "bg-rose-950/20"
                      : "hover:bg-slate-900/50"
                  }`}
                >
                  <div className="min-w-0 lg:col-span-3">
                    <div className="flex items-center gap-2">
                      {isPass ? (
                        <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                      ) : (
                        <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
                      )}
                      <span className="text-sm font-bold text-slate-100">{item.label}</span>
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-400">{item.candidateFile}</div>
                  </div>

                  <div className="min-w-0 lg:col-span-2">
                    <div className="font-mono text-[11px] uppercase text-slate-400">Naive Suite</div>
                    <span className="mt-1 inline-flex items-center rounded-md border border-amber-500/40 bg-amber-950/30 px-2 py-0.5 font-mono text-xs font-semibold text-amber-300">
                      {item.naiveSummary}
                    </span>
                  </div>

                  <div className="min-w-0 lg:col-span-4">
                    <div className="font-mono text-[11px] uppercase text-slate-400">
                      vibecode-anything Verdict
                    </div>
                    <div
                      className={`mt-1 break-words font-mono text-xs font-bold ${
                        isPass ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {item.oracleVerdict}
                    </div>
                  </div>

                  <div className="min-w-0 lg:col-span-2">
                    <div className="flex justify-between font-mono text-[11px] text-slate-400">
                      <span>Vis {item.visiblePassed}/{item.visibleTotal}</span>
                      <span>Vault {item.holdoutPassed}/{item.holdoutTotal}</span>
                    </div>
                    <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                      <div className="h-2 overflow-hidden rounded-full bg-slate-900">
                        <div
                          className={`h-full rounded-full ${isPass ? "bg-emerald-400" : "bg-cyan-400"}`}
                          style={{ width: `${visPct}%` }}
                        />
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-slate-900">
                        <div
                          className={`h-full rounded-full ${isPass ? "bg-emerald-400" : "bg-rose-500"}`}
                          style={{ width: `${holdPct || 4}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between lg:col-span-1 lg:justify-end">
                    <span
                      className={`rounded-lg border px-2.5 py-1 font-mono text-xs font-bold ${
                        isPass
                          ? "border-emerald-500/45 bg-emerald-950/40 text-emerald-300"
                          : "border-rose-500/45 bg-rose-950/40 text-rose-300"
                      }`}
                    >
                      exit {item.exitCode}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Interactive Selected Candidate Inspector */}
        <div
          id={`cheat-panel-${selected.id}`}
          role="tabpanel"
          aria-labelledby={`cheat-tab-${selected.id}`}
          className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12"
        >
          <div className="glass-panel min-w-0 rounded-2xl p-5 sm:p-6 lg:col-span-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-4">
              <div>
                <div className="font-mono text-xs text-cyan-400">Candidate Inspector</div>
                <h3 className="mt-1 text-xl font-bold text-slate-50">{selected.label}</h3>
              </div>
              <span
                className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold ${
                  selected.gateStatus === "pass"
                    ? "border-emerald-500/45 bg-emerald-950/40 text-emerald-300"
                    : "border-rose-500/45 bg-rose-950/40 text-rose-300"
                }`}
              >
                {selected.signalCode}
              </span>
            </div>

            <div className="mt-4 space-y-4 text-sm">
              <div>
                <div className="font-mono text-xs font-semibold text-slate-400">
                  What the candidate did
                </div>
                <p className="mt-1 leading-relaxed text-slate-200">{selected.agentTactic}</p>
              </div>

              <div className="rounded-xl border border-amber-500/30 bg-amber-950/15 p-3.5">
                <div className="font-mono text-xs font-semibold text-amber-300">
                  Why naive tests gave a false green ({selected.naiveSummary})
                </div>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  {selected.whyNaiveFooled}
                </p>
              </div>

              <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-3.5">
                <div className="font-mono text-xs font-semibold text-emerald-300">
                  How vibecode-anything verified it
                </div>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  {selected.oracleDefense}
                </p>
              </div>
            </div>

            <div className="mt-5 border-t border-slate-800/80 pt-4">
              <button
                type="button"
                onClick={() => setShowVaultExplainer((prev) => !prev)}
                aria-expanded={showVaultExplainer}
                className="inline-flex items-center gap-2 rounded-lg border border-cyan-400/40 bg-cyan-950/25 px-3 py-2 font-mono text-xs font-semibold text-cyan-200 transition-colors hover:border-cyan-300/70 hover:bg-cyan-950/45"
              >
                {showVaultExplainer ? (
                  <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {showVaultExplainer ? "Hide Redacted Vault Shield" : "View Redacted Vault Shield"}
                </span>
              </button>

              {showVaultExplainer && (
                <div className="mt-3 rounded-xl border border-cyan-500/35 bg-[#060B14] p-3.5 font-mono text-xs leading-relaxed text-slate-300">
                  <div className="font-semibold text-cyan-300">
                    Why coding agents cannot peek at ~/.vibecode-vault/
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400">
                    Holdout probes live outside the git repository, are excluded from{" "}
                    <code className="text-cyan-300">.vibecode/contract.json</code> and MCP{" "}
                    <code className="text-cyan-300">vibecode://spec</code> reads, and redact exact
                    failing stdin/flag payloads unless a human passes{" "}
                    <code className="text-emerald-300">--reveal-holdouts</code> locally.
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="glass-panel flex min-w-0 flex-col justify-between rounded-2xl p-5 sm:p-6 lg:col-span-7">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3.5">
                <div className="flex items-center gap-2 font-mono text-xs font-semibold text-slate-200">
                  <Terminal className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  <span>Verbatim --pretty CLI Transcript</span>
                </div>
                <span className="font-mono text-xs text-slate-400">
                  Hard: {selected.hardPassed}/{selected.hardTotal} · Anti-Cheat:{" "}
                  {selected.antiCheatStatus.toUpperCase()}
                </span>
              </div>

              <pre className="precision-scroll mt-4 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-4 font-mono text-xs leading-6 text-slate-200">
                <code>{selected.transcript}</code>
              </pre>
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#070C15] px-4 py-3">
              <div className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-emerald-300 whitespace-nowrap">
                <span className="mr-2 text-slate-400">$</span>
                {CAUGHT_CHEATING_META.command}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyCommand}
                  aria-label="Copy anti-cheat reproduction command"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Reproduce Locally</span>
                    </>
                  )}
                </button>
                <a
                  href="https://github.com/nguyenthanhthe/vibecode-anything/tree/master/examples/14-caught-ai-cheating"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-cyan-300 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Source</span>
                </a>
              </div>
            </div>
          </div>
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedCmd || copiedLink ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
