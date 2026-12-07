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
  "vibecode --version",
  "vibecode discover --pretty",
  "vibecode lock --check --pretty",
  "vibecode ingest --from-tests ./tests --pretty",
  "vibecode ingest --domain test --source \"node --test\" --config .vibecode/config.json",
  "vibecode ingest --domain android --source com.acme.wallet/.MainActivity --device emulator-5554",
  "vibecode ingest --source ./petstore.yaml --force",
  "vibecode verify --strict --cache",
  'vibecode watch --target "node ./app.js" --smart --pretty',
  "vibecode diagnose --brief --pretty",
  "vibecode flake --target \"node ./app.js\" --runs 3 --pretty",
  "vibecode diff --invariant inv-cli-calc-qty",
  "vibecode lint --strict --pretty",
  "vibecode mock --port 0 --dry-run --pretty",
  "vibecode export-client --format ts-fetch",
  "vibecode export-schema --format zod",
  "vibecode export-load --format node-bench --strict",
  "vibecode export-docs --format llms-txt --strict",
  "vibecode export-server --format node-http --port 4010",
  "vibecode export-ci --format github-actions",
  "vibecode setup --update --dry-run",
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
        { text: "vibecode-anything v0.5.0  |  Pure Node.js >=20 (0 runtime deps · 33 CLI subcommands)", tone: "cyan" },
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

    if (normalized === "vibecode --version" || normalized === "vibecode -v") {
      return [{ text: "vibecode-anything v0.5.0", tone: "emerald" }];
    }

    if (normalized === "help" || normalized === "vibecode help" || normalized === "vibecode --help" || normalized === "vibecode -h") {
      return [
        { text: "All 33 vibecode-anything v0.5.0 CLI subcommands (plus --version | -v):", tone: "cyan" },
        { text: "  Core (21): init · discover · lock · ingest · record · compare · verify · run · report · mock · merge · watch · status · diff · diagnose · flake · lint · doctor · mcp · setup · help", tone: "default" },
        { text: "  Exporters (12): export-tests · export-openapi · export-http · export-client · export-har · export-graphql · export-mcp · export-schema · export-load · export-docs · export-ci · export-server", tone: "emerald" },
        { text: "  v0.5.0 Flags: --version/-v · --domain test | android · --device <serial> · --no-default-probes · --config <path> · setup --update", tone: "amber" },
      ];
    }

    if (normalized.startsWith("vibecode init")) {
      return [
        { text: "[init] Bootstrapping .vibecode/contract.json (v0.1 compatible starter)...", tone: "cyan" },
        { text: `  + Domain: ${scenario.shortLabel} (${scenario.targetName})`, tone: "emerald" },
        { text: "  + Next: run 'vibecode ingest --force' or 'vibecode lock --strict'", tone: "default" },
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
      if (normalized.includes("--from-tests")) {
        return [
          { text: "[ingest] vibecode-anything import-tests [OK] (pure O(N) static tokenizer, 0 test files executed)", tone: "cyan" },
          { text: "  + Frameworks detected: supertest, pytest (supports node-test, jest, vitest, supertest, pytest)", tone: "emerald" },
          { text: "  + Invariants: 5 imported (3 visible in .vibecode/contract.json, 2 vault holdouts in ~/.vibecode-vault/)", tone: "emerald" },
          { text: "  + Secret scrubber: Bearer tokens & x-api-key headers redacted to [REDACTED]", tone: "amber" },
          { text: normalized.includes("--fs-diff") ? "  + --fs-diff enabled: os.tmpdir() takeFsSnapshot/diffFsSnapshots armed for CLI probes" : "  + Tip: add --fs-diff for os.tmpdir() sandbox filesystem side-effect capture", tone: "default" },
          { text: "Ingest complete (exit 0).", tone: "emerald" },
        ];
      }
      if (normalized.includes("--fs-diff")) {
        return [
          { text: `[ingest] Probing ${scenario.targetName} inside os.tmpdir() --fs-diff sandbox (TZ=UTC, LC_ALL=C)...`, tone: "cyan" },
          { text: "  + takeFsSnapshot / diffFsSnapshots: captured created/modified/deleted FsEffectEntry[] (SHA-256 + byte size)", tone: "emerald" },
          { text: "  + Wrote .vibecode/contract.json with expected.fsEffects (sandbox deleted in finally)", tone: "emerald" },
          { text: "Ingest complete (exit 0).", tone: "emerald" },
        ];
      }
      if (normalized.includes("--domain test")) {
        return [
          { text: "[ingest] Domain=test (lightweight test-runner, 0 default CLI probes)...", tone: "cyan" },
          { text: "  + Executed argv [\"node\", \"--test\"] once via .vibecode/config.json", tone: "emerald" },
          { text: "  + Extracted deterministic pass/fail summary (volatile duration_ms stripped)", tone: "emerald" },
          { text: "Ingest complete (exit 0).", tone: "emerald" },
        ];
      }
      if (normalized.includes("--domain android")) {
        return [
          { text: "[ingest] Domain=android · resolving ADB device (--device emulator-5554)...", tone: "cyan" },
          { text: "  + Verified pm path, am start, pidof, & AndroidRuntime:E logcat clean", tone: "emerald" },
          { text: "  + Captured uiautomator XML hierarchy + Windows-safe screencap PNG", tone: "emerald" },
          { text: "  + Compiled android_app [hard] + android_visual [soft] into contract.json", tone: "emerald" },
        ];
      }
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
      if (normalized.includes("--affected")) {
        return [
          { text: "[verify --affected] Building bounded reverse-import graph (<=1500 files) + git diff...", tone: "cyan" },
          { text: "  + Changed: src/lib/price.mjs -> transitive importer: src/routes/orders.mjs", tone: "default" },
          { text: "  + Impact analysis: 1/3 invariants selected (66.7% reduction; 2 skipped, docsOnly=false)", tone: "emerald" },
          { text: "  + Fail-closed guard: global_config / shared_hub / contract_changed falls back to full 3/3 run", tone: "amber" },
          { text: "Verify --affected PASS (exit 0).", tone: "emerald" },
        ];
      }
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
      const fmtMatch = normalized.match(/--format\s+([a-z0-9-]+)/);
      const portMatch = normalized.match(/--port\s+(\d+)/);
      const strictMode = normalized.includes("--strict");
      const fmt = fmtMatch?.[1];
      const port = portMatch?.[1] ?? "4010";
      const summaryMap: Record<string, string> = {
        "export-tests": "Generated standalone zero-dep regression suite (node-test / vitest / pytest / shell / playwright)",
        "export-openapi": "Compiled visible HTTP invariants -> OpenAPI 3.0.3 YAML/JSON (secrets & holdouts stripped)",
        "export-http": "Exported visible HTTP probes -> .http, Copy-as-cURL, or Postman v2.1 collection",
        "export-client": `Compiled zero-dep typed API client (${fmt ?? "ts-fetch"} | python | go) with ApiClientError drift checks`,
        "export-har": "Exported visible HTTP & web route invariants -> W3C HAR 1.2 archive (lossless ingest roundtrip)",
        "export-graphql": `Compiled GraphQL ${fmt ?? "sdl"} (sdl | introspection) lossless roundtrip schema`,
        "export-mcp": `Generated standalone zero-dep runnable stdio JSON-RPC 2.0 MCP server (${fmt ?? "node-mjs"} | ts, 0 shell:true)`,
        "export-schema": `Compiled ${fmt ?? "zod"} validators (zod | json-schema | typescript)${strictMode ? " [--strict: rejects extra keys & __proto__]" : ""}`,
        "export-load": `Generated zero-secret ${fmt ?? "k6"} load suite (k6 | artillery | node-bench)${strictMode ? " [--strict threshold & schema checks]" : ""}`,
        "export-docs": `Generated ${fmt ?? "markdown"} contract docs (markdown | html | llms-txt, zero-CDN, XSS-escaped)${strictMode ? " [--strict]" : ""}`,
        "export-ci": `Generated ${fmt ?? "github-actions"} CI pipeline (github-actions | gitlab-ci | makefile)${strictMode ? " [--strict]" : ""}`,
        "export-server": `Generated runnable ${fmt ?? "node-http"} server scaffold on 127.0.0.1:${port}${strictMode ? " [--strict validation]" : ""}`,
      };
      return [
        { text: `[${sub}] Reading .vibecode/contract.json (visible invariants only)...`, tone: "cyan" },
        { text: `  + ${summaryMap[sub] ?? "Exported deterministic artifact from visible contract invariants"}`, tone: "emerald" },
        { text: "  + Redaction: ~/.vibecode-vault/ holdouts & auth headers strictly excluded", tone: "amber" },
        { text: "Export complete (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode diagnose")) {
      return [
        { text: "[diagnose] Root-cause failure triage on .vibecode/last-report.json...", tone: "cyan" },
        { text: "  + Spatial 3x3 heatmap: [NW 0.0% | N 18.4% | NE 2.1%] (top-band shift +18px)", tone: "amber" },
        { text: "  + Bbox shift vector: <nav> missing; main card grid dy=+18px", tone: "rose" },
        { text: "  + Compact repairBrief emitted (vault holdouts strictly redacted)", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode flake")) {
      return [
        { text: "[flake] Running 3 uncached sequential verification passes (--runs 3)...", tone: "cyan" },
        { text: "  [pass 1/3] hard=14/14  [pass 2/3] hard=13/14  [pass 3/3] hard=14/14", tone: "amber" },
        { text: "  ! Flaky invariant: inv-api-timestamp (1/3 failures)", tone: "rose" },
        { text: "  + Suggested expected.normalize: [\"timestamps\", \"uuids\"]", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode setup")) {
      return [
        { text: "[setup] Scanning project & global MCP + SKILL.md registrations...", tone: "cyan" },
        { text: "  + Refreshed claude-code (.mcp.json) & antigravity (SKILL.md -> v0.5.0)", tone: "emerald" },
        { text: normalized.includes("--dry-run") ? "Dry-run complete: 0 disk mutations." : "Setup update complete (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode doctor")) {
      return [
        { text: "vibecode-anything doctor — Environment Health Check (v0.5.0)", tone: "cyan" },
        { text: "  [OK] Node.js runtime >= 20.0.0 (0 runtime dependencies)", tone: "emerald" },
        { text: "  [OK] Pure-Node PNG / SSIM / XY-cut layout engine ready", tone: "emerald" },
        { text: "  [OK] Built-in OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Bruno, Insomnia, cURL, .http, Test & ADB parsers", tone: "emerald" },
        { text: "  [OK] Stdio JSON-RPC 2.0 MCP server registered (11 tools, 4 resources, 2 prompts)", tone: "emerald" },
        { text: "  [OK] SKILL.md version matches v0.5.0 (no drift; refresh via setup --update)", tone: "emerald" },
        { text: "  [OPT] Playwright / sharp / ffmpeg / adb degrade cleanly if absent", tone: "amber" },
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

    if (normalized.startsWith("vibecode run")) {
      return [
        { text: `[run] Launching Goldfish fresh-context rebuild loop for ${scenario.targetName}...`, tone: "cyan" },
        { text: "  [iter 1/5] slice=core  hard=11/13  -> spawning fresh context (340-token diff)", tone: "amber" },
        { text: "  [iter 2/5] slice=core  hard=13/13  -> PASS (0 CONTRACT_TAMPERED)", tone: "emerald" },
        { text: "  + Vault holdouts verified live (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode watch")) {
      return [
        { text: "[watch] Monitoring workspace files (--smart reverse-import filter, 300ms default debounce)...", tone: "cyan" },
        { text: "  + run #1 [initial] PASS 3/3 (baseline snapshot cached)", tone: "emerald" },
        { text: "  ! run #2 [change: src/routes/users.mjs] FAIL 2/3 smart=1/3 -newlyBroken=inv-users", tone: "rose" },
        { text: "  + run #3 [change: README.md] PASS 3/3 smart=1/3 +newlyFixed=inv-users (re-verified previousFailedIds)", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode record")) {
      return [
        { text: "[record] Loopback HTTP/WebSocket recording proxy active (127.0.0.1, secret headers scrubbed)...", tone: "cyan" },
        { text: "  + Captured 6 HTTP exchanges + 4 WebSocket frames (--upstream forwarded)", tone: "emerald" },
        { text: "  + Synthesized .vibecode/contract.json + .vibecode/SPEC.md + sealed holdouts (exit 0).", tone: "emerald" },
      ];
    }

    if (normalized.startsWith("vibecode compare")) {
      const score = bugActive ? scenario.buggyScore : scenario.cleanScore;
      return [
        { text: `[compare] Zero-residue live differential check (--ref vs --target) for ${scenario.targetName}...`, tone: "cyan" },
        {
          text: bugActive
            ? `  ! FAIL (exit 1) — Hard ${score.hard[0]}/${score.hard[1]} · pass --save to persist .vibecode/ artifacts`
            : `  + PASS (exit 0) — Hard ${score.hard[0]}/${score.hard[1]} · zero .vibecode/ residue left on disk`,
          tone: bugActive ? "rose" : "emerald",
        },
      ];
    }

    if (normalized.startsWith("vibecode mcp")) {
      return [
        { text: "[mcp] Stdio JSON-RPC 2.0 server ready (zero stdout log noise)", tone: "cyan" },
        { text: "  + 11 tools: vibecode_discover, lock, ingest, verify, status, diff, doctor, diagnose, flake, report, compare", tone: "emerald" },
        { text: "  + 4 resources (vibecode://contract, spec, last-report, report) · 2 prompts", tone: "default" },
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
      data-testid="terminal-section"
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-20 sm:py-28"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <h2 className="text-3xl font-bold tracking-[-0.03em] text-slate-50 sm:text-4xl">
              Interactive CLI Sandbox
            </h2>
            <p className="mt-4 text-base leading-relaxed text-slate-300">
              Test any of the 33 CLI subcommands right here. The emulator shares live state with the
              playground above—toggle a bug there and run{" "}
              <code className="font-mono text-cyan-300">vibecode verify</code>,{" "}
              <code className="font-mono text-cyan-300">vibecode diagnose</code>,{" "}
              <code className="font-mono text-cyan-300">vibecode flake</code>, or any{" "}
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
                aria-live="polite"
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
                className="flex items-center gap-2 border-t border-slate-800/90 bg-[#070B12] px-4 py-3 transition-[border-color,box-shadow] focus-within:border-cyan-400/60 focus-within:ring-1 focus-within:ring-cyan-400/40"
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
                  className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-400 focus-visible:outline-none sm:text-sm"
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
