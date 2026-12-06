import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { ArrowDownRight, Bug, Check, Copy, ShieldCheck, Terminal } from "lucide-react";
import { OracleFallbackSvg, WebGLErrorBoundary } from "./WebGLErrorBoundary";

const LazyOracleWebGLCanvas = lazy(() => import("./OracleWebGLCanvas"));

interface ThreeOracleHeroProps {
  bugInjected: boolean;
  onToggleBug: () => void;
  reducedMotion: boolean;
  forceSvgFallback: boolean;
  onJumpToPlayground: () => void;
}

function detectWebGLSupport(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext("webgl", { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    const ext = gl.getExtension("WEBGL_lose_context");
    ext?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export function ThreeOracleHero({
  bugInjected,
  onToggleBug,
  reducedMotion,
  forceSvgFallback,
  onJumpToPlayground,
}: ThreeOracleHeroProps) {
  const [webglReady, setWebglReady] = useState<boolean>(() => detectWebGLSupport());
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const showWebGL = webglReady && !reducedMotion && !forceSvgFallback;

  const handleCopyInstall = () => {
    const cmd = "npx vibecode-anything setup";
    setCopied(true);
    try {
      void navigator.clipboard?.writeText(cmd)?.catch(() => {});
    } catch {
      // Clipboard API may be blocked in headless contexts; still provide visual feedback
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1800);
  };

  return (
    <section
      id="hero"
      data-testid="hero-section"
      className="relative flex min-h-[100dvh] w-full flex-col justify-between overflow-hidden bg-[#05070B] pt-24 pb-12"
    >
      {/* Full-bleed lazy-loaded 3D WebGL Shader or immediate 2D SVG Fallback */}
      <div className="pointer-events-none absolute inset-0 z-0">
        <WebGLErrorBoundary bugInjected={bugInjected}>
          {showWebGL ? (
            <Suspense
              fallback={
                <OracleFallbackSvg bugInjected={bugInjected} reason="loading 3D oracle" />
              }
            >
              <LazyOracleWebGLCanvas
                bugInjected={bugInjected}
                onWebGLFailed={() => setWebglReady(false)}
              />
            </Suspense>
          ) : (
            <OracleFallbackSvg
              bugInjected={bugInjected}
              reason={reducedMotion ? "reduced motion" : "2D fallback"}
            />
          )}
        </WebGLErrorBoundary>
      </div>

      {/* Directional vignette for WCAG AA text legibility over canvas */}
      <div
        className="pointer-events-none absolute inset-0 z-[1]"
        style={{
          background:
            "radial-gradient(ellipse 76% 62% at 50% 48%, rgba(5, 7, 11, 0.34) 0%, rgba(5, 7, 11, 0.78) 68%, rgba(5, 7, 11, 0.96) 100%)",
        }}
      />

      {/* Centered Stage */}
      <div className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col items-center justify-center px-4 text-center sm:px-6 lg:px-8">
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.23, 1, 0.32, 1] }}
          className="mb-5 inline-flex flex-wrap items-center justify-center gap-2 rounded-full border border-emerald-500/35 bg-[#08131E]/85 px-3.5 py-1.5 font-mono text-xs text-emerald-300 backdrop-blur-md"
        >
          <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
          <span>v0.5.0 · Local CLI &amp; stdio MCP differential oracle · 0 runtime deps</span>
        </motion.div>

        <motion.h1
          initial={reducedMotion ? false : { opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, ease: [0.23, 1, 0.32, 1] }}
          className="max-w-5xl text-4xl font-bold leading-[0.98] tracking-[-0.04em] text-slate-50 sm:text-6xl md:text-7xl lg:text-[4.85rem]"
        >
          Stop letting AI agents{" "}
          <span
            className={`transition-colors duration-300 ${
              bugInjected ? "text-rose-400" : "text-emerald-400"
            }`}
          >
            grade their own homework.
          </span>
        </motion.h1>

        <motion.p
          initial={reducedMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.08, ease: [0.23, 1, 0.32, 1] }}
          className="mt-6 max-w-2xl text-base leading-relaxed text-slate-300 sm:text-lg"
        >
          Turn any live CLI, Test Runner, Android ADB app, OpenAPI, GraphQL, Bruno/Insomnia
          collection, Web UI, media flow, or Git repo into a differential oracle with isolated{" "}
          <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts and zero
          runtime dependencies.
        </motion.p>

        {/* Primary Action Cluster + Live Shader Morph Toggle */}
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.14, ease: [0.23, 1, 0.32, 1] }}
          className="mt-9 flex flex-wrap items-center justify-center gap-3"
        >
          <button
            type="button"
            onClick={onToggleBug}
            data-testid="hero-bug-toggle"
            aria-pressed={bugInjected}
            className={`inline-flex items-center gap-2.5 rounded-xl px-5 py-3 text-sm font-semibold transition-[background-color,border-color,color,transform] duration-200 active:scale-[0.97] ${
              bugInjected
                ? "border border-emerald-400/60 bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                : "border border-rose-500/50 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25"
            }`}
          >
            {bugInjected ? (
              <>
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>Verify Parity</span>
              </>
            ) : (
              <>
                <Bug className="h-4 w-4" aria-hidden="true" />
                <span>Inject Subtle Bug</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onJumpToPlayground}
            className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/40 bg-cyan-400/12 px-5 py-3 text-sm font-semibold text-cyan-100 transition-[background-color,border-color,transform] duration-200 hover:border-cyan-300/70 hover:bg-cyan-400/20 active:scale-[0.97]"
          >
            <span>Open Live Playground</span>
            <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
          </button>

          <a
            href={`${import.meta.env.BASE_URL}demo/`}
            className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/45 bg-emerald-500/14 px-5 py-3 text-sm font-semibold text-emerald-100 transition-[background-color,border-color,transform] duration-200 hover:border-emerald-300/75 hover:bg-emerald-500/25 active:scale-[0.97]"
          >
            <span>Live Proof Report (/demo/)</span>
          </a>

          <button
            type="button"
            onClick={handleCopyInstall}
            className="inline-flex items-center gap-2.5 rounded-xl border border-slate-700/90 bg-[#0A0F18]/90 px-4 py-3 font-mono text-xs text-slate-200 transition-[border-color,background-color,transform] duration-150 hover:border-slate-500 hover:bg-slate-900 active:scale-[0.97]"
            aria-label="Copy install command npx vibecode-anything setup"
          >
            <Terminal className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>npx vibecode-anything setup</span>
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            )}
          </button>
          <span className="sr-only" role="status" aria-live="polite">{copied ? "Copied" : ""}</span>
        </motion.div>

        {/* Live Compact Oracle Status Readout reflecting real-time shader telemetry */}
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.2, ease: [0.23, 1, 0.32, 1] }}
          data-testid="hero-oracle-telemetry"
          className={`mt-10 flex w-full max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border px-4 py-3 font-mono text-xs backdrop-blur-md transition-colors duration-300 ${
            bugInjected
              ? "border-rose-500/45 bg-rose-950/35 text-rose-200"
              : "border-emerald-500/35 bg-[#0A0F18]/85 text-emerald-200"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                bugInjected ? "bg-rose-500" : "bg-emerald-400"
              }`}
              aria-hidden="true"
            />
            <span className="font-semibold">
              {bugInjected ? "GATE: FAIL (exit 1)" : "GATE: PASS (exit 0)"}
            </span>
          </div>

          <div className="tabular-nums text-slate-300">
            {bugInjected
              ? "DRIFT: qty_multiplier_dropped · Hard 15/17 · SSIM 0.812"
              : "HARMONIC LOCK: Hard 17/17 (100%) · Vault 4/4 · SSIM 0.996"}
          </div>

          <span className="text-[11px] text-slate-400">
            {showWebGL ? "GLSL Shader" : "2D SVG Mode"}
          </span>
        </motion.div>
      </div>
    </section>
  );
}
