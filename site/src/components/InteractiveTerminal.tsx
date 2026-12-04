import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { CornerDownLeft, Terminal as TerminalIcon } from "lucide-react";
import { DOMAIN_SCENARIOS, type DomainKey } from "../data/playgroundData";

interface InteractiveTerminalProps {
  activeDomain: DomainKey;
  bugActive: boolean;
}

interface TerminalEntry {
  id: number;
  command: string;
  lines: Array<{ text: string; tone?: "default" | "emerald" | "cyan" | "rose" | "amber" }>;
}

const SUGGESTED_COMMANDS = [
  "vibecode status",
  "vibecode ingest --source ./petstore.yaml --force",
  "vibecode verify --strict --cache",
  "vibecode diff --invariant inv-cli-calc-qty",
  "vibecode doctor --strict",
  "vibecode report --sarif results.sarif",
  "help",
];

export function InteractiveTerminal({ activeDomain, bugActive }: InteractiveTerminalProps) {
  const scenario = DOMAIN_SCENARIOS.find((d) => d.id === activeDomain) ?? DOMAIN_SCENARIOS[0];
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [entries, setEntries] = useState<TerminalEntry[]>([
    {
      id: 1,
      command: "vibecode status",
      lines: [
        { text: "vibecode-anything v0.4.0  |  Pure Node.js >=20 (0 runtime deps)", tone: "cyan" },
        { text: `Active domain: ${scenario.label} (${scenario.targetName})`, tone: "default" },
        { text: "Contract: .vibecode/contract.json (sha256:9f4c12a8 verified)", tone: "emerald" },
        { text: "Vault holdouts: 4 sealed probes in ~/.vibecode-vault/9f4c12a8/", tone: "default" },
        { text: "Type 'help' or click a command chip below to run a live probe.", tone: "default" },
      ],
    },
  ]);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const nextIdRef = useRef(2);

  const evaluateCommand = (raw: string): TerminalEntry["lines"] | null => {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const normalized = trimmed.replace(/^vibecode-anything\s+/, "vibecode ").toLowerCase();

    if (normalized === "clear") {
      return null;
    }

    if (normalized === "help" || normalized === "vibecode help" || normalized === "vibecode --help") {
      return [
        { text: "Available simulated CLI commands:", tone: "cyan" },
        { text: "  vibecode ingest [--source <ref>]   Probe reference -> contract.json + SPEC.md + vault", tone: "default" },
        { text: "  vibecode verify [--strict --cache] Run differential oracle against active playground domain", tone: "default" },
        { text: "  vibecode diff [--baseline]         Inspect failing invariant diff or baseline regression", tone: "default" },
        { text: "  vibecode doctor [--strict]         Verify Node runtime, optional adapters & MCP registration", tone: "default" },
        { text: "  vibecode status                    Show contract hash, slice DAG & vault holdout count", tone: "default" },
        { text: "  vibecode report [--sarif --badge]  Generate offline report.html, SVG badge, SARIF & JUnit", tone: "default" },
        { text: "  clear                              Clear terminal buffer", tone: "default" },
      ];
    }

    if (normalized.startsWith("vibecode ingest")) {
      return [
        { text: `[ingest] Probing ${scenario.targetName} (${scenario.label}) inside isolated sandbox...`, tone: "cyan" },
        { text: "  + Wrote .vibecode/contract.json (deterministic v0.4.0 schema)", tone: "emerald" },
        { text: "  + Compiled .vibecode/SPEC.md (zero-assumption specification)", tone: "emerald" },
        { text: "  + Sealed 4 negative/boundary holdouts in ~/.vibecode-vault/9f4c12a8/holdouts.json", tone: "emerald" },
        { text: "  + Secret scrubber: 2 Authorization headers redacted before write", tone: "amber" },
        { text: "Ingest complete (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode verify")) {
      const logs = bugActive ? scenario.logsBuggy : scenario.logsClean;
      return logs.slice(1).map((line) => ({
        text: line,
        tone: line.includes("FAIL")
          ? "rose"
          : line.includes("PASS")
            ? "emerald"
            : "default",
      }));
    }

    if (normalized.startsWith("vibecode diff")) {
      if (bugActive) {
        return [
          { text: `Diff for ${scenario.targetName} — [REGRESSION DETECTED]`, tone: "rose" },
          ...scenario.diffBuggy.map((d) => ({
            text: d.type === "ctx" ? `  ${d.refText}` : `- ref : ${d.refText}\n+ cand: ${d.candText}`,
            tone: (d.type === "ctx" ? "default" : "rose") as "default" | "rose",
          })),
          { text: "Exit code: 1 (hard parity regression)", tone: "rose" },
        ];
      }
      return [
        { text: `Diff for ${scenario.targetName} — 0 regressions vs golden reference`, tone: "emerald" },
        { text: "All hard invariants and soft perceptual thresholds match 100%.", tone: "default" },
        { text: "Exit code: 0", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode doctor")) {
      return [
        { text: "vibecode-anything doctor — Environment Health Check", tone: "cyan" },
        { text: "  [OK] Node.js runtime >= 20.0.0 (0 runtime dependencies)", tone: "emerald" },
        { text: "  [OK] Pure-Node PNG / SSIM / XY-cut layout engine ready", tone: "emerald" },
        { text: "  [OK] Built-in OpenAPI YAML, GraphQL SDL, cURL & .http parsers ready", tone: "emerald" },
        { text: "  [OK] Stdio JSON-RPC 2.0 MCP server registered (6 tools, 4 resources)", tone: "emerald" },
        { text: "  [OPT] Playwright / sharp / ffmpeg degrade cleanly if absent", tone: "amber" },
        { text: "Doctor status: HEALTHY (exit 0)", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode status")) {
      const score = bugActive ? scenario.buggyScore : scenario.cleanScore;
      return [
        { text: `Contract: ${scenario.targetName} (${scenario.label})`, tone: "cyan" },
        { text: `SHA-256 seal: verified · Slices: 3/3 indexed · Vault holdouts: 4 sealed`, tone: "default" },
        {
          text: `Last gate: ${bugActive ? "FAIL (exit 1)" : "PASS (exit 0)"} — Hard ${score.hard[0]}/${score.hard[1]} · Soft ${score.soft[0]}/${score.soft[1]}`,
          tone: bugActive ? "rose" : "emerald",
        },
      ];
    }

    if (normalized.startsWith("vibecode report")) {
      return [
        { text: "Generating differential parity proof bundle...", tone: "cyan" },
        { text: "  + .vibecode/report.html    (100% offline visual proof + Before/After slider)", tone: "emerald" },
        { text: "  + .vibecode/parity.svg     (flat-square CI badge)", tone: "emerald" },
        { text: "  + .vibecode/results.sarif  (SARIF 2.1.0 Code Scanning report)", tone: "emerald" },
        { text: "  + .vibecode/junit.xml      (CI JUnit test suite XML)", tone: "emerald" },
        { text: "Report generation complete (exit 0).", tone: "emerald" },
      ];
    }

    return [
      {
        text: `Unknown command '${trimmed}'. Try: vibecode ingest, vibecode verify, vibecode diff, vibecode doctor, vibecode status, vibecode report, or help.`,
        tone: "amber",
      },
    ];
  };

  const runCommand = (cmdText: string) => {
    const clean = cmdText.trim();
    if (!clean) return;
    const result = evaluateCommand(clean);
    if (result === null) {
      setEntries([]);
    } else {
      const entry: TerminalEntry = {
        id: nextIdRef.current++,
        command: clean,
        lines: result,
      };
      setEntries((prev) => [...prev.slice(-14), entry]);
    }
    setHistory((prev) => [clean, ...prev.slice(0, 29)]);
    setHistoryIdx(-1);
    setInput("");
    window.requestAnimationFrame(() => {
      if (outputRef.current) {
        outputRef.current.scrollTop = outputRef.current.scrollHeight;
      }
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    runCommand(input);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (history.length === 0) return;
      const nextIdx = Math.min(historyIdx + 1, history.length - 1);
      setHistoryIdx(nextIdx);
      setInput(history[nextIdx]);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setInput("");
      } else {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
      }
    }
  };

  const toneClass = (tone?: "default" | "emerald" | "cyan" | "rose" | "amber") => {
    switch (tone) {
      case "emerald":
        return "text-emerald-400";
      case "cyan":
        return "text-cyan-300";
      case "rose":
        return "text-rose-400";
      case "amber":
        return "text-amber-300";
      default:
        return "text-slate-300";
    }
  };

  return (
    <section
      id="terminal"
      className="relative border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-4xl">
              Interactive CLI Sandbox
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Test the core CLI commands right here. The emulator shares live state with the
              playground above—toggle a bug there and run{" "}
              <code className="font-mono text-cyan-300">vibecode verify</code> or{" "}
              <code className="font-mono text-cyan-300">vibecode diff</code> to inspect live
              verdicts.
            </p>

            <div className="mt-6">
              <div className="font-mono text-xs font-semibold text-slate-400">
                Quick-run commands
              </div>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {SUGGESTED_COMMANDS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    onClick={() => runCommand(cmd)}
                    className="rounded-lg border border-slate-800 bg-[#0A0F18] px-2.5 py-1.5 font-mono text-[11px] text-slate-300 transition-colors hover:border-cyan-400/50 hover:text-cyan-200 active:scale-[0.97]"
                  >
                    {cmd}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="lg:col-span-8">
            <div className="glass-panel overflow-hidden rounded-2xl">
              {/* Terminal Top Bar */}
              <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#070B12] px-4 py-3">
                <div className="flex items-center gap-2">
                  <TerminalIcon className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  <span className="font-mono text-xs text-slate-200">
                    vibecode-anything — interactive shell ({scenario.shortLabel})
                  </span>
                </div>
                <span
                  className={`font-mono text-[11px] ${
                    bugActive ? "text-rose-400" : "text-emerald-400"
                  }`}
                >
                  {bugActive ? "candidate: mutated" : "candidate: parity"}
                </span>
              </div>

              {/* Scrollable Output */}
              <div
                ref={outputRef}
                data-testid="interactive-terminal-output"
                className="precision-scroll h-80 overflow-y-auto bg-[#05070B] p-4 font-mono text-xs leading-6"
              >
                {entries.map((entry) => (
                  <div key={entry.id} className="mb-4 last:mb-0">
                    <div className="flex items-center gap-2 text-slate-100">
                      <span className="text-emerald-400">$</span>
                      <span>{entry.command}</span>
                    </div>
                    <div className="mt-1 space-y-0.5 pl-4">
                      {entry.lines.map((line, i) => (
                        <div key={i} className={`whitespace-pre-wrap ${toneClass(line.tone)}`}>
                          {line.text}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              {/* Command Input Prompt */}
              <form
                onSubmit={handleSubmit}
                className="flex items-center gap-2 border-t border-slate-800/90 bg-[#070B12] px-4 py-3"
              >
                <span className="font-mono text-sm font-bold text-emerald-400" aria-hidden="true">
                  $
                </span>
                <label htmlFor="vibecode-terminal-input" className="sr-only">
                  Enter vibecode CLI command
                </label>
                <input
                  id="vibecode-terminal-input"
                  data-testid="interactive-terminal-input"
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Type vibecode verify, vibecode doctor, vibecode diff, or help..."
                  autoComplete="off"
                  spellCheck={false}
                  className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none sm:text-sm"
                />
                <button
                  type="submit"
                  data-testid="interactive-terminal-submit"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-emerald-300"
                >
                  <span>Run</span>
                  <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
