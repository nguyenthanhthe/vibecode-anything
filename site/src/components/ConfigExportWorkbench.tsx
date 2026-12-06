import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import {
  Check,
  Copy,
  FileCode2,
  GitBranch,
  Link2,
  Lock,
  Settings2,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  API_INGEST_PRESETS,
  buildActionYaml,
  CI_REMEDIATION_LOOP,
  CODEGEN_STACK_SCENARIOS,
  CONFIG_PRESETS,
  DEFAULT_CI_TOGGLES,
  EXPORTER_SPECS,
  LINT_STRENGTH_SCENARIOS,
  MOCK_SDK_NOTE,
  SDK_PLUGIN_SCENARIOS,
  WATCH_IMPORT_SCENARIOS,
  WORKBENCH_TABS,
  type ApiIngestPresetId,
  type CiGateToggles,
  type CodegenStackScenarioId,
  type ConfigPresetId,
  type ExporterCommandId,
  type LintStrengthModeId,
  type SdkPluginScenarioId,
  type ValidVibecodeConfigFields,
  type WatchImportScenarioId,
  type WorkbenchTabId,
} from "../data/workbenchData";

interface ConfigExportWorkbenchProps {
  activeTab: WorkbenchTabId;
  onSelectTab: (tab: WorkbenchTabId) => void;
}

const CI_TOGGLE_META: Array<{ key: keyof CiGateToggles; label: string; hint: string }> = [
  { key: "strict", label: "strict", hint: "Fail on soft parity drift" },
  { key: "cache", label: "cache", hint: "SHA-256 replay cache" },
  { key: "baseline", label: "baseline", hint: "PR regression diff" },
  { key: "badge", label: "badge", hint: "SVG parity badge" },
  { key: "sarif", label: "sarif", hint: "SARIF 2.1.0 security" },
  { key: "junit", label: "junit", hint: "JUnit XML test report" },
];

export function ConfigExportWorkbench({
  activeTab,
  onSelectTab,
}: ConfigExportWorkbenchProps) {
  const [selectedPresetId, setSelectedPresetId] = useState<ConfigPresetId>("cli-parity");
  const [strictFlag, setStrictFlag] = useState<boolean>(true);
  const [fsDiffFlag, setFsDiffFlag] = useState<boolean>(true);
  const [noDefaultProbesFlag, setNoDefaultProbesFlag] = useState<boolean>(false);

  const [selectedExporterId, setSelectedExporterId] = useState<ExporterCommandId>("export-tests");
  const [selectedFormatByExporter, setSelectedFormatByExporter] = useState<
    Partial<Record<ExporterCommandId, string>>
  >({});

  const [ciToggles, setCiToggles] = useState<CiGateToggles>(DEFAULT_CI_TOGGLES);

  const [selectedApiPresetId, setSelectedApiPresetId] = useState<ApiIngestPresetId>("openapi");
  const [selectedLintModeId, setSelectedLintModeId] = useState<LintStrengthModeId>("weak-contract");
  const [selectedSdkScenarioId, setSelectedSdkScenarioId] =
    useState<SdkPluginScenarioId>("discover-lock");
  const [selectedWatchScenarioId, setSelectedWatchScenarioId] =
    useState<WatchImportScenarioId>("from-tests-fs-diff");
  const [selectedCodegenScenarioId, setSelectedCodegenScenarioId] =
    useState<CodegenStackScenarioId>("clients-har-mcp");

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const keyTimerRef = useRef<number | null>(null);
  const linkTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (keyTimerRef.current !== null) {
        window.clearTimeout(keyTimerRef.current);
      }
      if (linkTimerRef.current !== null) {
        window.clearTimeout(linkTimerRef.current);
      }
    };
  }, []);

  const selectedPreset =
    CONFIG_PRESETS.find((p) => p.id === selectedPresetId) ?? CONFIG_PRESETS[0];

  const handleSelectPreset = (presetId: ConfigPresetId) => {
    const next = CONFIG_PRESETS.find((p) => p.id === presetId);
    if (!next) return;
    setSelectedPresetId(presetId);
    setStrictFlag(next.config.strict ?? true);
    setFsDiffFlag(next.config.fsDiff ?? false);
    setNoDefaultProbesFlag(next.config.noDefaultProbes ?? false);
  };

  const liveConfigJson = useMemo(() => {
    const base = selectedPreset.config;
    const assembled: ValidVibecodeConfigFields = {
      domain: base.domain,
      name: base.name,
      source: base.source,
      target: base.target,
      ...(base.device ? { device: base.device } : {}),
      ...(base.baseUrl ? { baseUrl: base.baseUrl } : {}),
      noDefaultProbes: noDefaultProbesFlag,
      strict: strictFlag,
      fsDiff: fsDiffFlag,
      ...(typeof base.timeoutMs === "number" ? { timeoutMs: base.timeoutMs } : {}),
    };
    return JSON.stringify(assembled, null, 2);
  }, [selectedPreset, strictFlag, fsDiffFlag, noDefaultProbesFlag]);

  const configRunCommands = useMemo(
    () =>
      `vibecode-anything ingest --config .vibecode/config.json --force\nvibecode-anything verify --config .vibecode/config.json${strictFlag ? " --strict" : ""}`,
    [strictFlag]
  );

  const selectedExporter =
    EXPORTER_SPECS.find((e) => e.id === selectedExporterId) ?? EXPORTER_SPECS[0];

  const activeExporterFormat =
    selectedExporter.formats.length === 0
      ? null
      : (selectedFormatByExporter[selectedExporter.id] ?? selectedExporter.defaultFormat);

  const exporterCommand = selectedExporter.buildCommand(activeExporterFormat);
  const exporterPreview = selectedExporter.buildPreview(activeExporterFormat);

  const actionYaml = useMemo(() => buildActionYaml(ciToggles), [ciToggles]);

  const selectedApiPreset =
    API_INGEST_PRESETS.find((p) => p.id === selectedApiPresetId) ?? API_INGEST_PRESETS[0];
  const selectedLintMode =
    LINT_STRENGTH_SCENARIOS.find((m) => m.id === selectedLintModeId) ?? LINT_STRENGTH_SCENARIOS[0];
  const selectedSdkScenario =
    SDK_PLUGIN_SCENARIOS.find((s) => s.id === selectedSdkScenarioId) ?? SDK_PLUGIN_SCENARIOS[0];
  const selectedWatchScenario =
    WATCH_IMPORT_SCENARIOS.find((s) => s.id === selectedWatchScenarioId) ??
    WATCH_IMPORT_SCENARIOS[0];
  const selectedCodegenScenario =
    CODEGEN_STACK_SCENARIOS.find((s) => s.id === selectedCodegenScenarioId) ??
    CODEGEN_STACK_SCENARIOS[0];

  const primaryOutputText =
    activeTab === "config"
      ? liveConfigJson
      : activeTab === "exporters"
        ? exporterPreview.code
        : activeTab === "mock-lint"
          ? `${selectedApiPreset.mockDryRunJson}\n\n${selectedLintMode.lintOutputJson}`
          : activeTab === "sdk-plugins"
            ? `${selectedSdkScenario.cliOutput}\n\n${selectedSdkScenario.sdkCode}`
            : activeTab === "watch-import"
              ? `${selectedWatchScenario.cliOutput}\n\n${selectedWatchScenario.sdkCode}`
              : activeTab === "codegen-stack"
                ? `${selectedCodegenScenario.cliOutput}\n\n${selectedCodegenScenario.sdkCode}`
                : actionYaml;

  const handleCopyText = (key: string, value: string) => {
    setCopiedKey(key);
    try {
      void navigator.clipboard?.writeText(value)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless environments
    }
    if (keyTimerRef.current !== null) {
      window.clearTimeout(keyTimerRef.current);
    }
    keyTimerRef.current = window.setTimeout(() => {
      keyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const handleCopyLink = () => {
    window.history.replaceState(null, "", `#workbench=${activeTab}`);
    setCopiedLink(true);
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless browsers
    }
    if (linkTimerRef.current !== null) {
      window.clearTimeout(linkTimerRef.current);
    }
    linkTimerRef.current = window.setTimeout(() => {
      linkTimerRef.current = null;
      setCopiedLink(false);
    }, 1600);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % WORKBENCH_TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + WORKBENCH_TABS.length) % WORKBENCH_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = WORKBENCH_TABS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectTab(WORKBENCH_TABS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const activeTabMeta = WORKBENCH_TABS.find((t) => t.id === activeTab) ?? WORKBENCH_TABS[0];

  return (
    <section
      id="workbench"
      data-testid="workbench-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-cyan-400">
              <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Config, Vault Boundary &amp; Exporter Workbench · v0.5.0</span>
            </div>
            <h2 className="mt-2 text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Configure once, export 12 formats, gate every PR
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Generate shell-safe <code className="font-mono text-cyan-300">.vibecode/config.json</code>{" "}
              <code className="font-mono text-slate-200">CommandSpec</code> argv arrays, inspect all 12
              vault-stripped exporters, and configure the <code className="font-mono text-emerald-300">action.yml</code>{" "}
              remediation loop.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyLink}
              data-testid="workbench-copy-link"
              aria-label={`Copy deep link to ${activeTabMeta.label}`}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-[#0A0F18] px-3.5 py-2 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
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
          </div>
        </div>

        {/* WAI-ARIA Tablist */}
        <div
          className="mt-8 flex flex-wrap gap-2 rounded-2xl border border-slate-800/90 bg-[#080D15] p-2"
          role="tablist"
          aria-label="Config, Exporter, and CI Parity Gate Workbench"
        >
          {WORKBENCH_TABS.map((tab, idx) => {
            const selected = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`workbench-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls="workbench-panel"
                tabIndex={selected ? 0 : -1}
                data-testid={`workbench-tab-${tab.id}`}
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`relative rounded-xl px-4 py-2.5 text-xs font-semibold transition-colors sm:text-sm ${
                  selected ? "text-slate-950" : "text-slate-300 hover:text-white"
                }`}
              >
                {selected && (
                  <motion.span
                    layoutId="workbench-active-tab"
                    transition={{ type: "spring", stiffness: 380, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-cyan-400"
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* WAI-ARIA Tabpanel */}
        <div
          id="workbench-panel"
          role="tabpanel"
          aria-labelledby={`workbench-tab-${activeTab}`}
          tabIndex={0}
          className="glass-panel mt-5 rounded-2xl p-5 sm:p-7"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
            <p className="text-sm text-slate-300">{activeTabMeta.subtitle}</p>
            <button
              type="button"
              onClick={() => handleCopyText("output", primaryOutputText)}
              data-testid="workbench-copy-output"
              aria-label={
                activeTab === "config"
                  ? "Copy generated .vibecode/config.json"
                  : activeTab === "exporters"
                    ? `Copy ${selectedExporter.label} preview output`
                    : activeTab === "mock-lint"
                      ? `Copy ${selectedApiPreset.label} mock --dry-run and lint --strength output`
                      : activeTab === "sdk-plugins"
                        ? `Copy ${selectedSdkScenario.label} CLI and SDK output`
                        : activeTab === "watch-import"
                          ? `Copy ${selectedWatchScenario.label} CLI and SDK output`
                          : activeTab === "codegen-stack"
                            ? `Copy ${selectedCodegenScenario.label} CLI and SDK output`
                            : "Copy GitHub Action parity.yml workflow"
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
            >
              {copiedKey === "output" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Copied output</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {activeTab === "config"
                      ? "Copy config.json"
                      : activeTab === "exporters"
                        ? "Copy preview"
                        : activeTab === "mock-lint"
                          ? "Copy mock & lint"
                          : activeTab === "sdk-plugins"
                            ? "Copy SDK & CLI"
                            : activeTab === "watch-import"
                              ? "Copy Import & Watch"
                              : activeTab === "codegen-stack"
                                ? "Copy Codegen & Load"
                                : "Copy YAML"}
                  </span>
                </>
              )}
            </button>
          </div>

          {activeTab === "config" && (
            <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left Controls */}
              <div className="space-y-5 lg:col-span-5">
                <div>
                  <div className="font-mono text-xs font-semibold text-cyan-300">
                    1. Select Stack Preset
                  </div>
                  <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                    {CONFIG_PRESETS.map((preset) => {
                      const active = preset.id === selectedPresetId;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => handleSelectPreset(preset.id)}
                          data-testid={`workbench-preset-${preset.id}`}
                          className={`rounded-xl border p-3 text-left transition-colors ${
                            active
                              ? "border-cyan-400/60 bg-cyan-950/30 text-slate-50"
                              : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold">{preset.label}</span>
                            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                              {preset.badge}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-slate-400">{preset.summary}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="font-mono text-xs font-semibold text-cyan-300">
                    2. Toggle VibecodeConfig Flags
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setStrictFlag((v) => !v)}
                      data-testid="workbench-toggle-strict"
                      aria-pressed={strictFlag}
                      className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition-colors ${
                        strictFlag
                          ? "border-emerald-400/60 bg-emerald-500/15 text-emerald-200"
                          : "border-slate-700 bg-[#05070B] text-slate-400"
                      }`}
                    >
                      strict: {String(strictFlag)}
                    </button>
                    <button
                      type="button"
                      onClick={() => setFsDiffFlag((v) => !v)}
                      data-testid="workbench-toggle-fsDiff"
                      aria-pressed={fsDiffFlag}
                      className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition-colors ${
                        fsDiffFlag
                          ? "border-cyan-400/60 bg-cyan-500/15 text-cyan-200"
                          : "border-slate-700 bg-[#05070B] text-slate-400"
                      }`}
                    >
                      fsDiff: {String(fsDiffFlag)}
                    </button>
                    <button
                      type="button"
                      onClick={() => setNoDefaultProbesFlag((v) => !v)}
                      data-testid="workbench-toggle-noDefaultProbes"
                      aria-pressed={noDefaultProbesFlag}
                      className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition-colors ${
                        noDefaultProbesFlag
                          ? "border-amber-400/60 bg-amber-500/15 text-amber-200"
                          : "border-slate-700 bg-[#05070B] text-slate-400"
                      }`}
                    >
                      noDefaultProbes: {String(noDefaultProbesFlag)}
                    </button>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                      <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Run with --config</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyText("config-cmds", configRunCommands)}
                      aria-label="Copy verify command with --config"
                      className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                    >
                      {copiedKey === "config-cmds" ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          <span>Copy CLI</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="precision-scroll mt-2.5 overflow-x-auto font-mono text-xs leading-6 text-cyan-200">
                    <code>{configRunCommands}</code>
                  </pre>
                  <p className="mt-2 text-xs text-slate-400">
                    Only <code className="font-mono text-slate-200">lock</code>,{" "}
                    <code className="font-mono text-slate-200">ingest</code>, and{" "}
                    <code className="font-mono text-slate-200">verify</code> load{" "}
                    <code className="font-mono text-cyan-300">--config</code>; paths inside{" "}
                    <code className="font-mono text-amber-300">~/.vibecode-vault/</code> are rejected.
                  </p>
                </div>
              </div>

              {/* Right Generated JSON */}
              <div className="lg:col-span-7">
                <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                  <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-3">
                    <span className="font-mono text-xs font-semibold text-slate-200">
                      .vibecode/config.json
                    </span>
                    <span className="font-mono text-[11px] text-emerald-300">
                      Schema-verified · CommandSpec argv
                    </span>
                  </div>
                  <pre
                    data-testid="workbench-config-json"
                    className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-emerald-200"
                  >
                    <code>{liveConfigJson}</code>
                  </pre>
                </div>
              </div>
            </div>
          )}

          {activeTab === "exporters" && (
            <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left 12 Exporter Selector */}
              <div className="space-y-4 lg:col-span-5">
                <div className="font-mono text-xs font-semibold text-cyan-300">
                  All {EXPORTER_SPECS.length} Zero-Dependency Exporters
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
                  {EXPORTER_SPECS.map((exp) => {
                    const active = exp.id === selectedExporter.id;
                    return (
                      <button
                        key={exp.id}
                        type="button"
                        onClick={() => setSelectedExporterId(exp.id)}
                        data-testid={`workbench-exporter-${exp.id}`}
                        className={`rounded-xl border px-3 py-2 text-left font-mono text-xs transition-colors ${
                          active
                            ? "border-emerald-400/60 bg-emerald-950/30 font-semibold text-emerald-200"
                            : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700 hover:text-white"
                        }`}
                      >
                        <div>{exp.label}</div>
                        <div className="mt-0.5 text-[10px] text-slate-400">
                          {exp.formats.length > 0 ? `${exp.formats.length} formats` : "W3C HAR 1.2"}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Vault Holdout Stripping Callout */}
                <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/20 p-4">
                  <div className="flex items-center gap-2 font-mono text-xs font-semibold text-emerald-300">
                    <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Vault &amp; Secret Stripping Boundary</span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-300">
                    {selectedExporter.vaultNote}
                  </p>
                </div>
              </div>

              {/* Right Format Switcher + CLI + Preview */}
              <div className="space-y-4 lg:col-span-7">
                <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="font-mono text-base font-bold text-slate-100">
                        {selectedExporter.label}
                      </h3>
                      <p className="mt-1 text-xs text-slate-300">{selectedExporter.summary}</p>
                    </div>
                    <span className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-cyan-300">
                      {selectedExporter.category}
                    </span>
                  </div>

                  {/* Format Pills */}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-slate-400">--format:</span>
                    {selectedExporter.formats.length > 0 ? (
                      selectedExporter.formats.map((fmt) => {
                        const fmtActive = fmt === activeExporterFormat;
                        return (
                          <button
                            key={fmt}
                            type="button"
                            onClick={() =>
                              setSelectedFormatByExporter((prev) => ({
                                ...prev,
                                [selectedExporter.id]: fmt,
                              }))
                            }
                            data-testid={`workbench-format-${fmt}`}
                            className={`rounded-lg border px-2.5 py-1 font-mono text-xs transition-colors ${
                              fmtActive
                                ? "border-cyan-400/70 bg-cyan-500/20 font-semibold text-cyan-200"
                                : "border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600"
                            }`}
                          >
                            {fmt}
                          </button>
                        );
                      })
                    ) : (
                      <span className="rounded-lg border border-amber-500/40 bg-amber-950/25 px-2.5 py-1 font-mono text-[11px] text-amber-200">
                        No --format flag (always emits W3C HAR 1.2)
                      </span>
                    )}
                  </div>

                  {/* CLI Flags + Copy Command */}
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-slate-400">
                    <span>Flags:</span>
                    {selectedExporter.flags.map((flag) => (
                      <code
                        key={flag}
                        className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-cyan-300"
                      >
                        {flag}
                      </code>
                    ))}
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#070B12] px-3 py-2">
                    <code className="precision-scroll overflow-x-auto font-mono text-xs text-emerald-300 whitespace-nowrap">
                      {exporterCommand}
                    </code>
                    <button
                      type="button"
                      onClick={() => handleCopyText("exp-cmd", exporterCommand)}
                      aria-label={`Copy ${selectedExporter.label} CLI command`}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                    >
                      {copiedKey === "exp-cmd" ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Output Preview */}
                <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                  <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                    <span className="inline-flex items-center gap-1.5 font-mono text-xs text-slate-200">
                      <FileCode2 className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                      <span>{exporterPreview.filename}</span>
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      Holdout-stripped output
                    </span>
                  </div>
                  <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
                    <code>{exporterPreview.code}</code>
                  </pre>
                </div>
              </div>
            </div>
          )}

          {activeTab === "ci-gate" && (
            <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left Action Toggles + YAML */}
              <div className="space-y-4 lg:col-span-6">
                <div>
                  <div className="flex items-center gap-2 font-mono text-xs font-semibold text-cyan-300">
                    <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>GitHub Action Inputs (nguyenthanhthe/vibecode-anything@v0.4.0)</span>
                  </div>
                  <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {CI_TOGGLE_META.map((item) => {
                      const enabled = ciToggles[item.key];
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() =>
                            setCiToggles((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                          }
                          data-testid={`workbench-ci-toggle-${item.key}`}
                          aria-pressed={enabled}
                          className={`rounded-xl border p-2.5 text-left transition-colors ${
                            enabled
                              ? "border-emerald-400/60 bg-emerald-950/25 text-slate-100"
                              : "border-slate-800 bg-[#05070B] text-slate-400 hover:border-slate-700"
                          }`}
                        >
                          <div className="flex items-center justify-between font-mono text-xs font-semibold">
                            <span>{item.label}</span>
                            <span className={enabled ? "text-emerald-300" : "text-slate-400"}>
                              {enabled ? "ON" : "OFF"}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-400">{item.hint}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                  <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                    <span className="font-mono text-xs font-semibold text-slate-200">
                      .github/workflows/parity.yml
                    </span>
                    <span className="font-mono text-[11px] text-emerald-300">
                      target required · action.yml pinned
                    </span>
                  </div>
                  <pre
                    data-testid="workbench-ci-yaml"
                    className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-cyan-200"
                  >
                    <code>{actionYaml}</code>
                  </pre>
                </div>
              </div>

              {/* Right 4-Step Remediation Loop */}
              <div className="space-y-3 lg:col-span-6">
                <div className="flex items-center gap-2 font-mono text-xs font-semibold text-emerald-300">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>CI Failure Remediation Loop (v0.5.0 CLI)</span>
                </div>
                {CI_REMEDIATION_LOOP.map((step) => (
                  <div
                    key={step.step}
                    className="rounded-xl border border-slate-800 bg-[#05070B] p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-100">
                        <span className="text-cyan-400">{step.step}.</span> {step.label}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyText(`rem-${step.step}`, step.command)}
                        aria-label={`Copy step ${step.step} ${step.label} command`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                      >
                        {copiedKey === `rem-${step.step}` ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll mt-2 overflow-x-auto font-mono text-xs text-emerald-300">
                      <code>{step.command}</code>
                    </pre>
                    <p className="mt-1.5 text-xs text-slate-400">{step.purpose}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === "mock-lint" && (
            <div className="mt-6 space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Left: 11-Format API Ingest Presets & Lint/Doctor Controls */}
                <div className="space-y-5 lg:col-span-5">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      1. Select API Spec or Trace Format (11 Formats)
                    </div>
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                      {API_INGEST_PRESETS.map((preset) => {
                        const active = preset.id === selectedApiPreset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => setSelectedApiPresetId(preset.id)}
                            data-testid={`workbench-api-format-${preset.id}`}
                            aria-pressed={active}
                            className={`rounded-xl border p-3 text-left transition-colors ${
                              active
                                ? "border-cyan-400/60 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold sm:text-sm">{preset.label}</span>
                              <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                                {preset.domainFlag}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">{preset.summary}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Ingest &amp; Offline Example</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyText("api-ingest-cmd", selectedApiPreset.ingestCommand)}
                        aria-label={`Copy ${selectedApiPreset.label} ingest command`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                      >
                        {copiedKey === "api-ingest-cmd" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll mt-2 overflow-x-auto font-mono text-xs text-cyan-200">
                      <code>{selectedApiPreset.ingestCommand}</code>
                    </pre>
                    <p className="mt-2 font-mono text-[11px] text-slate-400">
                      Repro:{" "}
                      <code className="text-emerald-300">
                        {selectedApiPreset.examplePath.endsWith(".test.ts") ? "node --test " : "node "}
                        {selectedApiPreset.examplePath}
                      </code>
                    </p>
                  </div>

                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      2. Toggle lint --strength Audit Mode
                    </div>
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                      {LINT_STRENGTH_SCENARIOS.map((mode) => {
                        const active = mode.id === selectedLintMode.id;
                        return (
                          <button
                            key={mode.id}
                            type="button"
                            onClick={() => setSelectedLintModeId(mode.id)}
                            data-testid={`workbench-lint-mode-${mode.id}`}
                            aria-pressed={active}
                            className={`rounded-xl border p-3 text-left transition-colors ${
                              active
                                ? mode.exitCode === 0
                                  ? "border-emerald-400/60 bg-emerald-950/30 text-slate-50"
                                  : "border-rose-400/60 bg-rose-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-xs font-semibold">{mode.label}</span>
                              <span
                                className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                                  mode.exitCode === 0
                                    ? "border-emerald-500/40 bg-emerald-950/40 text-emerald-300"
                                    : "border-rose-500/40 bg-rose-950/40 text-rose-300"
                                }`}
                              >
                                {mode.score}/100
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">{mode.summary}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Right: Mock Dry-Run Preview, Lint/Doctor Output & CLI Snippets */}
                <div className="space-y-4 lg:col-span-7">
                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      Quick CLI Commands (v0.5.0 origin/master)
                    </div>
                    <div className="mt-2.5 space-y-2">
                      {[
                        {
                          key: "mock-dry",
                          cmd: "vibecode-anything mock --port 0 --dry-run --pretty",
                        },
                        {
                          key: "lint-str",
                          cmd: "vibecode-anything lint --strength --strict --pretty",
                        },
                        {
                          key: "doc-proj",
                          cmd: "vibecode-anything doctor --scope project --pretty",
                        },
                      ].map((item) => (
                        <div
                          key={item.key}
                          className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#070B12] px-3 py-2"
                        >
                          <code className="precision-scroll overflow-x-auto font-mono text-xs text-emerald-300 whitespace-nowrap">
                            {item.cmd}
                          </code>
                          <button
                            type="button"
                            onClick={() => handleCopyText(item.key, item.cmd)}
                            aria-label={`Copy ${item.cmd}`}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                          >
                            {copiedKey === item.key ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" aria-hidden="true" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2.5 text-xs leading-relaxed text-slate-400">
                      {MOCK_SDK_NOTE}
                    </p>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        mock --port 0 --dry-run --pretty ({selectedApiPreset.formatBadge})
                      </span>
                      <span className="font-mono text-[11px] text-emerald-300">
                        Holdouts excluded · Headers scrubbed
                      </span>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-cyan-200">
                      <code>{selectedApiPreset.mockDryRunJson}</code>
                    </pre>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        lint --strength --strict --pretty (Grade {selectedLintMode.grade} · {selectedLintMode.score}/100)
                      </span>
                      <span
                        className={`font-mono text-[11px] ${
                          selectedLintMode.exitCode === 0 ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        exit {selectedLintMode.exitCode}
                      </span>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
                      <code>{selectedLintMode.lintOutputJson}</code>
                    </pre>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        {selectedLintMode.doctorCommand}
                      </span>
                      <span className="font-mono text-[11px] text-cyan-300">
                        7 checks · 7 MCP clients · 4 agent CLIs
                      </span>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-emerald-200">
                      <code>{selectedLintMode.doctorOutputJson}</code>
                    </pre>
                  </div>
                </div>
              </div>

              <figure className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B] p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    v0.5.0 Multi-Format Ingest, Holdout-Safe Mock Sandbox &amp; Lint Strength Flow
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on origin/master · v0.5.0
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${import.meta.env.BASE_URL}api-mock-and-lint-strength.svg`}
                    alt="vibecode-anything v0.5.0 diagram illustrating 11 API spec and trace ingestors, holdout-excluding mock --port 0 --dry-run sandbox, 12-code lint --strength mutation scoring, and 7-check doctor auditor"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </figure>
            </div>
          )}

          {activeTab === "sdk-plugins" && (
            <div className="mt-6 space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Left: Scenario Selector + Copyable CLI Commands */}
                <div className="space-y-5 lg:col-span-5">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      1. Select v0.5.0 Lifecycle Stage
                    </div>
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                      {SDK_PLUGIN_SCENARIOS.map((scenario) => {
                        const active = scenario.id === selectedSdkScenario.id;
                        return (
                          <button
                            key={scenario.id}
                            type="button"
                            onClick={() => setSelectedSdkScenarioId(scenario.id)}
                            data-testid={`workbench-sdk-scenario-${scenario.id}`}
                            aria-pressed={active}
                            className={`rounded-xl border p-3 text-left transition-colors ${
                              active
                                ? "border-cyan-400/60 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold sm:text-sm">
                                {scenario.label}
                              </span>
                              <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                                {scenario.badge}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">{scenario.summary}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>CLI Commands &amp; Offline Walkthrough</span>
                      </span>
                    </div>
                    <div className="mt-2.5 space-y-2">
                      {selectedSdkScenario.cliCommands.map((cmdItem) => (
                        <div
                          key={cmdItem.id}
                          className="rounded-lg border border-slate-800 bg-[#070B12] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] text-slate-400">
                              {cmdItem.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyText(cmdItem.id, cmdItem.command)}
                              aria-label={`Copy ${cmdItem.command}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                            >
                              {copiedKey === cmdItem.id ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" aria-hidden="true" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="precision-scroll mt-1.5 overflow-x-auto font-mono text-xs text-cyan-200">
                            <code>{cmdItem.command}</code>
                          </pre>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2.5 font-mono text-[11px] text-slate-400">
                      Repro:{" "}
                      <code className="text-emerald-300">
                        node {selectedSdkScenario.examplePath}
                      </code>
                    </p>
                  </div>
                </div>

                {/* Right: CLI Output Preview + Copyable TypeScript SDK */}
                <div className="space-y-4 lg:col-span-7">
                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        {selectedSdkScenario.cliOutputTitle}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText("sdk-cli-out", selectedSdkScenario.cliOutput)
                        }
                        aria-label={`Copy ${selectedSdkScenario.cliOutputTitle} output`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                      >
                        {copiedKey === "sdk-cli-out" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-cyan-200">
                      <code>{selectedSdkScenario.cliOutput}</code>
                    </pre>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-slate-200">
                        <FileCode2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>{selectedSdkScenario.sdkTitle} (TypeScript SDK)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyText("sdk-ts-code", selectedSdkScenario.sdkCode)}
                        aria-label={`Copy ${selectedSdkScenario.sdkTitle} TypeScript snippet`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-emerald-400/50"
                      >
                        {copiedKey === "sdk-ts-code" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy SDK</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-emerald-200">
                      <code>{selectedSdkScenario.sdkCode}</code>
                    </pre>
                  </div>
                </div>
              </div>

              <figure className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B] p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    v0.5.0 Discover, Refactor Lock, Contract Merge &amp; Confined Plugin SDK Flow
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on origin/master · v0.5.0
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${import.meta.env.BASE_URL}discover-lock-plugin-pipeline.svg`}
                    alt="vibecode-anything v0.5.0 diagram illustrating discover bounded scanning, lock --check SHA-256 tamper protection, merge --with --dry-run structural diffing, and confined --plugin verification with --concurrency 4"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </figure>
            </div>
          )}

          {activeTab === "watch-import" && (
            <div className="mt-6 space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Left: Scenario Selector + Copyable CLI Commands */}
                <div className="space-y-5 lg:col-span-5">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      1. Select Brownfield &amp; Watch Workflow
                    </div>
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                      {WATCH_IMPORT_SCENARIOS.map((scenario) => {
                        const active = scenario.id === selectedWatchScenario.id;
                        return (
                          <button
                            key={scenario.id}
                            type="button"
                            onClick={() => setSelectedWatchScenarioId(scenario.id)}
                            data-testid={`workbench-watch-scenario-${scenario.id}`}
                            aria-pressed={active}
                            className={`rounded-xl border p-3 text-left transition-colors ${
                              active
                                ? "border-cyan-400/60 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold sm:text-sm">
                                {scenario.label}
                              </span>
                              <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                                {scenario.badge}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">{scenario.summary}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>CLI Commands &amp; Offline Walkthrough</span>
                      </span>
                    </div>
                    <div className="mt-2.5 space-y-2">
                      {selectedWatchScenario.cliCommands.map((cmdItem) => (
                        <div
                          key={cmdItem.id}
                          className="rounded-lg border border-slate-800 bg-[#070B12] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] text-slate-400">
                              {cmdItem.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyText(cmdItem.id, cmdItem.command)}
                              aria-label={`Copy ${cmdItem.command}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                            >
                              {copiedKey === cmdItem.id ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" aria-hidden="true" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="precision-scroll mt-1.5 overflow-x-auto font-mono text-xs text-cyan-200">
                            <code>{cmdItem.command}</code>
                          </pre>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2.5 font-mono text-[11px] text-slate-400">
                      Repro:{" "}
                      <code className="text-emerald-300">
                        node {selectedWatchScenario.examplePath}
                      </code>
                    </p>
                  </div>
                </div>

                {/* Right: CLI Output Preview + Copyable TypeScript SDK */}
                <div className="space-y-4 lg:col-span-7">
                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        {selectedWatchScenario.cliOutputTitle}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText("watch-cli-out", selectedWatchScenario.cliOutput)
                        }
                        aria-label={`Copy ${selectedWatchScenario.cliOutputTitle} output`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                      >
                        {copiedKey === "watch-cli-out" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-cyan-200">
                      <code>{selectedWatchScenario.cliOutput}</code>
                    </pre>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-slate-200">
                        <FileCode2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>{selectedWatchScenario.sdkTitle} (TypeScript SDK)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText("watch-ts-code", selectedWatchScenario.sdkCode)
                        }
                        aria-label={`Copy ${selectedWatchScenario.sdkTitle} TypeScript snippet`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-emerald-400/50"
                      >
                        {copiedKey === "watch-ts-code" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy SDK</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-emerald-200">
                      <code>{selectedWatchScenario.sdkCode}</code>
                    </pre>
                  </div>
                </div>
              </div>

              <figure className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B] p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    v0.5.0 Static Test-Import, Fixture Rollback, --affected / watch --smart &amp; diagnose / flake Flow
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on origin/master · v0.5.0
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${import.meta.env.BASE_URL}test-import-watch-smart.svg`}
                    alt="vibecode-anything v0.5.0 diagram illustrating static --from-tests import, declarative ContractFixtures rollback and --fs-diff sandboxes, --affected and watch --smart reverse-import filtering, and diagnose --brief with multi-run flake detection"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </figure>
            </div>
          )}

          {activeTab === "codegen-stack" && (
            <div className="mt-6 space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Left: Scenario Selector + Copyable CLI Commands */}
                <div className="space-y-5 lg:col-span-5">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-300">
                      1. Select Contract-to-Stack Codegen Workflow
                    </div>
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                      {CODEGEN_STACK_SCENARIOS.map((scenario) => {
                        const active = scenario.id === selectedCodegenScenario.id;
                        return (
                          <button
                            key={scenario.id}
                            type="button"
                            onClick={() => setSelectedCodegenScenarioId(scenario.id)}
                            data-testid={`workbench-codegen-scenario-${scenario.id}`}
                            aria-pressed={active}
                            className={`rounded-xl border p-3 text-left transition-colors ${
                              active
                                ? "border-cyan-400/60 bg-cyan-950/30 text-slate-50"
                                : "border-slate-800 bg-[#05070B] text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold sm:text-sm">
                                {scenario.label}
                              </span>
                              <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                                {scenario.badge}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">{scenario.summary}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>CLI Commands &amp; Offline Walkthrough</span>
                      </span>
                    </div>
                    <div className="mt-2.5 space-y-2">
                      {selectedCodegenScenario.cliCommands.map((cmdItem) => (
                        <div
                          key={cmdItem.id}
                          className="rounded-lg border border-slate-800 bg-[#070B12] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] text-slate-400">
                              {cmdItem.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyText(cmdItem.id, cmdItem.command)}
                              aria-label={`Copy ${cmdItem.command}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                            >
                              {copiedKey === cmdItem.id ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" aria-hidden="true" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="precision-scroll mt-1.5 overflow-x-auto font-mono text-xs text-cyan-200">
                            <code>{cmdItem.command}</code>
                          </pre>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2.5 font-mono text-[11px] text-slate-400">
                      Repro:{" "}
                      <code className="text-emerald-300">
                        node {selectedCodegenScenario.examplePath}
                      </code>
                    </p>
                  </div>
                </div>

                {/* Right: CLI Output Preview + Copyable TypeScript SDK */}
                <div className="space-y-4 lg:col-span-7">
                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold text-slate-200">
                        {selectedCodegenScenario.cliOutputTitle}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText("codegen-cli-out", selectedCodegenScenario.cliOutput)
                        }
                        aria-label={`Copy ${selectedCodegenScenario.cliOutputTitle} output`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-cyan-400/50"
                      >
                        {copiedKey === "codegen-cli-out" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-cyan-200">
                      <code>{selectedCodegenScenario.cliOutput}</code>
                    </pre>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B]">
                    <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-2.5">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-slate-200">
                        <FileCode2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>{selectedCodegenScenario.sdkTitle} (TypeScript SDK)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText("codegen-ts-code", selectedCodegenScenario.sdkCode)
                        }
                        aria-label={`Copy ${selectedCodegenScenario.sdkTitle} TypeScript snippet`}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-emerald-400/50"
                      >
                        {copiedKey === "codegen-ts-code" ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy SDK</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="precision-scroll overflow-x-auto p-4 font-mono text-xs leading-6 text-emerald-200">
                      <code>{selectedCodegenScenario.sdkCode}</code>
                    </pre>
                  </div>
                </div>
              </div>

              <figure className="overflow-hidden rounded-2xl border border-slate-800 bg-[#05070B] p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-cyan-300">
                    v0.5.0 Contract-to-Stack Codegen, Runtime Validators, Servers, Load &amp; llms.txt Flow
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Live on origin/master · v0.5.0
                  </span>
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#05070B]">
                  <img
                    src={`${import.meta.env.BASE_URL}codegen-stack-pipeline.svg`}
                    alt="vibecode-anything v0.5.0 diagram illustrating contract-to-stack compilation from OpenAPI, AsyncAPI, GraphQL, and Protobuf specs into typed clients, HAR, MCP servers, Zod/TS guards, runnable servers, k6/node-bench load suites, llms.txt docs, and CI pipelines"
                    width={1120}
                    height={460}
                    style={{ aspectRatio: "1120 / 460" }}
                    loading="lazy"
                    className="h-auto w-full object-contain"
                  />
                </div>
              </figure>
            </div>
          )}
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedKey || copiedLink ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
