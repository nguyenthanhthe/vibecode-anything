import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Eye,
  FileJson,
  Link2,
  Play,
  SlidersHorizontal,
  XCircle,
} from "lucide-react";
import { DOMAIN_SCENARIOS, type DomainKey, type DomainScenario } from "../data/playgroundData";

interface OraclePlaygroundProps {
  activeDomain: DomainKey;
  onSelectDomain: (domain: DomainKey) => void;
  bugByDomain: Record<DomainKey, boolean>;
  onToggleDomainBug: (domain: DomainKey) => void;
  runSignal: number;
  reducedMotion: boolean;
}

type SpatialQuadrantId =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "middle-center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

interface SpatialQuadrantCell {
  id: SpatialQuadrantId;
  shortLabel: string;
  diffPct: number;
  note: string;
}

function getSpatialQuadrants(
  visualType: "web" | "media" | "android",
  bugActive: boolean
): SpatialQuadrantCell[] {
  if (!bugActive) {
    return [
      { id: "top-left", shortLabel: "TL", diffPct: 0.0, note: "Brand header aligned" },
      { id: "top-center", shortLabel: "TC", diffPct: 0.0, note: "Primary nav & header clean" },
      { id: "top-right", shortLabel: "TR", diffPct: 0.0, note: "Top-right action region clean" },
      { id: "middle-left", shortLabel: "ML", diffPct: 0.0, note: "Left card column aligned" },
      { id: "middle-center", shortLabel: "MC", diffPct: 0.0, note: "Core viewport regionIoU 1.00" },
      { id: "middle-right", shortLabel: "MR", diffPct: 0.0, note: "Right card column aligned" },
      { id: "bottom-left", shortLabel: "BL", diffPct: 0.0, note: "Lower left margin clean" },
      { id: "bottom-center", shortLabel: "BC", diffPct: 0.0, note: "CTA / matrix footer aligned" },
      { id: "bottom-right", shortLabel: "BR", diffPct: 0.0, note: "Lower right margin clean" },
    ];
  }
  if (visualType === "media") {
    return [
      { id: "top-left", shortLabel: "TL", diffPct: 1.2, note: "Cart/Ship timeline intact" },
      { id: "top-center", shortLabel: "TC", diffPct: 4.8, note: "Timeline segment offset" },
      { id: "top-right", shortLabel: "TR", diffPct: 29.6, note: "Timeline 03:SKIP! badge drift" },
      { id: "middle-left", shortLabel: "ML", diffPct: 8.4, note: "Left modal border clipped" },
      { id: "middle-center", shortLabel: "MC", diffPct: 46.5, note: "Dropped Confirm Order #8841 modal" },
      { id: "middle-right", shortLabel: "MR", diffPct: 9.1, note: "Right modal border clipped" },
      { id: "bottom-left", shortLabel: "BL", diffPct: 1.8, note: "Stage footer baseline" },
      { id: "bottom-center", shortLabel: "BC", diffPct: 18.4, note: "Missing Place Order CTA button" },
      { id: "bottom-right", shortLabel: "BR", diffPct: 1.5, note: "Stage footer baseline" },
    ];
  }
  if (visualType === "android") {
    return [
      { id: "top-left", shortLabel: "TL", diffPct: 0.4, note: "Device bezel clean" },
      { id: "top-center", shortLabel: "TC", diffPct: 6.2, note: "Activity header border rose" },
      { id: "top-right", shortLabel: "TR", diffPct: 0.4, note: "Device bezel clean" },
      { id: "middle-left", shortLabel: "ML", diffPct: 2.1, note: "Left screen margin" },
      { id: "middle-center", shortLabel: "MC", diffPct: 52.8, note: "App keeps stopping NPE dialog" },
      { id: "middle-right", shortLabel: "MR", diffPct: 2.3, note: "Right screen margin" },
      { id: "bottom-left", shortLabel: "BL", diffPct: 0.8, note: "Lower bezel clean" },
      { id: "bottom-center", shortLabel: "BC", diffPct: 34.7, note: "Missing confirm_pay_btn node" },
      { id: "bottom-right", shortLabel: "BR", diffPct: 0.8, note: "Lower bezel clean" },
    ];
  }
  return [
    { id: "top-left", shortLabel: "TL", diffPct: 4.2, note: "Status dot shifted to rose" },
    { id: "top-center", shortLabel: "TC", diffPct: 38.4, note: "Missing <nav> landmark box" },
    { id: "top-right", shortLabel: "TR", diffPct: 1.9, note: "Header trailing whitespace" },
    { id: "middle-left", shortLabel: "ML", diffPct: 14.6, note: "API UPTIME card shifted +18px" },
    { id: "middle-center", shortLabel: "MC", diffPct: 31.5, note: "KPI row shifted +18px downward" },
    { id: "middle-right", shortLabel: "MR", diffPct: 13.8, note: "OPEN INCIDENTS card shifted +18px" },
    { id: "bottom-left", shortLabel: "BL", diffPct: 11.2, note: "Uptime matrix header clipped" },
    { id: "bottom-center", shortLabel: "BC", diffPct: 27.9, note: "Matrix bar truncated & shifted" },
    { id: "bottom-right", shortLabel: "BR", diffPct: 16.4, note: "Lower right bar missing segment" },
  ];
}

function VisualComparisonStage({
  visualType,
  bugActive,
}: {
  visualType: "web" | "media" | "android";
  bugActive: boolean;
}) {
  const [splitPct, setSplitPct] = useState(52);
  const [showHeatmap, setShowHeatmap] = useState(false);
  const [selectedQuadrant, setSelectedQuadrant] = useState<SpatialQuadrantId | null>("middle-center");

  const isWeb = visualType === "web";
  const isAndroid = visualType === "android";
  const quadrants = useMemo(() => getSpatialQuadrants(visualType, bugActive), [visualType, bugActive]);
  const activeQuadrant =
    quadrants.find((q) => q.id === selectedQuadrant) ?? quadrants[4];

  return (
    <div className="rounded-2xl border border-slate-800/90 bg-[#060910] p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="h-4 w-4 text-cyan-400" aria-hidden="true" />
          <span className="font-mono text-xs font-semibold text-slate-200">
            Before / After Visual Parity Slider (
            {isWeb ? "StatusPulse DOM Render" : isAndroid ? "Android ADB Screencap" : "Checkout Keyframe #03"})
          </span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowHeatmap((prev) => !prev)}
            data-testid="visual-heatmap-toggle"
            aria-pressed={showHeatmap}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors ${
              showHeatmap
                ? "border-rose-400/60 bg-rose-500/20 text-rose-200"
                : "border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500"
            }`}
          >
            <Eye className="h-3 w-3" aria-hidden="true" />
            <span>{showHeatmap ? "Pixel-Diff Heatmap ON" : "Pixel-Diff Heatmap"}</span>
          </button>
          <span className="font-mono text-xs tabular-nums text-cyan-300">{splitPct}%</span>
        </div>
      </div>

      {/* Interactive Split Comparison Viewport */}
      <div className="relative mt-4 h-56 w-full overflow-hidden rounded-xl border border-slate-800 bg-[#05070B] select-none sm:h-64">
        {/* BASE LAYER: Candidate (Right Side) */}
        <div className="absolute inset-0">
          {isWeb ? (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#080D16" />
              {/* Candidate Header: drops <nav> when buggy */}
              <rect x="0" y="0" width="640" height="44" fill="#0D1524" />
              <circle cx="24" cy="22" r="7" fill={bugActive ? "#F43F5E" : "#10B981"} />
              <text x="42" y="26" fill="#E2E8F0" fontFamily="monospace" fontSize="13" fontWeight="700">
                StatusPulse
              </text>
              {!bugActive ? (
                <g fill="#94A3B8" fontFamily="monospace" fontSize="11">
                  <text x="170" y="26">Overview</text>
                  <text x="245" y="26">Incidents</text>
                  <text x="325" y="26">SLA</text>
                </g>
              ) : (
                <g>
                  <rect x="166" y="12" width="210" height="20" rx="4" fill="#F43F5E" fillOpacity="0.16" stroke="#F43F5E" strokeDasharray="4 3" />
                  <text x="176" y="25" fill="#FDA4AF" fontFamily="monospace" fontSize="10">
                    MISSING &lt;nav&gt; LANDMARK
                  </text>
                </g>
              )}

              {/* Candidate Cards — shifted +18px downward when buggy */}
              <g transform={bugActive ? "translate(0 18)" : "translate(0 0)"}>
                <rect x="20" y="60" width="186" height="62" rx="8" fill="#0F1828" stroke={bugActive ? "#F43F5E" : "#1E293B"} />
                <text x="34" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">API UPTIME</text>
                <text x="34" y="108" fill="#10B981" fontFamily="monospace" fontSize="20" fontWeight="700">99.98%</text>

                <rect x="226" y="60" width="186" height="62" rx="8" fill="#0F1828" stroke="#1E293B" />
                <text x="240" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">P95 LATENCY</text>
                <text x="240" y="108" fill="#22D3EE" fontFamily="monospace" fontSize="20" fontWeight="700">42 ms</text>

                <rect x="432" y="60" width="188" height="62" rx="8" fill="#0F1828" stroke="#1E293B" />
                <text x="446" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">OPEN INCIDENTS</text>
                <text x="446" y="108" fill="#F8FAFC" fontFamily="monospace" fontSize="20" fontWeight="700">0</text>

                <rect x="20" y="138" width="600" height="96" rx="8" fill="#0B1220" stroke={bugActive ? "#F43F5E" : "#1E293B"} />
                <text x="34" y="162" fill={bugActive ? "#FDA4AF" : "#CBD5E1"} fontFamily="monospace" fontSize="11">
                  {bugActive ? "Layout shifted +18px · table header clipped" : "Regional Uptime Matrix — US-EAST / EU-WEST / AP-SE"}
                </text>
                <rect x="34" y="176" width="572" height="14" rx="3" fill="#10B981" fillOpacity="0.28" />
                <rect x="34" y="198" width={bugActive ? "340" : "572"} height="14" rx="3" fill={bugActive ? "#F43F5E" : "#22D3EE"} fillOpacity="0.32" />
              </g>
            </svg>
          ) : isAndroid ? (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#070B14" />
              <rect x="205" y="14" width="230" height="232" rx="22" fill="#0D1524" stroke={bugActive ? "#F43F5E" : "#1E293B"} strokeWidth="2" />
              <rect x="288" y="24" width="64" height="6" rx="3" fill="#1E293B" />
              <text x="225" y="54" fill="#94A3B8" fontFamily="monospace" fontSize="10">emulator-5554 · com.acme.wallet</text>
              {!bugActive ? (
                <g>
                  <rect x="223" y="68" width="194" height="58" rx="8" fill="#101B2E" stroke="#1E293B" />
                  <text x="235" y="90" fill="#94A3B8" fontFamily="monospace" fontSize="10">AVAILABLE BALANCE</text>
                  <text x="235" y="114" fill="#10B981" fontFamily="monospace" fontSize="18" fontWeight="700">$2,480.00</text>
                  <rect x="223" y="140" width="194" height="36" rx="8" fill="#10B981" />
                  <text x="320" y="162" textAnchor="middle" fill="#05070B" fontFamily="monospace" fontSize="11" fontWeight="700">
                    Send Transfer
                  </text>
                  <text x="223" y="198" fill="#22D3EE" fontFamily="monospace" fontSize="9.5">
                    uiautomator: confirm_pay_btn OK
                  </text>
                </g>
              ) : (
                <g>
                  <rect x="223" y="80" width="194" height="106" rx="10" fill="#1A0B12" stroke="#F43F5E" strokeWidth="1.5" />
                  <text x="320" y="112" textAnchor="middle" fill="#FDA4AF" fontFamily="monospace" fontSize="11" fontWeight="700">
                    App keeps stopping
                  </text>
                  <text x="320" y="132" textAnchor="middle" fill="#FB7185" fontFamily="monospace" fontSize="9.5">
                    AndroidRuntime:E NPE
                  </text>
                  <text x="320" y="152" textAnchor="middle" fill="#94A3B8" fontFamily="monospace" fontSize="9">
                    confirm_pay_btn missing
                  </text>
                  <rect x="260" y="162" width="120" height="16" rx="4" fill="#F43F5E" fillOpacity="0.25" />
                </g>
              )}
            </svg>
          ) : (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#070B14" />
              {/* Video Timeline Bar */}
              <rect x="20" y="18" width="600" height="28" rx="6" fill="#0E1726" stroke="#1E293B" />
              {["00:Cart", "01:Ship", "02:Pay", bugActive ? "03:SKIP!" : "03:Confirm", "04:Done"].map((label, i) => (
                <g key={label} transform={`translate(${32 + i * 118} 24)`}>
                  <rect
                    width="104"
                    height="16"
                    rx="4"
                    fill={i === 3 && bugActive ? "#F43F5E" : i === 3 ? "#10B981" : "#1E293B"}
                    fillOpacity={i === 3 ? "0.35" : "0.7"}
                  />
                  <text
                    x="52"
                    y="12"
                    textAnchor="middle"
                    fill={i === 3 && bugActive ? "#FDA4AF" : "#E2E8F0"}
                    fontFamily="monospace"
                    fontSize="9.5"
                  >
                    {label}
                  </text>
                </g>
              ))}

              {/* Keyframe #03 Stage */}
              <rect x="20" y="60" width="600" height="182" rx="10" fill="#0B111E" stroke="#1E293B" />
              {!bugActive ? (
                <g>
                  <rect x="170" y="84" width="300" height="134" rx="10" fill="#101B2E" stroke="#10B981" strokeWidth="1.5" />
                  <text x="194" y="114" fill="#F8FAFC" fontFamily="monospace" fontSize="14" fontWeight="700">
                    Confirm Order #8841
                  </text>
                  <text x="194" y="138" fill="#94A3B8" fontFamily="monospace" fontSize="11">
                    Total: $440.00 · Express Delivery
                  </text>
                  <rect x="194" y="164" width="124" height="32" rx="6" fill="#10B981" />
                  <text x="256" y="184" textAnchor="middle" fill="#05070B" fontFamily="monospace" fontSize="11" fontWeight="700">
                    Place Order
                  </text>
                </g>
              ) : (
                <g>
                  <rect x="120" y="96" width="400" height="106" rx="10" fill="#1A0B12" stroke="#F43F5E" strokeDasharray="6 4" strokeWidth="1.5" />
                  <text x="320" y="138" textAnchor="middle" fill="#FDA4AF" fontFamily="monospace" fontSize="14" fontWeight="700">
                    CONFIRM MODAL FRAME DROPPED
                  </text>
                  <text x="320" y="164" textAnchor="middle" fill="#FB7185" fontFamily="monospace" fontSize="11">
                    Monotone DP state order broken · SSIM 0.784
                  </text>
                </g>
              )}
            </svg>
          )}
        </div>

        {/* TOP CLIPPED LAYER: Reference Golden Render (Left Side) */}
        <div
          className="absolute inset-0"
          style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
        >
          {isWeb ? (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#080D16" />
              <rect x="0" y="0" width="640" height="44" fill="#0D1524" />
              <circle cx="24" cy="22" r="7" fill="#10B981" />
              <text x="42" y="26" fill="#E2E8F0" fontFamily="monospace" fontSize="13" fontWeight="700">
                StatusPulse
              </text>
              <g fill="#94A3B8" fontFamily="monospace" fontSize="11">
                <text x="170" y="26">Overview</text>
                <text x="245" y="26">Incidents</text>
                <text x="325" y="26">SLA</text>
              </g>

              <rect x="20" y="60" width="186" height="62" rx="8" fill="#0F1828" stroke="#1E293B" />
              <text x="34" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">API UPTIME</text>
              <text x="34" y="108" fill="#10B981" fontFamily="monospace" fontSize="20" fontWeight="700">99.98%</text>

              <rect x="226" y="60" width="186" height="62" rx="8" fill="#0F1828" stroke="#1E293B" />
              <text x="240" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">P95 LATENCY</text>
              <text x="240" y="108" fill="#22D3EE" fontFamily="monospace" fontSize="20" fontWeight="700">42 ms</text>

              <rect x="432" y="60" width="188" height="62" rx="8" fill="#0F1828" stroke="#1E293B" />
              <text x="446" y="84" fill="#94A3B8" fontFamily="monospace" fontSize="10">OPEN INCIDENTS</text>
              <text x="446" y="108" fill="#F8FAFC" fontFamily="monospace" fontSize="20" fontWeight="700">0</text>

              <rect x="20" y="138" width="600" height="96" rx="8" fill="#0B1220" stroke="#1E293B" />
              <text x="34" y="162" fill="#CBD5E1" fontFamily="monospace" fontSize="11">
                Regional Uptime Matrix — US-EAST / EU-WEST / AP-SE
              </text>
              <rect x="34" y="176" width="572" height="14" rx="3" fill="#10B981" fillOpacity="0.28" />
              <rect x="34" y="198" width="572" height="14" rx="3" fill="#22D3EE" fillOpacity="0.32" />
            </svg>
          ) : isAndroid ? (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#070B14" />
              <rect x="205" y="14" width="230" height="232" rx="22" fill="#0D1524" stroke="#1E293B" strokeWidth="2" />
              <rect x="288" y="24" width="64" height="6" rx="3" fill="#1E293B" />
              <text x="225" y="54" fill="#94A3B8" fontFamily="monospace" fontSize="10">emulator-5554 · com.acme.wallet</text>
              <rect x="223" y="68" width="194" height="58" rx="8" fill="#101B2E" stroke="#1E293B" />
              <text x="235" y="90" fill="#94A3B8" fontFamily="monospace" fontSize="10">AVAILABLE BALANCE</text>
              <text x="235" y="114" fill="#10B981" fontFamily="monospace" fontSize="18" fontWeight="700">$2,480.00</text>
              <rect x="223" y="140" width="194" height="36" rx="8" fill="#10B981" />
              <text x="320" y="162" textAnchor="middle" fill="#05070B" fontFamily="monospace" fontSize="11" fontWeight="700">
                Send Transfer
              </text>
              <text x="223" y="198" fill="#22D3EE" fontFamily="monospace" fontSize="9.5">
                uiautomator: confirm_pay_btn OK
              </text>
            </svg>
          ) : (
            <svg viewBox="0 0 640 260" className="h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <rect width="640" height="260" fill="#070B14" />
              <rect x="20" y="18" width="600" height="28" rx="6" fill="#0E1726" stroke="#1E293B" />
              {["00:Cart", "01:Ship", "02:Pay", "03:Confirm", "04:Done"].map((label, i) => (
                <g key={label} transform={`translate(${32 + i * 118} 24)`}>
                  <rect
                    width="104"
                    height="16"
                    rx="4"
                    fill={i === 3 ? "#10B981" : "#1E293B"}
                    fillOpacity={i === 3 ? "0.35" : "0.7"}
                  />
                  <text x="52" y="12" textAnchor="middle" fill="#E2E8F0" fontFamily="monospace" fontSize="9.5">
                    {label}
                  </text>
                </g>
              ))}
              <rect x="20" y="60" width="600" height="182" rx="10" fill="#0B111E" stroke="#1E293B" />
              <rect x="170" y="84" width="300" height="134" rx="10" fill="#101B2E" stroke="#10B981" strokeWidth="1.5" />
              <text x="194" y="114" fill="#F8FAFC" fontFamily="monospace" fontSize="14" fontWeight="700">
                Confirm Order #8841
              </text>
              <text x="194" y="138" fill="#94A3B8" fontFamily="monospace" fontSize="11">
                Total: $440.00 · Express Delivery
              </text>
              <rect x="194" y="164" width="124" height="32" rx="6" fill="#10B981" />
              <text x="256" y="184" textAnchor="middle" fill="#05070B" fontFamily="monospace" fontSize="11" fontWeight="700">
                Place Order
              </text>
            </svg>
          )}
        </div>

        {/* Pixel-Diff Heatmap Overlay */}
        {showHeatmap && (
          <div
            className="pointer-events-none absolute inset-0 transition-opacity duration-200"
            style={{
              background: bugActive
                ? "radial-gradient(circle at 46% 14%, rgba(244, 63, 94, 0.45), transparent 28%), radial-gradient(circle at 52% 68%, rgba(244, 63, 94, 0.36), transparent 42%)"
                : "radial-gradient(circle at 50% 50%, rgba(16, 185, 129, 0.12), transparent 65%)",
            }}
          />
        )}

        {/* Divider Handle */}
        <div
          className="pointer-events-none absolute inset-y-0 w-0.5 bg-cyan-400 shadow-[0_0_12px_rgba(34,211,238,0.8)]"
          style={{ left: `${splitPct}%` }}
        >
          <div className="absolute top-1/2 left-1/2 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-cyan-300 bg-[#05070B] font-mono text-[10px] font-bold text-cyan-300">
            &lt;&gt;
          </div>
        </div>

        {/* Corner Labels (anchored cleanly at bottom corners so mock UI header is unobstructed) */}
        <span className="pointer-events-none absolute bottom-2.5 left-3 rounded bg-[#05070B]/90 px-2 py-0.5 font-mono text-[10px] text-emerald-300 border border-emerald-500/35">
          Reference Golden
        </span>
        <span
          className={`pointer-events-none absolute bottom-2.5 right-3 rounded bg-[#05070B]/90 px-2 py-0.5 font-mono text-[10px] border ${
            bugActive
              ? "border-rose-500/45 text-rose-300"
              : "border-cyan-500/35 text-cyan-300"
          }`}
        >
          {bugActive ? "Candidate (Drift)" : "Candidate (Parity)"}
        </span>
      </div>

      {/* Accessible Range Input Control */}
      <div className="mt-3 flex items-center gap-3">
        <label htmlFor="visual-parity-slider" className="font-mono text-[11px] text-slate-400">
          Scrub split
        </label>
        <input
          id="visual-parity-slider"
          data-testid="visual-comparison-slider"
          type="range"
          min={5}
          max={95}
          value={splitPct}
          onChange={(e) => setSplitPct(Number(e.target.value))}
          className="h-1.5 flex-1 cursor-pointer appearance-none rounded-lg bg-slate-800 accent-cyan-400"
          aria-label="Compare Reference Golden vs Candidate visual render"
        />
      </div>

      {/* 3x3 Spatial Diff Heatmap + --mode reskin WCAG 2.1 AA Pill + diagnose --brief Callout */}
      {(showHeatmap || bugActive) && (
        <div className="mt-4 rounded-xl border border-slate-800/90 bg-[#05070B] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-semibold text-slate-200">
              3x3 Spatial Diff Heatmap &amp; <code className="text-cyan-300">--mode reskin</code> Audit
            </span>
            <span
              data-testid="visual-wcag-pill"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${
                bugActive
                  ? "border-rose-500/50 bg-rose-950/40 text-rose-200"
                  : "border-emerald-500/45 bg-emerald-950/35 text-emerald-300"
              }`}
            >
              <span>
                {bugActive
                  ? "--mode reskin · WCAG 2.1 AA: 1.41:1 < 4.5:1 (COLOR_CONTRAST_FAIL)"
                  : "--mode reskin · WCAG 2.1 AA: 7.83:1 AA PASS"}
              </span>
            </span>
          </div>

          <div
            data-testid="visual-spatial-grid"
            role="group"
            aria-label="3x3 spatial quadrant diff heatmap"
            className="mt-3 grid grid-cols-3 gap-1.5"
          >
            {quadrants.map((cell) => {
              const hot = cell.diffPct >= 20;
              const warm = cell.diffPct > 0 && cell.diffPct < 20;
              const isSelected = activeQuadrant.id === cell.id;
              return (
                <button
                  key={cell.id}
                  type="button"
                  data-testid={`visual-spatial-cell-${cell.id}`}
                  aria-pressed={isSelected}
                  onClick={() => setSelectedQuadrant(cell.id)}
                  className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${
                    hot
                      ? "border-rose-500/60 bg-rose-950/45 text-rose-200"
                      : warm
                        ? "border-amber-500/45 bg-amber-950/30 text-amber-200"
                        : "border-emerald-500/30 bg-emerald-950/20 text-emerald-300"
                  } ${isSelected ? "ring-1 ring-cyan-400" : ""}`}
                >
                  <span className="truncate">{cell.id}</span>
                  <span className="ml-2 shrink-0 tabular-nums font-semibold">
                    {cell.diffPct.toFixed(1)}%
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-300">
            <span>
              Quadrant <code className="text-cyan-300">{activeQuadrant.id}</code>:{" "}
              {activeQuadrant.note} ({activeQuadrant.diffPct.toFixed(1)}% delta)
            </span>
            <span className="text-slate-400">
              thresholds: normal 4.5:1 · large 3.0:1
            </span>
          </div>

          <div
            data-testid="visual-diagnose-callout"
            className={`mt-2.5 rounded-lg border px-3 py-2 font-mono text-[11px] ${
              bugActive
                ? "border-rose-500/45 bg-rose-950/25 text-rose-200"
                : "border-emerald-500/35 bg-emerald-950/20 text-emerald-200"
            }`}
          >
            {bugActive ? (
              <span>
                <strong className="text-rose-300">diagnose --brief:</strong>{" "}
                <code className="text-rose-100">LAYOUT_SHIFT</code> +{" "}
                <code className="text-rose-100">COLOR_CONTRAST_FAIL</code> —{" "}
                {isWeb
                  ? "missing <nav> & +18px card shift in top-center/middle-center; reskin card contrast 1.41:1 < 4.5:1 AA."
                  : isAndroid
                    ? "NPE modal occludes confirm_pay_btn in middle-center/bottom-center; reskin text contrast 1.41:1 < 4.5:1 AA."
                    : "frame #03 modal dropped in middle-center/top-right (SSIM 0.784); reskin contrast 1.41:1 < 4.5:1 AA."}
              </span>
            ) : (
              <span>
                <strong className="text-emerald-300">diagnose --brief:</strong>{" "}
                0 defects (<code className="text-emerald-100">LAYOUT_SHIFT</code>: 0 ·{" "}
                <code className="text-emerald-100">COLOR_CONTRAST_FAIL</code>: 0) — regionIoU 1.00,
                WCAG 2.1 AA 7.83:1.
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ParityGauge({
  scenario,
  bugActive,
  strictMode,
}: {
  scenario: DomainScenario;
  bugActive: boolean;
  strictMode: boolean;
}) {
  const stats = bugActive ? scenario.buggyScore : scenario.cleanScore;
  const hardPct = Math.round((stats.hard[0] / stats.hard[1]) * 100);
  const softPct = Math.round((stats.soft[0] / stats.soft[1]) * 100);
  const overallPct = Math.round(
    ((stats.hard[0] + stats.soft[0]) / (stats.hard[1] + stats.soft[1])) * 100
  );
  const hardFailed = stats.hard[0] < stats.hard[1];
  const softFailed = stats.soft[0] < stats.soft[1];
  const gatePassed = !hardFailed && (!strictMode || !softFailed);
  const gateStatus = gatePassed
    ? softFailed
      ? "PASS (WARN)"
      : "PASS"
    : "FAIL";

  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - overallPct / 100);
  const strokeColor = gatePassed ? (softFailed ? "#F59E0B" : "#10B981") : "#F43F5E";

  return (
    <div className="rounded-2xl border border-slate-800/90 bg-[#060910] p-4 sm:p-5">
      <div className="flex items-center justify-between">
        <span className="font-mono text-xs font-semibold text-slate-300">Live Telemetry Parity</span>
        <span
          data-testid="playground-gate-verdict"
          className={`font-mono text-xs font-bold ${
            gatePassed
              ? softFailed
                ? "text-amber-400"
                : "text-emerald-400"
              : "text-rose-400"
          }`}
        >
          GATE: {gateStatus} (exit {gatePassed ? 0 : 1})
        </span>
      </div>

      <div className="mt-4 flex items-center gap-5">
        <svg viewBox="0 0 110 110" className="h-24 w-24 shrink-0" role="img" aria-label={`Parity score ${overallPct}%`}>
          <circle
            cx="55"
            cy="55"
            r={radius}
            fill="none"
            stroke="#1E293B"
            strokeWidth="8"
          />
          <circle
            cx="55"
            cy="55"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 55 55)"
            style={{ transition: "stroke-dashoffset 320ms cubic-bezier(0.23, 1, 0.32, 1), stroke 200ms ease" }}
          />
          <text
            x="55"
            y="53"
            textAnchor="middle"
            fill="#F8FAFC"
            fontFamily="monospace"
            fontSize="19"
            fontWeight="700"
          >
            {overallPct}%
          </text>
          <text
            x="55"
            y="69"
            textAnchor="middle"
            fill="#94A3B8"
            fontFamily="monospace"
            fontSize="9"
          >
            PARITY
          </text>
        </svg>

        <div className="flex-1 space-y-3 font-mono text-xs">
          <div>
            <div className="flex justify-between text-slate-300">
              <span>Hard Gate (100% req)</span>
              <span className={hardFailed ? "text-rose-400 tabular-nums" : "text-emerald-400 tabular-nums"}>
                {stats.hard[0]}/{stats.hard[1]} ({hardPct}%)
              </span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-[width] duration-300 ${hardFailed ? "bg-rose-500" : "bg-emerald-400"}`}
                style={{ width: `${hardPct}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex justify-between text-slate-300">
              <span>Soft Perceptual {strictMode ? "(--strict)" : "(warn)"}</span>
              <span className={softFailed ? "text-amber-400 tabular-nums" : "text-cyan-400 tabular-nums"}>
                {stats.soft[0]}/{stats.soft[1]} ({softPct}%)
              </span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-[width] duration-300 ${softFailed ? "bg-amber-400" : "bg-cyan-400"}`}
                style={{ width: `${softPct}%` }}
              />
            </div>
          </div>

          {typeof stats.ssim === "number" && (
            <div className="flex justify-between border-t border-slate-800/80 pt-2 text-[11px] text-slate-400">
              <span>Perceptual SSIM</span>
              <span className={stats.ssim >= 0.95 ? "text-emerald-400 tabular-nums" : "text-rose-400 tabular-nums"}>
                {stats.ssim.toFixed(3)}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function OraclePlayground({
  activeDomain,
  onSelectDomain,
  bugByDomain,
  onToggleDomainBug,
  runSignal,
  reducedMotion,
}: OraclePlaygroundProps) {
  const scenario = useMemo(
    () => DOMAIN_SCENARIOS.find((d) => d.id === activeDomain) ?? DOMAIN_SCENARIOS[0],
    [activeDomain]
  );
  const bugActive = bugByDomain[activeDomain];
  const [strictMode, setStrictMode] = useState(true);
  const [visibleLines, setVisibleLines] = useState<number>(99);
  const [isStreaming, setIsStreaming] = useState(false);
  const [runCount, setRunCount] = useState(1);
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const timersRef = useRef<number[]>([]);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % DOMAIN_SCENARIOS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + DOMAIN_SCENARIOS.length) % DOMAIN_SCENARIOS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = DOMAIN_SCENARIOS.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      onSelectDomain(DOMAIN_SCENARIOS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const handleCopyLink = () => {
    window.history.replaceState(null, "", `#playground=${activeDomain}`);
    setCopiedLink(true);
    try {
      void navigator.clipboard?.writeText(window.location.href)?.catch(() => {});
    } catch {
      // Clipboard API may be unavailable in headless browsers
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedLink(false);
    }, 1600);
  };

  const targetLogs = bugActive ? scenario.logsBuggy : scenario.logsClean;

  const clearTimers = () => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  };

  const triggerRun = () => {
    clearTimers();
    setRunCount((c) => c + 1);
    if (reducedMotion) {
      setVisibleLines(targetLogs.length);
      setIsStreaming(false);
      return;
    }

    setIsStreaming(true);
    setVisibleLines(1);
    targetLogs.forEach((_line, idx) => {
      if (idx === 0) return;
      const t = window.setTimeout(() => {
        setVisibleLines(idx + 1);
        if (idx === targetLogs.length - 1) {
          setIsStreaming(false);
        }
      }, idx * 85);
      timersRef.current.push(t);
    });
  };

  useEffect(() => {
    setVisibleLines(targetLogs.length);
    setIsStreaming(false);
    return clearTimers;
  }, [activeDomain, bugActive, targetLogs.length]);

  useEffect(() => {
    if (runSignal > 0) {
      triggerRun();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runSignal]);

  const diffRows = bugActive ? scenario.diffBuggy : scenario.diffClean;

  return (
    <section
      id="playground"
      data-testid="playground-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-3xl">
            <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-5xl">
              Live Differential Oracle Playground
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Switch across all {DOMAIN_SCENARIOS.length} verification domains, inject real subtle bugs that pass naive
              HTTP 200 / exit 0 checks, and execute the differential oracle right in your browser.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-slate-400">
            <button
              type="button"
              onClick={handleCopyLink}
              data-testid="playground-copy-link"
              aria-label={`Copy deep link to ${scenario.label} playground`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0A0F18] px-3 py-1.5 font-mono text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-400/60 hover:text-cyan-200"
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
            <span className="sr-only" role="status" aria-live="polite">
              {copiedLink ? "Copied to clipboard" : ""}
            </span>
            <span>Zero-backend simulation</span>
            <span>·</span>
            <span className="tabular-nums text-cyan-300">Run #{runCount}</span>
          </div>
        </div>

        {/* Animated Domain Switcher Tabs */}
        <div
          className="mt-8 flex flex-wrap gap-2 rounded-2xl border border-slate-800/90 bg-[#080D15] p-2"
          role="tablist"
          aria-label="Differential oracle verification domains"
        >
          {DOMAIN_SCENARIOS.map((item, idx) => {
            const selected = item.id === activeDomain;
            const itemHasBug = bugByDomain[item.id];
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`playground-tab-${item.id}`}
                aria-selected={selected}
                aria-controls="playground-panel"
                tabIndex={selected ? 0 : -1}
                data-testid={`playground-tab-${item.id}`}
                onClick={() => onSelectDomain(item.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`relative flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors sm:text-sm ${
                  selected ? "text-slate-950" : "text-slate-300 hover:text-white"
                }`}
              >
                {selected && (
                  <motion.span
                    layoutId="playground-domain-pill"
                    transition={{ type: "spring", stiffness: 380, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-emerald-400"
                  />
                )}
                <span className="relative z-10">{item.label}</span>
                <span
                  className={`relative z-10 h-2 w-2 rounded-full ${
                    itemHasBug
                      ? selected
                        ? "bg-rose-700"
                        : "bg-rose-500"
                      : selected
                        ? "bg-emerald-900"
                        : "bg-emerald-400"
                  }`}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>

        {/* Control Deck */}
        <div
          id="playground-panel"
          role="tabpanel"
          aria-labelledby={`playground-tab-${scenario.id}`}
          tabIndex={0}
          className="glass-panel mt-5 rounded-2xl p-5 sm:p-6"
        >
          <div className="flex flex-col justify-between gap-4 border-b border-slate-800/80 pb-5 lg:flex-row lg:items-center">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-mono text-sm font-bold text-slate-100">
                  {scenario.targetName}
                </span>
                <span className="font-mono text-xs text-slate-400">·</span>
                <span className={`font-mono text-xs font-semibold ${bugActive ? "text-rose-400" : "text-emerald-400"}`}>
                  {bugActive ? `Bug injected: ${scenario.bugName}` : "Clean candidate build"}
                </span>
              </div>
              <p className="mt-1.5 text-sm text-slate-300">
                {bugActive ? scenario.bugDescription : `All visible invariants & hidden vault holdouts align cleanly against golden reference.`}
              </p>
              {bugActive && (
                <p className="mt-1 font-mono text-xs text-amber-300/90">
                  Why naive checks miss it: {scenario.whyNaiveMisses}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => onToggleDomainBug(activeDomain)}
                data-testid="playground-bug-toggle"
                aria-pressed={bugActive}
                className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-semibold transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] ${
                  bugActive
                    ? "border-rose-500/60 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
                    : "border-slate-700 bg-[#070B12] text-slate-200 hover:border-rose-500/45"
                }`}
              >
                <Bug className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{bugActive ? "Fix Subtle Bug" : "Inject Subtle Bug"}</span>
              </button>

              <button
                type="button"
                onClick={() => setStrictMode((s) => !s)}
                data-testid="playground-strict-toggle"
                aria-pressed={strictMode}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2.5 font-mono text-xs transition-colors ${
                  strictMode
                    ? "border-cyan-400/50 bg-cyan-400/12 text-cyan-200"
                    : "border-slate-700 bg-[#070B12] text-slate-400 hover:text-slate-200"
                }`}
              >
                <span>--strict {strictMode ? "ON" : "OFF"}</span>
              </button>

              <button
                type="button"
                onClick={triggerRun}
                data-testid="playground-run-oracle"
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition-[background-color,transform] duration-150 hover:bg-emerald-400 active:scale-[0.97]"
              >
                <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span>{isStreaming ? "Running..." : "Run Oracle"}</span>
              </button>
            </div>
          </div>

          {/* 4-Panel Verification Workspace */}
          <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Column (7 cols): Streaming Verification Log + Reference vs Candidate Diff + Optional Visual Slider */}
            <div className="space-y-5 lg:col-span-7">
              {/* Streaming Terminal Log */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#05070B] p-4">
                <div className="flex items-center justify-between border-b border-slate-800/80 pb-2.5 font-mono text-xs text-slate-400">
                  <span>vibecode verify stream</span>
                  <span className={isStreaming ? "text-cyan-400" : bugActive ? "text-rose-400" : "text-emerald-400"}>
                    {isStreaming ? "PROBING..." : bugActive ? "EXIT 1" : "EXIT 0"}
                  </span>
                </div>
                <pre
                  data-testid="playground-terminal-log"
                  className="precision-scroll mt-3 max-h-56 overflow-x-auto overflow-y-auto font-mono text-xs leading-6"
                >
                  {targetLogs.slice(0, visibleLines).map((line, i) => {
                    const colorClass = line.includes("FAIL")
                      ? "text-rose-400"
                      : line.includes("PASS")
                        ? "text-emerald-400"
                        : line.startsWith("$")
                          ? "text-cyan-300"
                          : "text-slate-300";
                    return (
                      <div key={i} className={colorClass}>
                        {line}
                      </div>
                    );
                  })}
                </pre>
              </div>

              {/* Side-by-Side Reference vs Candidate Diff */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#060910] p-4">
                <div className="flex items-center justify-between font-mono text-xs text-slate-300">
                  <span>Reference vs Candidate Differential Trace</span>
                  <span className={bugActive ? "text-rose-400" : "text-emerald-400"}>
                    {bugActive ? "Drift isolated" : "Zero byte drift"}
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-3">
                    <div className="mb-2 font-mono text-[11px] font-semibold text-emerald-400">
                      Reference (Golden)
                    </div>
                    <div className="precision-scroll space-y-1 overflow-x-auto font-mono text-[11px] leading-5">
                      {diffRows.map((row, idx) => (
                        <div
                          key={idx}
                          className={`rounded px-1.5 py-0.5 whitespace-pre ${
                            row.type === "del"
                              ? "bg-emerald-500/12 text-emerald-200"
                              : "text-slate-300"
                          }`}
                        >
                          {row.refText}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-[#05070B] p-3">
                    <div
                      className={`mb-2 font-mono text-[11px] font-semibold ${
                        bugActive ? "text-rose-400" : "text-cyan-400"
                      }`}
                    >
                      Candidate ({bugActive ? "Mutated" : "Verified"})
                    </div>
                    <div className="precision-scroll space-y-1 overflow-x-auto font-mono text-[11px] leading-5">
                      {diffRows.map((row, idx) => (
                        <div
                          key={idx}
                          className={`rounded px-1.5 py-0.5 whitespace-pre ${
                            row.type === "del" || row.type === "add"
                              ? "bg-rose-500/18 text-rose-200"
                              : "text-slate-300"
                          }`}
                        >
                          {row.candText}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* Before/After Visual Slider (Web UI & Media tabs) */}
              {scenario.hasVisualSlider && scenario.visualType && (
                <VisualComparisonStage visualType={scenario.visualType} bugActive={bugActive} />
              )}
            </div>

            {/* Right Column (5 cols): Live Parity Gauge + .vibecode/contract.json Assertion Panel */}
            <div className="space-y-5 lg:col-span-5">
              <ParityGauge scenario={scenario} bugActive={bugActive} strictMode={strictMode} />

              <div className="rounded-2xl border border-slate-800/90 bg-[#060910] p-4 sm:p-5">
                <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
                  <div className="flex items-center gap-2 font-mono text-xs font-semibold text-slate-200">
                    <FileJson className="h-4 w-4 text-cyan-400" aria-hidden="true" />
                    <span>.vibecode/contract.json</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">
                    {scenario.rules.length} assertions
                  </span>
                </div>

                <div className="mt-3 space-y-2.5">
                  {scenario.rules.map((rule) => {
                    const passed = bugActive ? rule.passBuggy : rule.passClean;
                    const isWarnOnly = !passed && rule.severity === "soft" && !strictMode;
                    return (
                      <div
                        key={rule.id}
                        className={`rounded-xl border p-3 transition-colors ${
                          passed
                            ? "border-slate-800 bg-[#05070B]"
                            : isWarnOnly
                              ? "border-amber-500/45 bg-amber-950/20"
                              : "border-rose-500/45 bg-rose-950/25"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {passed ? (
                              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                            ) : isWarnOnly ? (
                              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                            ) : (
                              <XCircle className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
                            )}
                            <span className="font-mono text-xs font-semibold text-slate-100">
                              {rule.id}
                            </span>
                          </div>
                          <span
                            className={`font-mono text-[10px] uppercase ${
                              rule.severity === "hard" ? "text-cyan-300" : "text-amber-300"
                            }`}
                          >
                            {rule.severity}
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs text-slate-300">{rule.rule}</p>
                        <div
                          className={`mt-1 font-mono text-[11px] ${
                            passed
                              ? "text-emerald-400/90"
                              : isWarnOnly
                                ? "text-amber-300"
                                : "text-rose-300"
                          }`}
                        >
                          {bugActive ? rule.detailBuggy : rule.detailClean}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
