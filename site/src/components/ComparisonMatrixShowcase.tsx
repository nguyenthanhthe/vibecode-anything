import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  Link2,
  Scale,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { COMPARISON_ITEMS, type ComparisonId } from "../data/comparisonsData";

interface ComparisonMatrixShowcaseProps {
  selectedCompareId: ComparisonId;
  onSelectCompare: (id: ComparisonId) => void;
}

export function ComparisonMatrixShowcase({
  selectedCompareId,
  onSelectCompare,
}: ComparisonMatrixShowcaseProps) {
  const [copiedKey, setCopiedKey] = useState<"cmd" | "link" | "repro" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeItem =
    COMPARISON_ITEMS.find((item) => item.id === selectedCompareId) ?? COMPARISON_ITEMS[0];

  const triggerCopied = (key: "cmd" | "link" | "repro") => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const handleCopyDeepLink = () => {
    window.history.replaceState(null, "", `#compare=${activeItem.id}`);
    triggerCopied("link");
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyCommand = () => {
    triggerCopied("cmd");
    try {
      void navigator.clipboard?.writeText(activeItem.command)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyRepro = () => {
    triggerCopied("repro");
    try {
      void navigator.clipboard?.writeText(activeItem.reproCommand)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % COMPARISON_ITEMS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + COMPARISON_ITEMS.length) % COMPARISON_ITEMS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = COMPARISON_ITEMS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectCompare(COMPARISON_ITEMS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <section
      id="comparisons"
      data-testid="comparisons-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-24"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <Scale className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Skeptical-Engineer Tradeoffs · v0.5.0 GA</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Where <code className="font-mono text-cyan-300">vibecode-anything</code> wins &amp; where it does not fit
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Compare <code className="font-mono text-emerald-300">128 / 128</code> vs{" "}
              <code className="font-mono text-rose-300">0 / 128</code> subtle mutant detection,{" "}
              <code className="font-mono text-cyan-300">0</code> runtime dependencies, and{" "}
              <code className="font-mono text-slate-200">~/.vibecode-vault/</code> holdout isolation
              against six common testing, eval, mock, codegen, and scripting alternatives—with explicit non-fit boundaries.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyDeepLink}
              data-testid="comparisons-copy-link"
              aria-label={`Copy deep link to ${activeItem.tabLabel}`}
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
              data-testid="comparisons-copy-cmd"
              aria-label={`Copy ${activeItem.tabLabel} CLI command`}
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

        {/* WAI-ARIA Comparison Category Tablist */}
        <div
          role="tablist"
          aria-label="Skeptical engineer comparison categories"
          className="mt-8 flex flex-wrap gap-2"
        >
          {COMPARISON_ITEMS.map((item, idx) => {
            const active = item.id === activeItem.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`comparison-tab-${item.id}`}
                aria-selected={active}
                aria-controls="comparison-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`comparison-tab-${item.id}`}
                onClick={() => onSelectCompare(item.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-xs font-semibold transition-colors ${
                  active
                    ? "border-cyan-400/75 bg-cyan-950/35 text-cyan-200"
                    : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                <Scale className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                <span>{item.tabLabel}</span>
              </button>
            );
          })}
        </div>

        {/* Active Comparison Tabpanel */}
        <div
          role="tabpanel"
          id="comparison-panel"
          aria-labelledby={`comparison-tab-${activeItem.id}`}
          tabIndex={0}
          className="glass-panel mt-5 overflow-hidden rounded-2xl border border-slate-800/90"
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
            <div className="max-w-3xl">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-lg font-bold text-slate-50">{activeItem.title}</h3>
                <span className="rounded-md border border-emerald-500/45 bg-emerald-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-200">
                  {activeItem.verdictBadge}
                </span>
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                {activeItem.subtitle}
              </p>
            </div>

            <div className="flex flex-col items-start gap-1.5 sm:items-end">
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#05070B] px-3 py-1.5 font-mono text-[11px] text-cyan-300">
                <FileText className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                <span>{activeItem.docPath}</span>
              </span>
              {activeItem.relatedDocs && activeItem.relatedDocs.length > 0 && (
                <span className="font-mono text-[11px] text-slate-400">
                  See also: {activeItem.relatedDocs.join(", ")}
                </span>
              )}
            </div>
          </div>

          <div className="space-y-6 p-5 sm:p-6">
            {/* Responsive Axis Table */}
            <div className="precision-scroll overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B]">
              <table className="w-full min-w-[640px] border-collapse text-left text-xs sm:text-sm">
                <thead>
                  <tr className="border-b border-slate-800 bg-[#080D16] font-mono text-[11px] uppercase tracking-wider text-slate-300">
                    <th scope="col" className="px-4 py-3 font-semibold">
                      Engineering Axis
                    </th>
                    <th scope="col" className="px-4 py-3 font-semibold text-amber-200">
                      {activeItem.competitorLabel}
                    </th>
                    <th scope="col" className="px-4 py-3 font-semibold text-emerald-300">
                      vibecode-anything (v0.5.0 GA)
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {activeItem.axes.map((row) => (
                    <tr key={row.axis} className="align-top hover:bg-slate-900/35">
                      <th
                        scope="row"
                        className="whitespace-nowrap px-4 py-3 font-mono text-xs font-semibold text-cyan-300"
                      >
                        {row.axis}
                      </th>
                      <td className="px-4 py-3 leading-relaxed text-slate-300">{row.baseline}</td>
                      <td className="px-4 py-3 leading-relaxed text-slate-100">{row.vibecode}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Subtle Bugs Caught vs Honest Non-Fit Boundaries */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <div className="rounded-xl border border-emerald-500/30 bg-[#060B12] p-4 sm:p-5">
                <div className="flex items-center gap-2 font-mono text-xs font-semibold text-emerald-300">
                  <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Subtle Bugs &amp; Loopholes Caught</span>
                </div>
                <ul className="mt-3 space-y-2.5 text-xs leading-relaxed text-slate-200 sm:text-sm">
                  {activeItem.missedBugs.map((bug, idx) => (
                    <li key={bug} className="flex items-start gap-2.5">
                      <span className="mt-0.5 shrink-0 rounded border border-emerald-500/40 bg-emerald-950/40 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                        0{idx + 1}
                      </span>
                      <span>{bug}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-amber-500/30 bg-[#060B12] p-4 sm:p-5">
                <div className="flex items-center gap-2 font-mono text-xs font-semibold text-amber-300">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>When vibecode-anything Does Not Fit &amp; Prerequisites</span>
                </div>
                <ul className="mt-3 space-y-2.5 text-xs leading-relaxed text-slate-300 sm:text-sm">
                  {activeItem.honestCaveats.map((caveat, idx) => (
                    <li key={caveat} className="flex items-start gap-2.5">
                      <span className="mt-0.5 shrink-0 rounded border border-amber-500/40 bg-amber-950/35 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                        0{idx + 1}
                      </span>
                      <span>{caveat}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {/* Footer CLI + Offline Reproducer Strip */}
            <div className="grid grid-cols-1 gap-4 border-t border-slate-800/80 pt-5 lg:grid-cols-2">
              <div className="min-w-0 rounded-xl border border-slate-800 bg-[#05070B] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    <Terminal className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                    <span>v0.5.0 GA CLI Verification</span>
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    0 runtime dependencies · Node.js &gt;=20
                  </span>
                </div>
                <pre className="precision-scroll mt-2 overflow-x-auto font-mono text-xs leading-5 text-cyan-200">
                  <code>{activeItem.command}</code>
                </pre>
              </div>

              <div className="min-w-0 rounded-xl border border-slate-800 bg-[#05070B] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Offline Repo Reproducer
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyRepro}
                    data-testid="comparisons-copy-repro"
                    aria-label={`Copy offline reproducer for ${activeItem.tabLabel}`}
                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
                  >
                    {copiedKey === "repro" ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" aria-hidden="true" />
                        <span>Copy repro</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="precision-scroll mt-2 overflow-x-auto font-mono text-xs leading-5 text-emerald-200">
                  <code>{activeItem.reproCommand}</code>
                </pre>
              </div>
            </div>
          </div>
        </div>

        <span className="sr-only" role="status" aria-live="polite">
          {copiedKey ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
