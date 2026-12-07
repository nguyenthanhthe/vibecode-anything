import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { Check, ChevronDown, Copy, ShieldAlert, Terminal, Zap } from "lucide-react";
import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_TASKS,
  BUG_CLASS_CARDS,
  CACHE_BENCHMARK,
  TOTAL_MUTANTS,
  type BenchmarkFilter,
} from "../data/benchmarkData";

const sumFilter = (f: BenchmarkFilter): number =>
  (f === "all"
    ? BENCHMARK_CATEGORIES
    : BENCHMARK_CATEGORIES.filter((c) => c.filter === f)
  ).reduce((acc, c) => acc + c.mutants, 0);

const FILTERS: Array<{ id: BenchmarkFilter; label: string }> = [
  { id: "all", label: `All Categories (${TOTAL_MUTANTS})` },
  { id: "api", label: `API & Schema (${sumFilter("api")})` },
  { id: "domains", label: `CLI / Web / Repo (${sumFilter("domains")})` },
  { id: "media", label: `Image & Video (${sumFilter("media")})` },
  { id: "security", label: `Vault / Anti-Cheat / Sandbox (${sumFilter("security")})` },
];

const BENCHMARK_CMD = "node benchmarks/run.ts";

export function BenchmarkArena() {
  const [filter, setFilter] = useState<BenchmarkFilter>("all");
  const [expandedCategoryId, setExpandedCategoryId] = useState<string>("api");
  const [expandedBugId, setExpandedBugId] = useState<string>(BUG_CLASS_CARDS[0].id);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyBenchmarkCmd = () => {
    setCopiedCmd(true);
    try {
      void navigator.clipboard?.writeText(BENCHMARK_CMD)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless browsers
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedCmd(false);
    }, 1600);
  };

  const visibleCategories = useMemo(
    () =>
      filter === "all"
        ? BENCHMARK_CATEGORIES
        : BENCHMARK_CATEGORIES.filter((c) => c.filter === filter),
    [filter]
  );

  const totals = useMemo(() => {
    const mutants = visibleCategories.reduce((acc, c) => acc + c.mutants, 0);
    const caught = visibleCategories.reduce((acc, c) => acc + c.oracleCaught, 0);
    const naive = visibleCategories.reduce((acc, c) => acc + c.naiveCaught, 0);
    return { mutants, caught, naive };
  }, [visibleCategories]);

  const visibleBugCards = useMemo(
    () =>
      filter === "all"
        ? BUG_CLASS_CARDS
        : BUG_CLASS_CARDS.filter((c) => c.category === filter || c.category === "security"),
    [filter]
  );

  return (
    <section
      id="benchmarks"
      data-testid="benchmarks-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] bg-precision-grid py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              {TOTAL_MUTANTS} / {TOTAL_MUTANTS} subtle bugs caught vs 0 / {TOTAL_MUTANTS} naive baseline
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Reproducible offline across {BENCHMARK_TASKS} tasks &amp; 9 categories via{" "}
              <code className="font-mono text-cyan-300">node benchmarks/run.ts</code>.
              Every mutant passes happy-path smoke tests (HTTP 200, exit 0, valid dimensions)—and
              every single one is caught by the differential oracle.
            </p>
          </div>
          <div className="flex flex-col items-start gap-3 sm:items-end">
            <div className="font-mono sm:text-right">
              <div className="text-3xl font-bold text-emerald-400 tabular-nums">
                {totals.caught} / {totals.mutants}
              </div>
              <div className="text-xs text-slate-400">
                Filtered recall · Naive: {totals.naive} / {totals.mutants} (0.0%)
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-[#080D15] px-3 py-1.5 font-mono text-xs">
              <Terminal className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
              <code className="text-cyan-200">{BENCHMARK_CMD}</code>
              <button
                type="button"
                onClick={handleCopyBenchmarkCmd}
                data-testid="benchmark-copy-cmd"
                aria-label="Copy benchmark runner command"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
              >
                {copiedCmd ? (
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
        </div>

        {/* Category Filters */}
        <div className="mt-8 flex flex-wrap gap-2">
          {FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                data-testid={`benchmark-filter-${f.id}`}
                aria-pressed={active}
                className={`relative rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors ${
                  active
                    ? "border-cyan-400/60 text-slate-950"
                    : "border-slate-800 bg-[#080D15] text-slate-300 hover:border-slate-600 hover:text-white"
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="benchmark-filter-pill"
                    transition={{ type: "spring", stiffness: 380, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-cyan-400"
                  />
                )}
                <span className="relative z-10">{f.label}</span>
              </button>
            );
          })}
        </div>

        {/* Main Comparative Grid */}
        <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Mutation Recall Bars */}
          <div className="glass-panel rounded-2xl p-5 sm:p-7 lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-4">
              <span className="font-mono text-xs font-semibold text-slate-200">
                Mutation Detection Recall by Suite
              </span>
              <div className="flex items-center gap-4 font-mono text-[11px]">
                <span className="flex items-center gap-1.5 text-emerald-400">
                  <span className="h-2.5 w-2.5 rounded-sm bg-emerald-400" />
                  vibecode-anything (100%)
                </span>
                <span className="flex items-center gap-1.5 text-rose-400">
                  <span className="h-2.5 w-2.5 rounded-sm bg-rose-500" />
                  Naive Vibe-Coding (0%)
                </span>
              </div>
            </div>

            <div className="mt-5 space-y-3">
              {visibleCategories.map((cat) => {
                const catExpanded = expandedCategoryId === cat.id;
                return (
                  <div
                    key={cat.id}
                    className={`rounded-xl border transition-colors ${
                      catExpanded
                        ? "border-cyan-500/45 bg-[#090F1A]"
                        : "border-slate-800/80 bg-[#070B12] hover:border-slate-700"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedCategoryId(catExpanded ? "" : cat.id)}
                      data-testid={`benchmark-category-${cat.id}`}
                      aria-expanded={catExpanded}
                      className="w-full space-y-1.5 p-3.5 text-left"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-slate-100 sm:text-sm">
                          <ChevronDown
                            className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-200 ${
                              catExpanded ? "rotate-180 text-cyan-300" : ""
                            }`}
                            aria-hidden="true"
                          />
                          <span>{cat.name}</span>
                        </span>
                        <span className="font-mono text-xs tabular-nums">
                          <span className="font-bold text-emerald-400">
                            {cat.oracleCaught}/{cat.mutants}
                          </span>
                          <span className="mx-1.5 text-slate-400">vs</span>
                          <span className="text-rose-400">
                            {cat.naiveCaught}/{cat.mutants}
                          </span>
                        </span>
                      </div>
                      <p className="text-xs text-slate-400">{cat.description}</p>
                      <div className="grid grid-cols-1 gap-1.5 pt-1">
                        <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-900">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-cyan-400 transition-[width] duration-300"
                            style={{ width: `${(cat.oracleCaught / cat.mutants) * 100}%` }}
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-900">
                            <div className="h-full w-[2px] rounded-full bg-rose-500" />
                          </div>
                          <span className="w-9 text-right font-mono text-[10px] text-rose-400 tabular-nums">
                            0.0%
                          </span>
                        </div>
                      </div>
                    </button>

                    {catExpanded && (
                      <div className="space-y-3 border-t border-slate-800/80 px-3.5 py-3 text-xs">
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <div className="rounded-lg border border-rose-500/25 bg-[#060910] p-2.5">
                            <div className="font-mono text-[11px] font-semibold text-rose-300">
                              Why naive baseline misses (0/{cat.mutants})
                            </div>
                            <p className="mt-1 leading-relaxed text-slate-300">
                              {cat.naiveBypassMechanism}
                            </p>
                          </div>
                          <div className="rounded-lg border border-emerald-500/25 bg-[#060910] p-2.5">
                            <div className="font-mono text-[11px] font-semibold text-emerald-400">
                              Oracle mechanism ({cat.oracleCaught}/{cat.mutants} caught)
                            </div>
                            <p className="mt-1 leading-relaxed text-slate-300">
                              {cat.oracleAssertion}
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-400">Tasks:</span>
                          {cat.tasks.map((taskId) => (
                            <code
                              key={taskId}
                              className="rounded border border-slate-800 bg-[#05070B] px-1.5 py-0.5 font-mono text-[11px] text-cyan-200"
                            >
                              {taskId}
                            </code>
                          ))}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/60 pt-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] text-slate-400">Sample mutants:</span>
                            {cat.sampleMutants.map((mutantId) => (
                              <code
                                key={mutantId}
                                className="rounded border border-rose-500/25 bg-rose-950/20 px-1.5 py-0.5 font-mono text-[11px] text-rose-200"
                              >
                                {mutantId}
                              </code>
                            ))}
                          </div>
                          <span className="font-mono text-[11px] text-slate-400">
                            Repro: <code className="text-cyan-300">node benchmarks/run.ts</code>
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Right: Warm-Cache Speedup Card */}
          <div className="glass-panel flex flex-col justify-between rounded-2xl p-5 sm:p-7 lg:col-span-4">
            <div>
              <div className="flex items-center gap-2 text-cyan-400">
                <Zap className="h-4 w-4" aria-hidden="true" />
                <span className="font-mono text-xs font-semibold">SHA-256 Replay Cache</span>
              </div>
              <div className="mt-3 font-mono text-4xl font-bold tracking-tight text-cyan-300 tabular-nums sm:text-5xl">
                {CACHE_BENCHMARK.speedup.toFixed(2)}x
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">
                Warm <code className="font-mono text-cyan-300">--cache</code> replay on{" "}
                <code className="font-mono text-slate-200">{CACHE_BENCHMARK.task}</code> saves{" "}
                <span className="font-mono text-emerald-400">
                  {CACHE_BENCHMARK.savedMs.toLocaleString()} ms (-{CACHE_BENCHMARK.savedPct}%)
                </span>{" "}
                while keeping hidden vault holdouts 100% live on every run.
              </p>

              {/* Speedup Comparison Bars */}
              <div className="mt-6 space-y-4 font-mono text-xs">
                <div>
                  <div className="flex justify-between text-slate-300">
                    <span>Cold verification</span>
                    <span className="tabular-nums text-slate-200">
                      {CACHE_BENCHMARK.coldMs.toLocaleString()} ms
                    </span>
                  </div>
                  <div className="mt-1.5 h-3 w-full overflow-hidden rounded-lg bg-slate-900">
                    <div className="h-full w-full rounded-lg bg-slate-600" />
                  </div>
                </div>

                <div>
                  <div className="flex justify-between text-slate-300">
                    <span>Warm --cache replay</span>
                    <span className="tabular-nums text-emerald-400">
                      {CACHE_BENCHMARK.warmMs.toLocaleString()} ms
                    </span>
                  </div>
                  <div className="mt-1.5 h-3 w-full overflow-hidden rounded-lg bg-slate-900">
                    <div
                      className="h-full rounded-lg bg-gradient-to-r from-emerald-400 to-cyan-400"
                      style={{
                        width: `${Math.round((CACHE_BENCHMARK.warmMs / CACHE_BENCHMARK.coldMs) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-6 rounded-xl border border-slate-800 bg-[#05070B] p-4 font-mono text-xs">
              <div className="flex justify-between text-slate-300">
                <span>Visible probes cached</span>
                <span className="text-cyan-300 tabular-nums">
                  {CACHE_BENCHMARK.cachedInvariants} / {CACHE_BENCHMARK.totalInvariants}
                </span>
              </div>
              <div className="mt-2 flex justify-between text-slate-300">
                <span>Vault holdouts re-run live</span>
                <span className="text-emerald-400 tabular-nums">
                  {CACHE_BENCHMARK.liveHoldouts} / {CACHE_BENCHMARK.liveHoldouts} (never cached)
                </span>
              </div>
              <div className="mt-2 border-t border-slate-800/80 pt-2 text-[11px] text-slate-400">
                Auto-invalidates on target file edit, --strict change, or env diff.
              </div>
            </div>
          </div>
        </div>

        {/* Clickable Bug-Class Inspector Cards */}
        <div className="mt-12">
          <h3 className="text-2xl font-bold tracking-tight text-slate-50">
            Subtle bug classes caught by the oracle
          </h3>
          <p className="mt-2 text-sm text-slate-400">
            Click any failure class to inspect the exact anti-cheat or differential trace.
          </p>

          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {visibleBugCards.map((card) => {
              const expanded = expandedBugId === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => setExpandedBugId(expanded ? "" : card.id)}
                  data-testid={`bug-class-${card.id}`}
                  aria-expanded={expanded}
                  className={`flex flex-col rounded-2xl border p-5 text-left transition-[border-color,background-color] duration-200 ${
                    expanded
                      ? "border-rose-500/50 bg-[#0D111B]"
                      : "border-slate-800/90 bg-[#080C14] hover:border-slate-600"
                  }`}
                >
                  <div className="flex w-full items-start justify-between gap-3">
                    <div className="flex items-center gap-2 font-mono text-xs font-semibold text-rose-400">
                      <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{card.code}</span>
                    </div>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                        expanded ? "rotate-180 text-rose-300" : ""
                      }`}
                      aria-hidden="true"
                    />
                  </div>
                  <div className="mt-2 text-base font-bold text-slate-100">{card.title}</div>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-400">{card.summary}</p>

                  {expanded && (
                    <div className="mt-4 w-full space-y-2.5 border-t border-slate-800/80 pt-3.5 text-xs">
                      <div>
                        <span className="font-mono text-rose-300">Naive outcome: </span>
                        <span className="text-slate-300">{card.naiveOutcome}</span>
                      </div>
                      <div>
                        <span className="font-mono text-emerald-400">Oracle defense: </span>
                        <span className="text-slate-300">{card.oracleMechanism}</span>
                      </div>
                      <pre className="precision-scroll overflow-x-auto rounded-lg border border-rose-500/25 bg-[#05070B] p-2.5 font-mono text-[11px] leading-5 text-rose-200">
                        <code>{card.sampleTrace}</code>
                      </pre>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
        <span className="sr-only" role="status" aria-live="polite">
          {copiedCmd ? "Copied to clipboard" : ""}
        </span>
      </div>
    </section>
  );
}
