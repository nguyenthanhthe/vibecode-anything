import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  FolderGit2,
  Link2,
  Sparkles,
  Terminal,
} from "lucide-react";
import { CASE_STUDIES, type CaseStudyId } from "../data/caseStudiesData";

interface CaseStudiesShowcaseProps {
  selectedId: CaseStudyId;
  onSelectCase: (id: CaseStudyId) => void;
}

export function CaseStudiesShowcase({
  selectedId,
  onSelectCase,
}: CaseStudiesShowcaseProps) {
  const [copiedKey, setCopiedKey] = useState<"link" | "cmd" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const selected = CASE_STUDIES.find((c) => c.id === selectedId) ?? CASE_STUDIES[0];
  const isPreview = selected.branchScope === "preview";

  const triggerCopied = (key: "link" | "cmd") => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const handleCopyLink = () => {
    window.history.replaceState(null, "", `#case=${selected.id}`);
    triggerCopied("link");
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyCmd = () => {
    triggerCopied("cmd");
    try {
      void navigator.clipboard?.writeText(selected.runCommand)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % CASE_STUDIES.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + CASE_STUDIES.length) % CASE_STUDIES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = CASE_STUDIES.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectCase(CASE_STUDIES[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <section
      id="case-studies"
      data-testid="case-studies-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-emerald-400">
              <FolderGit2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reproducible Case Studies · Zero API Keys</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Step-by-step offline walkthroughs you can run in 30 seconds
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Every walkthrough executes locally inside ephemeral temp directories with zero repo
              residue: five live <code className="font-mono text-cyan-300">origin/master</code>{" "}
              <code className="font-mono text-slate-200">v0.5.0</code> examples plus five{" "}
              <code className="font-mono text-amber-300">Preview · feat/team-technical</code>{" "}
              walkthroughs (Cycle 3 <code className="font-mono text-amber-200">@ 6035893</code>,
              Cycle 5 MCP <code className="font-mono text-amber-200">@ 1c6bb6a</code>, Cycle 6
              Red-Team &amp; Config Argv{" "}
              <code className="font-mono text-amber-200">@ 2a4951f</code>, Cycle 7 Stream &amp; WS{" "}
              <code className="font-mono text-amber-200">@ 3f9767f</code>, and Cycle 8 Async Poll
              &amp; Webhooks <code className="font-mono text-amber-200">@ 0b830f7</code>{" "}
              <code className="font-mono text-cyan-300">step.poll</code>,{" "}
              <code className="font-mono text-cyan-300">step.callback</code>,{" "}
              <code className="font-mono text-slate-200">1324/1325</code> 0-fail suite).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyLink}
              data-testid="case-study-copy-link"
              aria-label={`Copy deep link to ${selected.title}`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-[#0A0F18] px-3.5 py-2.5 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
            >
              {copiedKey === "link" ? (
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

            <button
              type="button"
              onClick={handleCopyCmd}
              data-testid="case-study-copy-cmd"
              aria-label={`Copy command ${selected.runCommand}`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2.5 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/70 hover:bg-emerald-500/20"
            >
              {copiedKey === "cmd" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                  <span>Command copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                  <span>Copy run command</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* WAI-ARIA Tablist */}
        <div
          role="tablist"
          aria-label="Reproducible case studies"
          className="mt-8 flex flex-wrap gap-2"
        >
          {CASE_STUDIES.map((item, idx) => {
            const active = item.id === selected.id;
            const previewTab = item.branchScope === "preview";
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`case-tab-${item.id}`}
                aria-selected={active}
                aria-controls="case-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`case-study-tab-${item.id}`}
                onClick={() => onSelectCase(item.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-xs font-semibold transition-colors ${
                  active
                    ? previewTab
                      ? "border-amber-400/70 bg-amber-950/35 text-amber-200"
                      : "border-cyan-400/70 bg-cyan-950/35 text-cyan-200"
                    : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                {previewTab ? (
                  <Sparkles className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
                ) : (
                  <FileCode2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                )}
                <span>{item.title}</span>
              </button>
            );
          })}
        </div>

        {/* Active Tabpanel */}
        <div
          role="tabpanel"
          id="case-panel"
          aria-labelledby={`case-tab-${selected.id}`}
          tabIndex={0}
          className={`glass-panel mt-6 overflow-hidden rounded-2xl border ${
            isPreview ? "border-amber-500/40" : "border-slate-800/90"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-lg font-bold text-slate-50">{selected.title}</h3>
                {isPreview ? (
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-950/40 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
                    <Sparkles className="h-3 w-3 text-amber-300" aria-hidden="true" />
                    <span>{selected.badgeLabel}</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/45 bg-emerald-950/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                    <CheckCircle2 className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                    <span>{selected.badgeLabel}</span>
                  </span>
                )}
              </div>
              <div className="mt-1 font-mono text-xs text-slate-400">
                Path: <code className="text-cyan-300">{selected.examplePath}</code>
              </div>
            </div>

            {isPreview && (
              <div className="rounded-lg border border-amber-500/45 bg-amber-950/30 px-3 py-1.5 font-mono text-xs font-semibold text-amber-200">
                Not yet merged to master
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-6 p-5 lg:grid-cols-12">
            {/* Summary, primary command & metrics */}
            <div className="flex flex-col justify-between gap-5 lg:col-span-5">
              <div>
                <p className="text-sm leading-relaxed text-slate-300">{selected.summary}</p>

                <div className="mt-4 rounded-xl border border-slate-800 bg-[#05080F] p-3.5">
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-wider text-slate-400">
                    <span className="inline-flex items-center gap-1.5">
                      <Terminal className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                      <span>Primary Offline Command</span>
                    </span>
                    <span>#case={selected.id}</span>
                  </div>
                  <pre className="mt-2 overflow-x-auto font-mono text-xs leading-relaxed text-emerald-300">
                    <code>{selected.runCommand}</code>
                  </pre>
                </div>
              </div>

              <div>
                <div className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Verified Proof Signals
                </div>
                <ul className="mt-2.5 space-y-2">
                  {selected.proofMetrics.map((metric) => (
                    <li
                      key={metric}
                      className="flex items-start gap-2 rounded-lg border border-slate-800/80 bg-[#080D16]/70 px-3 py-2 font-mono text-xs text-slate-200"
                    >
                      <CheckCircle2
                        className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                          isPreview ? "text-amber-300" : "text-emerald-400"
                        }`}
                        aria-hidden="true"
                      />
                      <span>{metric}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {/* 4-step walkthrough */}
            <div className="space-y-3 lg:col-span-7">
              <div className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-400">
                4-Step Execution Transcript
              </div>
              {selected.steps.map((step) => (
                <div
                  key={step.title}
                  className="rounded-xl border border-slate-800/90 bg-[#070B13] p-4"
                >
                  <div className="font-mono text-xs font-bold text-cyan-300">{step.title}</div>
                  <pre className="mt-2 overflow-x-auto rounded-lg border border-slate-800 bg-[#04060B] px-3 py-2 font-mono text-xs leading-relaxed text-slate-100">
                    <code>{step.command}</code>
                  </pre>
                  <p className="mt-2 text-xs leading-relaxed text-slate-400">{step.expected}</p>
                </div>
              ))}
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
