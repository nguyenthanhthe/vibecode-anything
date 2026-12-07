import { useEffect, useRef, useState } from "react";
import { ArrowDownRight, Check, Copy, Terminal } from "lucide-react";
import { QUICKSTART_PRESETS, type QuickstartPresetId } from "../data/quickstartData";
import type { DomainKey } from "../data/playgroundData";

interface QuickstartStripProps {
  onSelectPresetDomain: (domain: DomainKey) => void;
}

export function QuickstartStrip({ onSelectPresetDomain }: QuickstartStripProps) {
  const [copiedId, setCopiedId] = useState<QuickstartPresetId | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = (id: QuickstartPresetId, command: string) => {
    setCopiedId(id);
    try {
      void navigator.clipboard?.writeText(command)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless browsers
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId((current) => (current === id ? null : current));
    }, 1600);
  };

  return (
    <section
      id="quickstart"
      data-testid="quickstart-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-14 sm:py-16"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>60-Second Role-Based Quickstart · Verified v0.5.0 CLI</span>
            </div>
            <h2 className="mt-2 text-2xl font-bold tracking-[-0.02em] text-slate-50 sm:text-3xl">
              Pick your stack and verify your first parity gate in under a minute
            </h2>
          </div>
          <div className="flex flex-col items-start gap-2 sm:items-end">
            <span className="font-mono text-xs text-slate-400">
              0 runtime dependencies · Pure Node.js &gt;=20
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="#report-explorer"
                data-testid="quickstart-report-explorer-link"
                className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-950/25 px-3 py-1.5 font-mono text-xs font-semibold text-cyan-200 transition-colors hover:border-cyan-300/70 hover:bg-cyan-950/45"
              >
                <span>Open CLI Wizard &amp; Report Explorer</span>
                <ArrowDownRight className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
              <a
                href="#multidomain-matrix"
                data-testid="quickstart-multidomain-link"
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/35 bg-emerald-950/25 px-3 py-1.5 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-300/70 hover:bg-emerald-950/45"
              >
                <span>Explore --target-map &amp; Impact Matrix</span>
                <ArrowDownRight className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
              <a
                href="#comparisons"
                data-testid="quickstart-comparisons-link"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0A0F18] px-3 py-1.5 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
              >
                <span>Compare Tradeoffs &amp; Non-Fit Limits</span>
                <ArrowDownRight className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>

        <div className="mt-7 grid grid-cols-1 gap-4 md:grid-cols-2">
          {QUICKSTART_PRESETS.map((preset) => {
            const isCopied = copiedId === preset.id;
            return (
              <article
                key={preset.id}
                data-testid={`quickstart-preset-${preset.id}`}
                className="glass-panel flex min-w-0 flex-col justify-between rounded-2xl p-5"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
                      {preset.role}
                    </span>
                    <span className="rounded-md border border-cyan-500/35 bg-cyan-950/30 px-2 py-0.5 font-mono text-[11px] text-cyan-300">
                      {preset.badge}
                    </span>
                  </div>
                  <h3 className="mt-2 text-lg font-bold text-slate-100">{preset.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-300">{preset.summary}</p>

                  <pre className="precision-scroll mt-4 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-3 font-mono text-xs leading-5 text-cyan-200">
                    <code>{preset.command}</code>
                  </pre>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3.5">
                  <button
                    type="button"
                    data-testid={`quickstart-copy-${preset.id}`}
                    onClick={() => handleCopy(preset.id, preset.command)}
                    aria-label={`Copy ${preset.title} command`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
                  >
                    {isCopied ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copy command</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => onSelectPresetDomain(preset.domain)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-950/25 px-3 py-1.5 font-mono text-xs font-semibold text-cyan-200 transition-colors hover:border-cyan-300/70 hover:bg-cyan-950/45"
                  >
                    <span>Try {preset.domainLabel} in Playground</span>
                    <ArrowDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedId ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
