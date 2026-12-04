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
  "vibecode discover --pretty",
  "vibecode lock --check --pretty",
  "vibecode ingest --source ./petstore.yaml --force",
  "vibecode verify --strict --cache",
  "vibecode diff --invariant inv-cli-calc-qty",
  "vibecode lint --strict --pretty",
  "vibecode mock --port 0 --dry-run --pretty",
  "vibecode export-client --format ts-fetch",
  "vibecode export-schema --format zod",
  "vibecode export-load --format k6",
  "vibecode export-docs --format llms-txt",
  "vibecode export-ci --format github-actions",
  "vibecode export-server --format node-http",
  "vibecode doctor --strict",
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
        { text: "vibecode-anything v0.4.0  |  Pure Node.js >=20 (0 runtime deps · 29 CLI commands)", tone: "cyan" },
        { text: `Active domain: ${scenario.label} (${scenario.targetName})`, tone: "default" },
        { text: "Contract: .vibecode/contract.json (schemaVersion 0.2.0 · sha256:9f4c12a8 verified)", tone: "emerald" },
        { text: "Vault holdouts: 8 sealed probes in ~/.vibecode-vault/9f4c12a8/", tone: "default" },
        { text: "Type 'help' or click a command chip below to test CLI subcommands.", tone: "default" },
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
        { text: "All 29 vibecode-anything v0.4.0 CLI subcommands:", tone: "cyan" },
        { text: "  Core:      init · discover · lock · ingest · verify · run · watch · status · diff · lint · merge · doctor · report · mcp · setup · help", tone: "default" },
        { text: "  Exporters: export-tests · export-openapi · export-http · export-client · export-har · export-graphql · export-mcp · export-schema · export-load · export-docs · export-ci · export-server · mock", tone: "emerald" },
        { text: "  Tip: Try 'vibecode discover', 'vibecode lock --check', 'vibecode verify --strict --cache', 'vibecode lint', 'vibecode mock', or any 'vibecode export-*'.", tone: "amber" },
      ];
    }

    if (normalized.startsWith("vibecode discover")) {
      return [
        { text: "[discover] Scanning workspace manifests, routes, specs & entrypoints...", tone: "cyan" },
        { text: "  + Detected: Node/TS CLI, OpenAPI 3.0.3 YAML, Protobuf .proto, OpenRPC 1.x, Bruno .bru, Insomnia v4, AsyncAPI 3.0", tone: "emerald" },
        { text: "  + Suggested slices: cli-core (6 probes), api-read (14 routes), web-ui (3 routes)", tone: "default" },
        { text: "  + Ready command: vibecode-anything lock --pretty", tone: "cyan" },
      ];
    }

    if (normalized.startsWith("vibecode lock")) {
      return [
        { text: "[lock] Verifying .vibecode/lock.json + SHA-256 contract & vault seal...", tone: "cyan" },
        { text: "  [OK] .vibecode/contract.json digest matches baseline (0 CONTRACT_TAMPERED)", tone: "emerald" },
        { text: "  [OK] ~/.vibecode-vault/9f4c12a8/holdouts.json sealed outside workspace", tone: "emerald" },
        { text: "Lock integrity check: PASS (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode ingest")) {
      return [
        { text: `[ingest] Probing ${scenario.targetName} (${scenario.label}) inside isolated sandbox...`, tone: "cyan" },
        { text: "  + Wrote .vibecode/contract.json (deterministic v0.2.0 schema)", tone: "emerald" },
        { text: "  + Compiled .vibecode/SPEC.md (zero-assumption specification)", tone: "emerald" },
        { text: "  + Sealed 8 negative/boundary holdouts in ~/.vibecode-vault/9f4c12a8/holdouts.json", tone: "emerald" },
        { text: "  + Secret scrubber: Authorization & X-Api-Key headers redacted before write", tone: "amber" },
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

    if (normalized.startsWith("vibecode lint")) {
      return [
        { text: "[lint] Auditing .vibecode/contract.json (schemaVersion 0.2.0)...", tone: "cyan" },
        { text: "  [OK] 0 leaked secrets or Authorization tokens", tone: "emerald" },
        { text: "  [OK] 0 duplicate invariant IDs or dangling slice references", tone: "emerald" },
        { text: "  [OK] All holdouts isolated in ~/.vibecode-vault/ (0 in repo)", tone: "emerald" },
        { text: "Contract lint: PASS (0 errors, 0 warnings, exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode merge")) {
      return [
        { text: "[merge] Composing Bruno .bru + Insomnia v4 + OpenAPI contracts...", tone: "cyan" },
        { text: "  + Merged 14 visible invariants (0 conflicts, --on-conflict prefix)", tone: "emerald" },
        { text: "  + Regenerated deterministic .vibecode/SPEC.md", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode mock")) {
      return [
        { text: "[mock] Compiled deterministic contract mock routes (secrets & holdouts excluded):", tone: "cyan" },
        { text: "  GET  /pets?status=sold   -> 200 application/json", tone: "emerald" },
        { text: "  GET  /health             -> 200 application/json", tone: "emerald" },
        { text: "  *    /unknown            -> 404 safe-reject", tone: "amber" },
        { text: "Dry-run verified (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode export-")) {
      const sub = normalized.split(/\s+/)[1] ?? "export-tests";
      const summaryMap: Record<string, string> = {
        "export-tests": "Generated standalone zero-dep regression suite (node-test / vitest / pytest / shell / playwright)",
        "export-openapi": "Compiled visible HTTP invariants -> OpenAPI 3.0.3 YAML/JSON (secrets & holdouts stripped)",
        "export-http": "Exported visible HTTP probes -> .http, Copy-as-cURL, or Postman v2.1 collection",
        "export-client": "Compiled zero-dep typed API client (ts-fetch / python / go) with runtime checks",
        "export-har": "Exported visible HTTP & web route invariants -> W3C HAR 1.2 archive",
        "export-graphql": "Compiled GraphQL SDL & Introspection JSON lossless roundtrip schema",
        "export-mcp": "Generated standalone zero-dep runnable stdio JSON-RPC 2.0 MCP server (node-mjs / ts)",
        "export-schema": "Compiled Zod validators, Draft 2020-12 JSON Schema & strict TypeScript is<Name>() guards",
        "export-load": "Generated zero-secret k6, Artillery YAML & zero-dep Node load benchmark suite",
        "export-docs": "Generated Markdown reference, zero-CDN interactive HTML explorer & llms.txt",
        "export-ci": "Generated GitHub Actions, GitLab CI & TAB-indented Makefile parity pipelines",
        "export-server": "Generated runnable zero-dep Node HTTP, Express TS or Python HTTP server scaffold",
      };
      return [
        { text: `[${sub}] Reading .vibecode/contract.json (visible invariants only)...`, tone: "cyan" },
        { text: `  + ${summaryMap[sub] ?? "Exported deterministic artifact from visible contract invariants"}`, tone: "emerald" },
        { text: "  + Redaction: ~/.vibecode-vault/ holdouts & auth headers strictly excluded", tone: "amber" },
        { text: "Export complete (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode doctor")) {
      return [
        { text: "vibecode-anything doctor — Environment Health Check", tone: "cyan" },
        { text: "  [OK] Node.js runtime >= 20.0.0 (0 runtime dependencies)", tone: "emerald" },
        { text: "  [OK] Pure-Node PNG / SSIM / XY-cut layout engine ready", tone: "emerald" },
        { text: "  [OK] Built-in OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Bruno, Insomnia, cURL & .http parsers ready", tone: "emerald" },
        { text: "  [OK] Stdio JSON-RPC 2.0 MCP server registered (8 tools, 4 resources, 2 prompts)", tone: "emerald" },
        { text: "  [OPT] Playwright / sharp / ffmpeg degrade cleanly if absent", tone: "amber" },
        { text: "Doctor status: HEALTHY (exit 0)", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode status")) {
      const score = bugActive ? scenario.buggyScore : scenario.cleanScore;
      return [
        { text: `Contract: ${scenario.targetName} (${scenario.label})`, tone: "cyan" },
        { text: `SHA-256 seal: verified · Slices: 3/3 indexed · Vault holdouts: 8 sealed`, tone: "default" },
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
        text: `Unknown command '${trimmed}'. Try: vibecode discover, vibecode lock, vibecode ingest, vibecode verify, vibecode lint, vibecode mock, vibecode export-client, vibecode doctor, or help.`,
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
              Test any of the 29 CLI commands right here. The emulator shares live state with the
              playground above—toggle a bug there and run{" "}
              <code className="font-mono text-cyan-300">vibecode verify</code>,{" "}
              <code className="font-mono text-cyan-300">vibecode lock --check</code>, or any{" "}
              <code className="font-mono text-cyan-300">export-*</code> command.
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
                  placeholder="Type vibecode discover, vibecode verify, vibecode export-schema, or help..."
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
