import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  Link2,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import {
  buildWizardCommand,
  DEFAULT_WIZARD_FLAGS,
  REPORT_PREVIEWS,
  WIZARD_ACTIONS,
  WIZARD_DOMAINS,
  type ReportTabId,
  type WizardActionId,
  type WizardDomainId,
  type WizardFlagState,
} from "../data/reportExplorerData";

interface ReportExplorerShowcaseProps {
  activeTab: ReportTabId;
  onSelectTab: (tab: ReportTabId) => void;
}

const FLAG_CONTROLS: Array<{
  key: keyof WizardFlagState;
  testId: string;
  flag: string;
  scope: string;
}> = [
  { key: "strict", testId: "wizard-flag-strict", flag: "--strict", scope: "lock, verify" },
  { key: "cache", testId: "wizard-flag-cache", flag: "--cache", scope: "verify" },
  {
    key: "noDefaultProbes",
    testId: "wizard-flag-no-default-probes",
    flag: "--no-default-probes",
    scope: "lock, ingest",
  },
  { key: "sarif", testId: "wizard-flag-sarif", flag: "--sarif", scope: "report" },
  { key: "junit", testId: "wizard-flag-junit", flag: "--junit", scope: "report" },
  { key: "badge", testId: "wizard-flag-badge", flag: "--badge", scope: "report" },
  { key: "markdown", testId: "wizard-flag-markdown", flag: "--markdown", scope: "report" },
];

export function ReportExplorerShowcase({
  activeTab,
  onSelectTab,
}: ReportExplorerShowcaseProps) {
  const [selectedDomain, setSelectedDomain] = useState<WizardDomainId>("cli");
  const [selectedAction, setSelectedAction] = useState<WizardActionId>("verify");
  const [flags, setFlags] = useState<WizardFlagState>(DEFAULT_WIZARD_FLAGS);
  const [copiedKey, setCopiedKey] = useState<"wizard" | "link" | "output" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeDomainPreset =
    WIZARD_DOMAINS.find((d) => d.id === selectedDomain) ?? WIZARD_DOMAINS[0];
  const activeActionMeta =
    WIZARD_ACTIONS.find((a) => a.id === selectedAction) ?? WIZARD_ACTIONS[0];

  const wizardResult = useMemo(
    () => buildWizardCommand(selectedDomain, selectedAction, flags),
    [selectedDomain, selectedAction, flags]
  );

  const selectedReport =
    REPORT_PREVIEWS.find((item) => item.id === activeTab) ?? REPORT_PREVIEWS[0];

  const triggerCopied = (key: "wizard" | "link" | "output") => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const handleCopyWizardCmd = () => {
    triggerCopied("wizard");
    try {
      void navigator.clipboard?.writeText(wizardResult.command)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyReportLink = () => {
    window.history.replaceState(null, "", `#report=${selectedReport.id}`);
    triggerCopied("link");
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const handleCopyReportOutput = () => {
    triggerCopied("output");
    try {
      void navigator.clipboard?.writeText(selectedReport.previewCode)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
  };

  const toggleFlag = (key: keyof WizardFlagState) => {
    setFlags((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % REPORT_PREVIEWS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + REPORT_PREVIEWS.length) % REPORT_PREVIEWS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = REPORT_PREVIEWS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectTab(REPORT_PREVIEWS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const statusBadgeStyle = (kind: (typeof REPORT_PREVIEWS)[number]["statusKind"]) => {
    switch (kind) {
      case "pass":
        return "border-emerald-500/45 bg-emerald-950/35 text-emerald-200";
      case "fail":
        return "border-rose-500/45 bg-rose-950/35 text-rose-200";
      case "ci":
        return "border-cyan-500/45 bg-cyan-950/35 text-cyan-200";
      case "triage":
        return "border-amber-500/45 bg-amber-950/35 text-amber-200";
    }
  };

  return (
    <section
      id="report-explorer"
      data-testid="report-explorer-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Multi-Domain CLI Wizard &amp; Live Report Explorer · v0.5.0 GA</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Build exact v0.5.0 commands &amp; inspect live proof outputs
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Assemble flag-scoped <code className="font-mono text-cyan-300">vibecode-anything</code>{" "}
              invocations across all 8 domains, then inspect redacted{" "}
              <code className="font-mono text-slate-200">.vibecode/last-report.json</code>, SARIF
              2.1.0, JUnit XML, SVG badge, and{" "}
              <code className="font-mono text-emerald-300">diagnose</code> /{" "}
              <code className="font-mono text-emerald-300">flake</code> outputs.
            </p>
          </div>

          <span className="font-mono text-xs text-slate-400">
            Validated against origin/master CLI flags · Zero runtime dependencies
          </span>
        </div>

        {/* Part 1: Interactive Multi-Domain CLI Command Builder */}
        <div className="glass-panel mt-10 overflow-hidden rounded-2xl border border-slate-800/90">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
            <div className="flex items-center gap-2 font-mono text-xs font-semibold text-cyan-300">
              <Terminal className="h-4 w-4 text-cyan-400" aria-hidden="true" />
              <span>Interactive Multi-Domain CLI Command Builder</span>
            </div>
            <span className="font-mono text-[11px] text-slate-400">
              8 Domains · 4 Subcommands · Automatic Flag Scoping
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 p-5 sm:p-6 lg:grid-cols-12">
            <div className="space-y-5 lg:col-span-7">
              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  1. Select Domain (8 GA Domains)
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {WIZARD_DOMAINS.map((domain) => {
                    const active = domain.id === selectedDomain;
                    return (
                      <button
                        key={domain.id}
                        type="button"
                        data-testid={`wizard-domain-${domain.id}`}
                        aria-pressed={active}
                        onClick={() => setSelectedDomain(domain.id)}
                        className={`rounded-xl border px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
                          active
                            ? "border-cyan-400/75 bg-cyan-950/40 text-cyan-200"
                            : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                        }`}
                      >
                        {domain.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  {activeDomainPreset.note}
                </p>
              </div>

              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  2. Select Subcommand
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {WIZARD_ACTIONS.map((action) => {
                    const active = action.id === selectedAction;
                    return (
                      <button
                        key={action.id}
                        type="button"
                        data-testid={`wizard-action-${action.id}`}
                        aria-pressed={active}
                        onClick={() => setSelectedAction(action.id)}
                        className={`rounded-xl border px-3 py-2 text-left font-mono text-xs font-semibold transition-colors ${
                          active
                            ? "border-emerald-400/75 bg-emerald-950/35 text-emerald-200"
                            : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                        }`}
                      >
                        {action.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  {activeActionMeta.summary}
                </p>
              </div>

              <div>
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  3. Toggle CLI Flags (Scoped Automatically per Action)
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {FLAG_CONTROLS.map((ctrl) => {
                    const pressed = flags[ctrl.key];
                    return (
                      <button
                        key={ctrl.key}
                        type="button"
                        data-testid={ctrl.testId}
                        aria-pressed={pressed}
                        onClick={() => toggleFlag(ctrl.key)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 font-mono text-xs transition-colors ${
                          pressed
                            ? "border-cyan-400/65 bg-cyan-950/30 text-cyan-200"
                            : "border-slate-800 bg-[#0A0F18] text-slate-400 hover:border-slate-700 hover:text-slate-200"
                        }`}
                      >
                        <span className="font-semibold">{ctrl.flag}</span>
                        <span className="text-[10px] text-slate-400">({ctrl.scope})</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-[#05070B] p-4 sm:p-5 lg:col-span-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-emerald-300">
                    Generated Command ({activeActionMeta.label} · {activeDomainPreset.id})
                  </span>
                  <button
                    type="button"
                    data-testid="wizard-copy-cmd"
                    onClick={handleCopyWizardCmd}
                    aria-label={`Copy generated ${activeActionMeta.label} CLI command`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/12 px-3 py-1.5 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/75 hover:bg-emerald-500/20"
                  >
                    {copiedKey === "wizard" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                        <span>Copy command</span>
                      </>
                    )}
                  </button>
                </div>

                <pre
                  data-testid="wizard-command-output"
                  className="precision-scroll mt-3 overflow-x-auto rounded-xl border border-slate-800 bg-[#080D16] p-3.5 font-mono text-xs leading-6 text-cyan-200 whitespace-pre-wrap break-all"
                >
                  <code>{wizardResult.command}</code>
                </pre>

                <div className="mt-4">
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Active Flags Emitted
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {wizardResult.applicableFlags.map((f) => (
                      <span
                        key={f}
                        className="rounded-md border border-emerald-500/35 bg-emerald-950/25 px-2 py-0.5 font-mono text-[11px] text-emerald-200"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {wizardResult.ignoredNotes.length > 0 && (
                <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-950/20 p-3">
                  <div className="font-mono text-[11px] font-semibold text-amber-300">
                    Omitted non-applicable toggles for {activeActionMeta.label}:
                  </div>
                  <p className="mt-1 font-mono text-[11px] leading-relaxed text-slate-300">
                    {wizardResult.ignoredNotes.join(" · ")}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Part 2: Live Report & Diagnostic Output Explorer */}
        <div className="mt-12">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2 font-mono text-xs font-semibold text-emerald-400">
              <Activity className="h-4 w-4" aria-hidden="true" />
              <span>Live Report &amp; Diagnostic Output Explorer</span>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleCopyReportLink}
                data-testid="report-explorer-copy-link"
                aria-label={`Copy deep link to ${selectedReport.label} preview`}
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
                onClick={handleCopyReportOutput}
                data-testid="report-explorer-copy-output"
                aria-label={`Copy ${selectedReport.label} sample output`}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/70 hover:bg-emerald-500/20"
              >
                {copiedKey === "output" ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    <span>Output copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    <span>Copy output</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Live report and diagnostic previews"
            className="mt-4 flex flex-wrap gap-2"
          >
            {REPORT_PREVIEWS.map((item, idx) => {
              const active = item.id === selectedReport.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`report-tab-${item.id}`}
                  aria-selected={active}
                  aria-controls={`report-panel-${item.id}`}
                  tabIndex={active ? 0 : -1}
                  data-testid={`report-explorer-tab-${item.id}`}
                  onClick={() => onSelectTab(item.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-xs font-semibold transition-colors ${
                    active
                      ? "border-cyan-400/75 bg-cyan-950/35 text-cyan-200"
                      : "border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-700 hover:text-slate-100"
                  }`}
                >
                  {item.statusKind === "fail" ? (
                    <ShieldAlert className="h-3.5 w-3.5 text-rose-400" aria-hidden="true" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          <div
            role="tabpanel"
            id={`report-panel-${selectedReport.id}`}
            aria-labelledby={`report-tab-${selectedReport.id}`}
            className="glass-panel mt-5 overflow-hidden rounded-2xl border border-slate-800/90"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#080D16] px-5 py-4">
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="text-lg font-bold text-slate-50">{selectedReport.label}</h3>
                  <span
                    className={`rounded-md border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${statusBadgeStyle(
                      selectedReport.statusKind
                    )}`}
                  >
                    {selectedReport.badge}
                  </span>
                </div>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                  {selectedReport.summary}
                </p>
              </div>
              <span className="rounded-lg border border-slate-800 bg-[#05070B] px-3 py-1.5 font-mono text-[11px] text-cyan-300">
                {selectedReport.artifactLabel}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-6 p-5 sm:p-6 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-4">
                <div>
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Reproducing Command
                  </div>
                  <pre className="precision-scroll mt-2 overflow-x-auto rounded-xl border border-slate-800 bg-[#05070B] p-3 font-mono text-xs leading-5 text-cyan-200 whitespace-pre-wrap break-all">
                    <code>{selectedReport.command}</code>
                  </pre>
                </div>

                <div>
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Verified Highlights
                  </div>
                  <ul className="mt-2 space-y-2">
                    {selectedReport.highlights.map((bullet) => (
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

              <div className="lg:col-span-8">
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Artifact &amp; Console Preview
                </div>
                <pre className="precision-scroll mt-2 max-h-[380px] overflow-auto rounded-xl border border-slate-800 bg-[#05070B] p-4 font-mono text-xs leading-5 text-slate-200">
                  <code>{selectedReport.previewCode}</code>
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
