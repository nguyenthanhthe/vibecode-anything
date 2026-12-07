import { useState } from "react";
import { Check, Copy, ExternalLink, Lock, ShieldAlert, Terminal, Cpu, Globe } from "lucide-react";
import {
  CLI_VERBS,
  MCP_TOOLS,
  OSS_DEMOS,
  SLIMDOWN_METRICS,
  type DemoDomain,
} from "./data/demos";

const REPO_URL = "https://github.com/nguyenthanhthe/vibecode-anything";
const DOMAINS: ReadonlyArray<"All" | DemoDomain> = ["All", "CLI", "MCP", "API", "Stream", "Web UI"];

const PASS_JSON =
  '{"schemaVersion":"0.2.0","timestamp":"2026-12-07T08:25:05Z","passed":22,"total":22,"parity":1,"compositeScore":1,"hard":{"passed":22,"failed":0,"skipped":0,"evaluated":22,"total":22,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}';

const CHEAT_OUTPUT = `exit=1 · gate.status="fail" · antiCheat.status="suspected"
STUB_CONSTANT_OUTPUT: 3 distinct web_route probes returned identical candidate output (inv-web-route)
Holdouts sealed in ~/.vibecode-vault/<sha256-16>/holdouts.json:
  - inv-web-holdout-1  metrics: { "redacted": true }
  - inv-web-holdout-404 metrics: { "redacted": true }`;

export function App() {
  const [filter, setFilter] = useState<"All" | DemoDomain>("All");
  const [outputView, setOutputView] = useState<"pass" | "cheat">("pass");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const visibleDemos =
    filter === "All" ? OSS_DEMOS : OSS_DEMOS.filter((d) => d.domain === filter);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
  };

  return (
    <div className="min-h-screen bg-[#05070B] text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-[#05070B]/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
            <span className="font-mono text-sm font-semibold tracking-tight text-slate-100">
              vibecode-anything
            </span>
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-xs text-emerald-300">
              v0.6.0
            </span>
          </div>
          <nav className="hidden items-center gap-6 text-sm text-slate-300 md:flex">
            <a href="#loop" className="hover:text-white">Loop</a>
            <a href="#demos" className="hover:text-white">12 OSS Demos</a>
            <a href="#slimdown" className="hover:text-white">Slimdown</a>
            <a href="#mcp" className="hover:text-white">CLI &amp; MCP</a>
          </nav>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-100 hover:border-emerald-400/60"
          >
            GitHub <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 pb-24 pt-16">
        <section className="max-w-3xl">
          <div className="mb-5 flex flex-wrap gap-2 font-mono text-xs">
            <span className="rounded-full border border-slate-800 bg-[#0A0F18] px-3 py-1 text-emerald-400">
              0 runtime deps
            </span>
            <span className="rounded-full border border-slate-800 bg-[#0A0F18] px-3 py-1 text-cyan-300">
              24/24 real OSS demo runs
            </span>
            <span className="rounded-full border border-slate-800 bg-[#0A0F18] px-3 py-1 text-slate-300">
              built-in CDP · Node &ge;20
            </span>
          </div>
          <h1 className="text-4xl font-bold tracking-tight text-white sm:text-5xl">
            Stop letting AI coding agents grade their own homework.
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-slate-300">
            Universal, zero-dependency, agent-first differential verification gate for{" "}
            <span className="text-white">CLI, MCP, HTTP/SSE/WebSocket API, and Web UI</span>{" "}
            rebuilds across any language. Seal hidden holdouts outside the repo in{" "}
            <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-sm text-emerald-300">
              ~/.vibecode-vault/
            </code>{" "}
            and reject stubs, overfitting, and contract tampering automatically.
          </p>

          <div className="mt-7 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => copyText("install", "npm install -g vibecode-anything && vibecode-anything setup")}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 font-mono text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
            >
              <Terminal className="h-4 w-4" />
              npx vibecode-anything setup
              {copiedKey === "install" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            </button>
            <a
              href={`${REPO_URL}/blob/main/demos/README.md`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-[#0A0F18] px-4 py-2.5 text-sm font-medium text-slate-100 hover:border-cyan-400/60"
            >
              Browse 12 OSS Demos <ExternalLink className="h-4 w-4" />
            </a>
          </div>
        </section>

        <section className="mt-14 grid gap-4 md:grid-cols-3">
          <div className="rounded-xl border border-slate-800 bg-[#0A0F18] p-5">
            <Lock className="h-5 w-5 text-emerald-400" />
            <h2 className="mt-3 text-base font-semibold text-white">External Holdout Vault</h2>
            <p className="mt-1.5 text-sm text-slate-400">
              Hidden probes live outside the workspace in <code>~/.vibecode-vault/</code> with opaque
              IDs (<code>inv-har-holdout-N</code>, <code>inv-web-holdout-N</code>) and{" "}
              <code>metrics: &#123; redacted: true &#125;</code> on both passes and failures.
            </p>
          </div>
          <div className="rounded-xl border border-slate-800 bg-[#0A0F18] p-5">
            <ShieldAlert className="h-5 w-5 text-rose-400" />
            <h2 className="mt-3 text-base font-semibold text-white">Automatic Anti-Cheat</h2>
            <p className="mt-1.5 text-sm text-slate-400">
              Catches <code>STUB_CONSTANT_OUTPUT</code> (listing colliding visible probe IDs only),{" "}
              <code>HOLDOUT_OVERFIT_SUSPECTED</code>, and SHA-256 contract tampering via{" "}
              <code>lock --check</code>.
            </p>
          </div>
          <div className="rounded-xl border border-slate-800 bg-[#0A0F18] p-5">
            <Globe className="h-5 w-5 text-cyan-400" />
            <h2 className="mt-3 text-base font-semibold text-white">Built-In Zero-Dep CDP</h2>
            <p className="mt-1.5 text-sm text-slate-400">
              Drives local Chrome or Edge over WebSocket CDP with per-run singleton{" "}
              <code>browserPool</code> reuse — no Playwright required. Fails closed (exit 2) if no
              browser is present.
            </p>
          </div>
        </section>

        <section id="loop" className="mt-20">
          <h2 className="text-2xl font-bold text-white">4-Step Agent-First Loop</h2>
          <pre className="mt-4 overflow-x-auto rounded-xl border border-slate-800 bg-[#080C14] p-5 font-mono text-xs leading-relaxed text-slate-200 sm:text-sm">
{`# 1. Connect coding agent (MCP + 44-line SKILL.md)
vibecode-anything setup --clients auto --scope project

# 2. Snapshot, lock, or record live reference -> .vibecode/contract.json + ~/.vibecode-vault/
vibecode-anything ingest --domain cli --source "python3 -m tabulate" --fs-diff --force
vibecode-anything lock   --domain mcp --source "node ref-mcp.js" --holdout-probes holdout-probes.json --force
vibecode-anything record --upstream http://127.0.0.1:3000 --max-requests 20

# 3. Verify or live A/B compare candidate rebuild (341 B compact JSON on pass)
vibecode-anything verify  --target "node ./target/cli.mjs" --concurrency 4
vibecode-anything compare --domain api --ref http://127.0.0.1:3000 --target http://127.0.0.1:4000

# 4. Run autonomous fresh-context loop or triage failures
vibecode-anything run      --target "node ./target/cli.mjs" --agent claude --max-iterations 5 --cache
vibecode-anything diagnose --brief`}
          </pre>

          <div className="mt-5 rounded-xl border border-slate-800 bg-[#0A0F18] p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setOutputView("pass")}
                  className={`rounded-md px-3 py-1 font-mono text-xs ${
                    outputView === "pass"
                      ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Pass stdout (341 B)
                </button>
                <button
                  type="button"
                  onClick={() => setOutputView("cheat")}
                  className={`rounded-md px-3 py-1 font-mono text-xs ${
                    outputView === "cheat"
                      ? "bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/40"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Anti-cheat catch (exit 1)
                </button>
              </div>
              <span className="font-mono text-xs text-slate-500">
                Full log: .vibecode/last-report.json
              </span>
            </div>
            <pre className="mt-3 overflow-x-auto rounded-lg bg-[#05070B] p-3.5 font-mono text-xs text-slate-200">
              {outputView === "pass" ? PASS_JSON : CHEAT_OUTPUT}
            </pre>
          </div>
        </section>

        <section id="demos" className="mt-20">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold text-white">
                12 Real Open-Source Demos (24/24 Pass)
              </h2>
              <p className="mt-1 text-sm text-slate-400">
                Every demo clones its pinned upstream commit, verifies a zero-dependency rewrite,
                and proves anti-cheat rejection under <code>--cheat</code>.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {DOMAINS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setFilter(d)}
                  className={`rounded-md px-2.5 py-1 font-mono text-xs transition ${
                    filter === d
                      ? "bg-emerald-500 text-slate-950 font-semibold"
                      : "border border-slate-800 bg-[#0A0F18] text-slate-300 hover:border-slate-600"
                  }`}
                >
                  {d}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 overflow-x-auto rounded-xl border border-slate-800 bg-[#0A0F18]">
            <table className="w-full border-collapse text-left text-xs sm:text-sm">
              <thead className="border-b border-slate-800 bg-[#080C14] font-mono text-xs text-slate-400">
                <tr>
                  <th className="px-4 py-3">Domain</th>
                  <th className="px-4 py-3">Upstream (SHA)</th>
                  <th className="px-4 py-3">Rewrite (0 deps)</th>
                  <th className="px-4 py-3">Parity</th>
                  <th className="px-4 py-3">Verify / Stdout</th>
                  <th className="px-4 py-3">--cheat Catch</th>
                  <th className="px-4 py-3">Repro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {visibleDemos.map((demo) => {
                  const cmd = `node demos/${demo.slug}/reproduce.mjs`;
                  return (
                    <tr key={demo.slug} className="hover:bg-slate-900/40">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-cyan-300">
                        {demo.domain}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <a
                          href={demo.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-slate-100 hover:text-emerald-300"
                        >
                          {demo.repo}
                        </a>{" "}
                        <span className="font-mono text-xs text-slate-500">
                          ({demo.license} · {demo.sha})
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-300">{demo.rewrite}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold text-emerald-400">
                        {demo.parity}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-300">
                        {demo.verifyMs} / {demo.stdoutBytes}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-300">{demo.cheatCatch}</td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <button
                          type="button"
                          onClick={() => copyText(demo.slug, cmd)}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200 hover:border-emerald-400/60"
                          title={cmd}
                        >
                          {copiedKey === demo.slug ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-400" /> Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" /> Copy
                            </>
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section id="slimdown" className="mt-20">
          <h2 className="text-2xl font-bold text-white">Agent-First Slimdown (v0.6.0)</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {SLIMDOWN_METRICS.map((m) => (
              <div key={m.label} className="rounded-xl border border-slate-800 bg-[#0A0F18] p-4">
                <div className="text-xs font-medium text-slate-400">{m.label}</div>
                <div className="mt-1.5 flex items-baseline gap-2 font-mono">
                  <span className="text-sm text-slate-500 line-through">{m.before}</span>
                  <span className="text-xl font-bold text-emerald-400">{m.after}</span>
                </div>
                <div className="mt-1 text-xs text-slate-400">{m.note}</div>
              </div>
            ))}
          </div>
        </section>

        <section id="mcp" className="mt-20 grid gap-8 lg:grid-cols-2">
          <div>
            <h2 className="flex items-center gap-2 text-xl font-bold text-white">
              <Terminal className="h-5 w-5 text-emerald-400" /> 9 Core CLI Verbs
            </h2>
            <div className="mt-4 divide-y divide-slate-800 rounded-xl border border-slate-800 bg-[#0A0F18]">
              {CLI_VERBS.map((v) => (
                <div key={v.verb} className="flex gap-3 px-4 py-3 text-sm">
                  <code className="w-24 shrink-0 font-mono font-semibold text-emerald-300">
                    {v.verb}
                  </code>
                  <span className="text-slate-300">{v.summary}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <h2 className="flex items-center gap-2 text-xl font-bold text-white">
              <Cpu className="h-5 w-5 text-cyan-400" /> 6 Annotated MCP Tools
            </h2>
            <div className="mt-4 divide-y divide-slate-800 rounded-xl border border-slate-800 bg-[#0A0F18]">
              {MCP_TOOLS.map((t) => (
                <div key={t.name} className="flex flex-col gap-1 px-4 py-3 text-sm">
                  <div className="flex items-center gap-2">
                    <code className="font-mono font-semibold text-cyan-300">{t.name}</code>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                      {t.hint}
                    </span>
                  </div>
                  <span className="text-slate-300">{t.summary}</span>
                </div>
              ))}
            </div>
            <p className="mt-3 font-mono text-xs text-slate-400">
              Resources: vibecode://contract · vibecode://spec · vibecode://last-report
            </p>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-800/80 py-8 text-center text-xs text-slate-400">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5">
          <span className="font-mono">
            vibecode-anything <span className="text-emerald-400">v0.6.0</span> · MIT License · 0 runtime deps
          </span>
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="hover:text-white">
            github.com/nguyenthanhthe/vibecode-anything
          </a>
        </div>
      </footer>
    </div>
  );
}
