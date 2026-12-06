import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, CheckCircle2, Cpu, Shield } from "lucide-react";
import {
  ARCHITECTURE_NODES,
  KPI_METRICS,
  PIPELINE_STAGES,
  type ArchNode,
  type KpiMetric,
} from "../data/pipelineData";

interface PipelineShowcaseProps {
  reducedMotion: boolean;
}

function AnimatedCounter({ metric, reducedMotion }: { metric: KpiMetric; reducedMotion: boolean }) {
  const [display, setDisplay] = useState<string>(() =>
    metric.decimals ? metric.target.toFixed(metric.decimals) : String(metric.target)
  );
  const elRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (reducedMotion || !elRef.current) {
      setDisplay(metric.decimals ? metric.target.toFixed(metric.decimals) : String(metric.target));
      return;
    }

    let cancelled = false;
    let ctx: { revert: () => void } | undefined;

    void (async () => {
      const [{ default: gsap }, { ScrollTrigger }] = await Promise.all([
        import("gsap"),
        import("gsap/ScrollTrigger"),
      ]);
      if (cancelled || !elRef.current) return;

      gsap.registerPlugin(ScrollTrigger);
      const obj = { val: 0 };
      ctx = gsap.context(() => {
        gsap.to(obj, {
          val: metric.target,
          duration: 1.15,
          ease: "power3.out",
          scrollTrigger: {
            trigger: elRef.current,
            start: "top 88%",
            once: true,
          },
          onUpdate: () => {
            setDisplay(metric.decimals ? obj.val.toFixed(metric.decimals) : Math.round(obj.val).toString());
          },
        });
      }, elRef);
    })();

    return () => {
      cancelled = true;
      ctx?.revert();
    };
  }, [metric, reducedMotion]);

  const accentClass =
    metric.accent === "emerald"
      ? "text-emerald-400"
      : metric.accent === "cyan"
        ? "text-cyan-400"
        : "text-slate-100";

  return (
    <div
      ref={elRef}
      className="glass-panel glass-panel-hover rounded-2xl p-5 sm:p-6"
    >
      <div className={`font-mono text-3xl font-bold tracking-tight tabular-nums sm:text-4xl ${accentClass}`}>
        {metric.prefix ?? ""}
        {display}
        {metric.suffix}
      </div>
      <div className="mt-2 text-base font-semibold text-slate-100">{metric.label}</div>
      {metric.comparison && (
        <div className="mt-1 font-mono text-xs text-cyan-300/90">{metric.comparison}</div>
      )}
      <p className="mt-2 text-sm leading-relaxed text-slate-400">{metric.sublabel}</p>
    </div>
  );
}

export function PipelineShowcase({ reducedMotion }: PipelineShowcaseProps) {
  const [activeStageIdx, setActiveStageIdx] = useState(0);
  const [selectedNode, setSelectedNode] = useState<ArchNode>(ARCHITECTURE_NODES[0]);
  const sectionRef = useRef<HTMLElement | null>(null);
  const stageCardsRef = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (reducedMotion || !sectionRef.current) return;

    let cancelled = false;
    let ctx: { revert: () => void } | undefined;

    void (async () => {
      const [{ default: gsap }, { ScrollTrigger }] = await Promise.all([
        import("gsap"),
        import("gsap/ScrollTrigger"),
      ]);
      if (cancelled || !sectionRef.current) return;

      gsap.registerPlugin(ScrollTrigger);
      ctx = gsap.context(() => {
        stageCardsRef.current.forEach((card, idx) => {
          if (!card) return;
          ScrollTrigger.create({
            trigger: card,
            start: "top 64%",
            end: "bottom 42%",
            onEnter: () => setActiveStageIdx(idx),
            onEnterBack: () => setActiveStageIdx(idx),
          });
        });
      }, sectionRef);
    })();

    return () => {
      cancelled = true;
      ctx?.revert();
    };
  }, [reducedMotion]);

  const activeStage = PIPELINE_STAGES[activeStageIdx];
  const ingestors = ARCHITECTURE_NODES.filter((n) => n.group === "ingestor");
  const reporters = ARCHITECTURE_NODES.filter((n) => n.group === "reporter");

  return (
    <section
      id="pipeline"
      data-testid="pipeline-section"
      ref={sectionRef}
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] bg-precision-grid py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* Animated KPI Telemetry Band */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {KPI_METRICS.map((metric) => (
            <AnimatedCounter key={metric.id} metric={metric} reducedMotion={reducedMotion} />
          ))}
        </div>

        {/* Section Heading */}
        <div className="mt-20 max-w-3xl">
          <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
            Five-stage closed-loop parity architecture
          </h2>
          <p className="mt-4 text-base leading-relaxed text-slate-300">
            Scroll or click any stage to trace how a live reference becomes an ungameable
            differential gate—without letting your coding agent grade its own homework.
          </p>
        </div>

        {/* Scroll-linked 5-Stage Walkthrough */}
        <div className="mt-12 grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-5">
            {PIPELINE_STAGES.map((stage, idx) => {
              const isActive = idx === activeStageIdx;
              return (
                <button
                  key={stage.id}
                  ref={(el) => {
                    stageCardsRef.current[idx] = el;
                  }}
                  type="button"
                  onClick={() => setActiveStageIdx(idx)}
                  aria-pressed={isActive}
                  className={`relative block w-full rounded-2xl border p-5 text-left transition-[border-color,background-color,transform] duration-200 active:scale-[0.99] ${
                    isActive
                      ? "border-cyan-400/55 bg-[#0C1422]"
                      : "border-slate-800/80 bg-[#080D15]/80 hover:border-slate-700"
                  }`}
                >
                  {isActive && (
                    <motion.span
                      layoutId="pipeline-active-rail"
                      transition={{ type: "spring", stiffness: 360, damping: 32 }}
                      className="absolute inset-y-3 left-0 w-1 rounded-r-full bg-emerald-400"
                    />
                  )}
                  <div className="flex items-baseline justify-between gap-4">
                    <div className="flex items-baseline gap-3">
                      <span className="font-mono text-sm font-semibold text-cyan-400 tabular-nums">
                        {stage.number}
                      </span>
                      <span className="text-lg font-semibold text-slate-100">{stage.title}</span>
                    </div>
                    <ArrowRight
                      className={`h-4 w-4 transition-transform duration-200 ${
                        isActive ? "translate-x-0.5 text-emerald-400" : "text-slate-400"
                      }`}
                      aria-hidden="true"
                    />
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">{stage.headline}</p>
                </button>
              );
            })}
          </div>

          {/* Sticky Stage Telemetry Inspector */}
          <div className="lg:col-span-7">
            <div className="glass-panel sticky top-24 rounded-2xl p-6 sm:p-8">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 pb-5">
                <div>
                  <div className="font-mono text-sm font-semibold text-cyan-400">
                    Stage {activeStage.number} / 05 — {activeStage.title}
                  </div>
                  <h3 className="mt-1 text-xl font-bold text-slate-50 sm:text-2xl">
                    {activeStage.headline}
                  </h3>
                </div>
                <span className="font-mono text-xs text-emerald-400">Closed-loop verified</span>
              </div>

              <p className="mt-5 text-base leading-relaxed text-slate-300">
                {activeStage.description}
              </p>

              <div className="mt-5 rounded-xl border border-slate-800 bg-[#05070B] p-4">
                <div className="font-mono text-xs text-slate-400">Canonical command</div>
                <pre className="precision-scroll mt-1.5 overflow-x-auto font-mono text-xs text-cyan-300 sm:text-sm">
                  <code>$ {activeStage.command}</code>
                </pre>
              </div>

              <div className="mt-5 rounded-xl border border-slate-800/90 bg-[#060910] p-4">
                <div className="flex items-center justify-between font-mono text-xs text-slate-400">
                  <span>Live stage artifact output</span>
                  <span className="text-emerald-400">deterministic</span>
                </div>
                <pre className="precision-scroll mt-3 overflow-x-auto font-mono text-xs leading-6 text-slate-200">
                  <code>{activeStage.detailCode}</code>
                </pre>
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-slate-800/80 pt-4 text-sm text-slate-300">
                <div className="flex flex-wrap gap-4">
                  {activeStage.artifacts.map((art) => (
                    <span key={art} className="inline-flex items-center gap-1.5 font-mono text-xs">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      {art}
                    </span>
                  ))}
                </div>
                {activeStage.id === "proof" && (
                  <a
                    href={`${import.meta.env.BASE_URL}demo/`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/45 bg-emerald-500/12 px-3 py-1.5 font-mono text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-300 hover:bg-emerald-500/20"
                  >
                    <span>Open Live /demo/ Report</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Interactive Clickable Architecture Node Graph */}
        <div className="mt-20">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h3 className="text-2xl font-bold tracking-tight text-slate-50 sm:text-3xl">
                Interactive ingestor &amp; reporter graph
              </h3>
              <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400 sm:text-base">
                Click any of the {ingestors.length} ingestors or {reporters.length} output reporters
                &amp; exporters to trace how data flows through the isolated differential oracle core.
              </p>
            </div>
            <div className="font-mono text-xs text-slate-400">
              Selected: <span className="text-cyan-300">{selectedNode.label}</span> (
              {selectedNode.group})
            </div>
          </div>

          <div className="glass-panel mt-6 rounded-2xl p-5 sm:p-7">
            <div className="grid grid-cols-1 items-center gap-6 lg:grid-cols-12">
              {/* Left: Dynamic Ingestors */}
              <div className="lg:col-span-4">
                <div className="mb-3 font-mono text-xs font-semibold text-cyan-400">
                  {ingestors.length} Reference Ingestors
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {ingestors.map((node) => {
                    const active = selectedNode.id === node.id;
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => setSelectedNode(node)}
                        data-testid={`arch-node-${node.id}`}
                        aria-pressed={active}
                        className={`rounded-xl border px-2.5 py-2.5 text-left font-mono text-xs font-medium transition-[border-color,background-color,color,transform] duration-150 active:scale-[0.97] ${
                          active
                            ? "border-cyan-400 bg-cyan-400/15 text-cyan-100"
                            : "border-slate-800 bg-[#070B12] text-slate-300 hover:border-slate-600 hover:text-white"
                        }`}
                      >
                        {node.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Center: Differential Oracle Core + Animated Signal Flow */}
              <div className="flex flex-col items-center justify-center lg:col-span-4">
                <div className="relative flex w-full flex-col items-center rounded-2xl border border-emerald-500/40 bg-[#07111A] p-5 text-center">
                  <div className="flex items-center gap-2 text-emerald-400">
                    <Cpu className="h-5 w-5" aria-hidden="true" />
                    <span className="font-mono text-sm font-bold">Differential Oracle Core</span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-slate-300">
                    Hard 100% gate · Soft perceptual engine · SHA-256 replay cache · Anti-cheat
                  </p>
                  <div className="mt-3 flex items-center gap-2 font-mono text-[11px] text-cyan-300">
                    <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Isolated ~/.vibecode-vault/ holdouts</span>
                  </div>
                </div>

                {/* Flow indicator bar */}
                <div className="mt-3 flex w-full items-center justify-between px-2 font-mono text-[11px] text-slate-400">
                  <span className={selectedNode.group === "ingestor" ? "text-cyan-400 font-semibold" : ""}>
                    Ingest -&gt; Contract
                  </span>
                  <span className="h-px flex-1 mx-3 bg-gradient-to-r from-cyan-500/60 via-emerald-400/70 to-emerald-500/60" />
                  <span className={selectedNode.group === "reporter" ? "text-emerald-400 font-semibold" : ""}>
                    Oracle -&gt; Proof
                  </span>
                </div>
              </div>

              {/* Right: Dynamic Reporters & Exporters */}
              <div className="lg:col-span-4">
                <div className="mb-3 font-mono text-xs font-semibold text-emerald-400">
                  {reporters.length} Reporters, Bridges &amp; Exporters
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
                  {reporters.map((node) => {
                    const active = selectedNode.id === node.id;
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => setSelectedNode(node)}
                        data-testid={`arch-node-${node.id}`}
                        aria-pressed={active}
                        className={`rounded-xl border px-3 py-2.5 text-left font-mono text-xs font-medium transition-[border-color,background-color,color,transform] duration-150 active:scale-[0.97] ${
                          active
                            ? "border-emerald-400 bg-emerald-400/15 text-emerald-100"
                            : "border-slate-800 bg-[#070B12] text-slate-300 hover:border-slate-600 hover:text-white"
                        }`}
                      >
                        {node.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Selected Node Live Inspector */}
            <div className="mt-6 grid grid-cols-1 gap-4 rounded-xl border border-slate-800/90 bg-[#05070B] p-4 sm:p-5 lg:grid-cols-12">
              <div className="lg:col-span-5">
                <div className="flex items-center gap-2">
                  <span className="text-base font-bold text-slate-100">{selectedNode.label}</span>
                  <span className="font-mono text-xs text-slate-400">— {selectedNode.subtitle}</span>
                </div>
                <p className="mt-2 text-sm leading-relaxed text-slate-300">{selectedNode.detail}</p>
              </div>
              <div className="flex flex-col justify-between gap-2 lg:col-span-7">
                <pre className="precision-scroll overflow-x-auto rounded-lg border border-slate-800 bg-[#0A0F18] px-3.5 py-2.5 font-mono text-xs text-cyan-300">
                  <code>$ {selectedNode.command}</code>
                </pre>
                <div className="font-mono text-xs text-emerald-400/90">
                  Zero-dep note: {selectedNode.fallbackNote}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
