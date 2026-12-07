import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import { Check, CheckCircle2, Copy, Plug, Wrench } from "lucide-react";
import {
  ECOSYSTEM_TABS,
  MCP_TOOLS,
  type EcosystemTabId,
} from "../data/ecosystemData";

export function EcosystemHub() {
  const [activeTabId, setActiveTabId] = useState<EcosystemTabId>("claude-code");
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeTab = ECOSYSTEM_TABS.find((t) => t.id === activeTabId) ?? ECOSYSTEM_TABS[0];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % ECOSYSTEM_TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + ECOSYSTEM_TABS.length) % ECOSYSTEM_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = ECOSYSTEM_TABS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      setActiveTabId(ECOSYSTEM_TABS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const handleCopy = (key: string, text: string) => {
    setCopiedField(key);
    try {
      void navigator.clipboard?.writeText(text)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedField(null);
    }, 1600);
  };

  return (
    <section
      id="ecosystem"
      data-testid="ecosystem-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] bg-precision-grid py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="max-w-3xl">
          <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
            Works with every coding agent &amp; CI pipeline
          </h2>
          <p className="mt-4 text-base leading-relaxed text-slate-300">
            One command registers stdio MCP and <code className="font-mono text-cyan-300">SKILL.md</code>{" "}
            across Claude Code, Cursor, Antigravity, Codex, Windsurf, OpenCode, and Cline—or embed
            directly via GitHub Action and TypeScript SDK.
          </p>
        </div>

        {/* Shared-Layout Tab Bar */}
        <div
          className="mt-8 flex flex-wrap gap-2 rounded-2xl border border-slate-800/90 bg-[#080D15] p-2"
          role="tablist"
          aria-label="Ecosystem integrations"
        >
          {ECOSYSTEM_TABS.map((tab, idx) => {
            const active = tab.id === activeTabId;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`ecosystem-tab-${tab.id}`}
                aria-selected={active}
                aria-controls="ecosystem-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`ecosystem-tab-${tab.id}`}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`relative rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors sm:text-sm ${
                  active ? "text-slate-950" : "text-slate-300 hover:text-white"
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="ecosystem-active-tab"
                    transition={{ type: "spring", stiffness: 380, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-emerald-400"
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Tab Panel */}
        <div
          id="ecosystem-panel"
          role="tabpanel"
          aria-labelledby={`ecosystem-tab-${activeTab.id}`}
          tabIndex={0}
          className="glass-panel mt-5 rounded-2xl p-5 sm:p-8"
        >
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            {/* Left Info + One-Click Install */}
            <div className="flex flex-col justify-between lg:col-span-5">
              <div>
                <div className="flex items-center gap-2 font-mono text-xs text-cyan-400">
                  <Plug className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{activeTab.label} Integration</span>
                </div>
                <h3 className="mt-2 text-2xl font-bold text-slate-50">{activeTab.label}</h3>
                <p className="mt-3 text-sm leading-relaxed text-slate-300 sm:text-base">
                  {activeTab.tagline}
                </p>

                <div className="mt-6">
                  <div className="font-mono text-xs text-slate-400">One-click command</div>
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-[#05070B] px-3.5 py-2.5">
                    <code className="precision-scroll overflow-x-auto font-mono text-xs text-emerald-300 whitespace-nowrap">
                      {activeTab.installCmd}
                    </code>
                    <button
                      type="button"
                      onClick={() => handleCopy("install", activeTab.installCmd)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
                      aria-label={`Copy ${activeTab.label} install command`}
                    >
                      {copiedField === "install" ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <ul className="mt-6 space-y-2.5 border-t border-slate-800/80 pt-5 text-sm text-slate-300">
                {activeTab.highlights.map((item) => (
                  <li key={item} className="flex items-start gap-2.5">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* Right Config / Code Panel */}
            <div className="lg:col-span-7">
              <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-3">
                  <span className="font-mono text-xs text-slate-300">{activeTab.configTitle}</span>
                  <button
                    type="button"
                    onClick={() => handleCopy("code", activeTab.code)}
                    aria-label={`Copy ${activeTab.configTitle} snippet`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition-colors hover:border-cyan-400/50 hover:text-cyan-200"
                  >
                    {copiedField === "code" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copy snippet</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
                  <code>{activeTab.code}</code>
                </pre>
              </div>
            </div>
          </div>

          {/* All 10 Stdio MCP Tools Surface (always visible when MCP tab active, or concise catalog below) */}
          <div className="mt-8 border-t border-slate-800/80 pt-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
                <Wrench className="h-4 w-4" aria-hidden="true" />
                <span>Stdio MCP Server — {MCP_TOOLS.length} Native Differential Tools</span>
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
                <span className="text-slate-400">
                  + 4 resources (contract, spec, last-report, report) · 2 prompts
                </span>
                <a
                  href="#goldfish-loop"
                  data-testid="ecosystem-goldfish-loop-link"
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-950/30 px-2.5 py-1 text-[11px] font-semibold text-cyan-200 transition-colors hover:border-cyan-400/70 hover:text-cyan-100"
                >
                  Inspect Goldfish &amp; JSON-RPC 2.0 Trace →
                </a>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {MCP_TOOLS.map((tool) => (
                <div
                  key={tool.name}
                  className="rounded-xl border border-slate-800/90 bg-[#05070B] p-4 transition-colors hover:border-cyan-500/35"
                >
                  <div className="font-mono text-sm font-bold text-emerald-400">{tool.name}</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-300">{tool.purpose}</p>
                  <div className="mt-2.5 truncate font-mono text-[11px] text-cyan-300/90">
                    {tool.params}
                  </div>
                  <div className="mt-1.5 font-mono text-[11px] text-slate-400">
                    {tool.safetyNote}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedField ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
