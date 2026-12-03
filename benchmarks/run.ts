#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ingest } from "../dist/ingestors/index.js";
import { verifyContract } from "../dist/oracles/index.js";
import { makeDefaultContract, VALID_DOMAINS } from "../dist/core/schema.js";
import { runCommand, splitCommand } from "../dist/core/exec.js";
import { encodePng, readImageDimensions } from "../dist/core/png.js";
import { decodeImage } from "../dist/core/visual.js";
import type { ContractV02, IngestResult, OracleContext, ParityReport, RgbaImage } from "../dist/core/types.js";

import * as task01 from "./tasks/01-cli-csv-tool/task.ts";
import * as task02 from "./tasks/02-web-kanban-mini/task.ts";
import { renderFrame as renderPricingCard } from "./tasks/03-image-pricing-card/render.ts";
import { render as renderWizardFrames } from "./tasks/04-video-modal-wizard/render.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(HERE, "tasks");

type Rgb = [number, number, number];

interface PricingCardOptions {
  accents: Rgb[];
  cardBg: Rgb;
  pageBg: Rgb;
  columns?: number;
  headerH?: number;
  cardY?: number;
  cardH?: number;
  cardW?: number;
  gap?: number;
  cardXOffset?: number;
}

interface TasksApiOptions {
  wrongFieldType?: boolean;
  ignoreQueryFilter?: boolean;
  dropVersion?: boolean;
}

interface BannerOverlayOptions {
  x0?: number;
  y0?: number;
  w?: number;
  h?: number;
  color?: Rgb;
}

interface CoverageRecord {
  task: string;
  domain: string;
  ingestMs: number;
  verifyMs: number;
  invariants: number;
  hard: number;
  soft: number;
  cleanGate: string;
  cleanHardParity: number;
}

interface MutationRecord {
  domain: string;
  bugId: string;
  description: string;
  baselineCaught: boolean;
  oracleCaught: boolean;
  gateStatus: string;
  sampleDiff: string;
}

function makeContractFromIngest(name: string, source: string, result: IngestResult): ContractV02 {
  const contract = makeDefaultContract({ name, domain: result.domain, source });
  const invDomains = result.invariants.map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
  contract.target.domains = [...new Set([result.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))];
  contract.target.sources = result.sources;
  contract.artifacts = result.artifacts;
  contract.invariants = result.invariants;
  return contract;
}

function makeCtx(workDir: string, contract: ContractV02, target: string, strict = false): OracleContext {
  return {
    target,
    cwd: workDir,
    contract,
    artifactsDir: path.join(workDir, ".vibecode", "artifacts"),
    cacheDir: path.join(workDir, ".vibecode", "cache"),
    strict,
    invariantIds: [],
    runtimeCache: {}
  };
}

function startEphemeralServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a TCP address");
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

function summarizeFailure(report: ParityReport): string {
  const failing = report.results.filter((r) => r.status === "fail" || r.status === "error");
  if (failing.length === 0) return "none";
  const first = failing[0];
  const msg = first.failures?.[0] || first.reason || first.status;
  return `[${first.id}] ${msg}`;
}

/* ------------------------------------------------------------------ *
 * Naive baseline smoke checks (no differential contract / oracle)
 * ------------------------------------------------------------------ */

function naiveCliCheck(targetCmd: string, cwd: string): boolean {
  const [bin, ...base] = splitCommand(targetCmd);
  const csv = "id,status,amount\n1,done,5\n2,todo,10\n3,done,15\n";
  const r1 = runCommand(bin, [...base, "filter", "--column", "status", "--equals", "done"], { stdin: csv, cwd });
  const r2 = runCommand(bin, [...base, "stats", "--column", "amount"], { stdin: csv, cwd });
  const r3 = runCommand(bin, [...base, "json"], { stdin: csv, cwd });
  let r2Json = false;
  let r3Json = false;
  try { JSON.parse(r2.stdout); r2Json = true; } catch { /* ignore */ }
  try { JSON.parse(r3.stdout); r3Json = true; } catch { /* ignore */ }
  return r1.exitCode === 0 && r1.stdout.trim().length > 0 && r2.exitCode === 0 && r2Json && r3.exitCode === 0 && r3Json;
}

async function naiveWebCheck(baseUrl: string): Promise<boolean> {
  for (const route of ["/", "/board"]) {
    const res = await fetch(`${baseUrl}${route}`);
    const body = await res.text();
    if (res.status !== 200 || body.trim().length === 0) return false;
  }
  return true;
}

async function naiveImageCheck(imgPath: string, expectedW: number, expectedH: number): Promise<boolean> {
  if (!fs.existsSync(imgPath)) return false;
  const dims = readImageDimensions(fs.readFileSync(imgPath));
  if (!dims || dims.width !== expectedW || dims.height !== expectedH) return false;
  const img = await decodeImage(imgPath);
  const r0 = img.data[0], g0 = img.data[1], b0 = img.data[2], a0 = img.data[3];
  for (let i = 4; i < img.data.length; i += 4) {
    if (img.data[i] !== r0 || img.data[i + 1] !== g0 || img.data[i + 2] !== b0 || img.data[i + 3] !== a0) return true;
  }
  return false;
}

async function naiveVideoCheck(framesDir: string, expectedCount: number, expectedW: number, expectedH: number): Promise<boolean> {
  if (!fs.existsSync(framesDir)) return false;
  const files = fs.readdirSync(framesDir).filter((f) => f.endsWith(".png")).sort();
  if (files.length !== expectedCount) return false;
  for (const f of files) {
    const ok = await naiveImageCheck(path.join(framesDir, f), expectedW, expectedH);
    if (!ok) return false;
  }
  return true;
}

async function naiveApiCheck(baseUrl: string): Promise<boolean> {
  for (const p of ["/health", "/api/tasks", "/api/tasks?status=done"]) {
    const res = await fetch(`${baseUrl}${p}`);
    if (res.status !== 200) return false;
    try {
      const body = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Image & video mutation builders (pure Node, deterministic)
 * ------------------------------------------------------------------ */

function paintPricingCard({
  accents,
  cardBg,
  pageBg,
  columns = 3,
  headerH = 96,
  cardY = 150,
  cardH = 470,
  cardW = 250,
  gap = 35,
  cardXOffset = 0
}: PricingCardOptions): RgbaImage {
  const W = 900;
  const H = 700;
  const data = new Uint8Array(W * H * 4);
  const fill = (x0: number, y0: number, w: number, h: number, [r, g, b, a = 255]: [number, number, number, number?]): void => {
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(W, Math.floor(x0 + w));
    const ye = Math.min(H, Math.floor(y0 + h));
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const i = (y * W + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
      }
    }
  };

  fill(0, 0, W, H, pageBg);
  fill(0, 0, W, headerH, [30, 41, 59]);
  fill(48, 34, 280, 16, [148, 163, 184]);
  fill(48, 60, 460, 10, [100, 116, 139]);

  const startX = (W - (cardW * 3 + gap * 2)) / 2 + cardXOffset;
  for (let index = 0; index < columns; index++) {
    const accent = accents[index % accents.length];
    const x = startX + index * (cardW + gap);
    const y = cardY;
    const h = cardH;
    fill(x, y, cardW, h, [226, 232, 240]);
    fill(x + 2, y + 2, cardW - 4, h - 4, cardBg);
    fill(x + 2, y + 2, cardW - 4, 8, accent);
    fill(x + 24, y + 34, 110, 12, [100, 116, 139]);
    fill(x + 24, y + 62, 160, 26, [15, 23, 42]);
    fill(x + 24, y + 100, Math.min(200, cardW - 48), 8, [203, 213, 225]);
    for (let row = 0; row < 5; row++) {
      const lineW = Math.min(row % 2 === 0 ? 180 : 150, cardW - 48);
      fill(x + 24, y + 150 + row * 34, lineW, 10, [203, 213, 225]);
      fill(x + 24, y + 148 + row * 34, 12, 12, accent);
    }
    fill(x + 24, y + h - 92, cardW - 48, 44, accent);
    fill(x + 74, y + h - 74, Math.min(100, cardW - 96), 10, cardBg);
  }

  fill(0, H - 46, W, 46, [241, 245, 249]);
  fill(48, H - 30, 240, 10, [148, 163, 184]);
  return { width: W, height: H, data };
}

function washOutImage(img: RgbaImage, mix = 0.65, neutral = 225): RgbaImage {
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = Math.round(img.data[i] * (1 - mix) + neutral * mix);
    out[i + 1] = Math.round(img.data[i + 1] * (1 - mix) + neutral * mix);
    out[i + 2] = Math.round(img.data[i + 2] * (1 - mix) + neutral * mix);
    out[i + 3] = img.data[i + 3];
  }
  return { width: img.width, height: img.height, data: out };
}

function paintBannerOverlay(img: RgbaImage, { x0 = 0, y0 = 354, w = 640, h = 46, color = [220, 38, 38] }: BannerOverlayOptions = {}): RgbaImage {
  const out = new Uint8Array(img.data);
  const xs = Math.max(0, Math.floor(x0));
  const ys = Math.max(0, Math.floor(y0));
  const xe = Math.min(img.width, Math.floor(x0 + w));
  const ye = Math.min(img.height, Math.floor(y0 + h));
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * img.width + x) * 4;
      out[i] = color[0];
      out[i + 1] = color[1];
      out[i + 2] = color[2];
      out[i + 3] = 255;
    }
  }
  return { width: img.width, height: img.height, data: out };
}

function makeTasksApiHandler({ wrongFieldType = false, ignoreQueryFilter = false, dropVersion = false }: TasksApiOptions = {}): http.RequestListener {
  const fixture = [
    { id: 1, title: "Write spec", status: "todo", priority: 2 },
    { id: 2, title: "Sketch layout", status: "doing", priority: 1 },
    { id: 3, title: "Ship v0", status: "done", priority: 1 }
  ];
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const sendJson = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(body);
    };
    if (req.method === "GET" && u.pathname === "/health") {
      sendJson(200, { ok: true, service: "tasks-api", ...(dropVersion ? {} : { version: "1.2.0" }) });
      return;
    }
    if (req.method === "GET" && u.pathname === "/api/tasks") {
      const statusFilter = u.searchParams.get("status");
      const items = !ignoreQueryFilter && statusFilter ? fixture.filter((t) => t.status === statusFilter) : fixture;
      sendJson(200, {
        count: wrongFieldType ? String(items.length) : items.length,
        items
      });
      return;
    }
    sendJson(404, { error: "not found" });
  };
}

function darkenFrame(img: RgbaImage, factor = 0.4): RgbaImage {
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = Math.round(img.data[i] * factor);
    out[i + 1] = Math.round(img.data[i + 1] * factor);
    out[i + 2] = Math.round(img.data[i + 2] * factor);
    out[i + 3] = img.data[i + 3];
  }
  return { width: img.width, height: img.height, data: out };
}

/* ------------------------------------------------------------------ *
 * Main benchmark execution
 * ------------------------------------------------------------------ */

async function runBenchmarks(): Promise<void> {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bench-"));
  const quote = (s: string): string => `"${s}"`;

  try {
    const coverage: CoverageRecord[] = [];
    const mutations: MutationRecord[] = [];

    /* ---- 1. CLI (01-cli-csv-tool) ---- */
    {
      const workDir = path.join(rootTmp, "cli");
      fs.mkdirSync(workDir, { recursive: true });
      const refPath = path.join(TASKS_DIR, "01-cli-csv-tool", "reference.ts");
      const refTarget = `${quote(process.execPath)} ${quote(refPath)}`;

      const t0 = performance.now();
      const ing = await ingest({ ...task01.ingestOptions(), cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("01-cli-csv-tool", refTarget, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refTarget, false));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "01-cli-csv-tool",
        domain: "cli",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const refSrc = fs.readFileSync(refPath, "utf8").replace(/\r\n/g, "\n");
      const cliMutants: Array<{ bugId: string; description: string; patch: (source: string) => string }> = [
        {
          bugId: "cli-filter-drops-row",
          description: "filter drops last matching row (exits 0)",
          patch: (s) => s.replace(
            'const kept = rows.filter((row) => row[column] === equals);',
            'const kept = rows.filter((row) => row[column] === equals).slice(0, -1);'
          )
        },
        {
          bugId: "cli-stats-off-by-one-mean",
          description: "stats JSON reports mean + 1 (exits 0, valid schema)",
          patch: (s) => s.replace(
            'mean: Number((sum / numbers.length).toFixed(4))',
            'mean: Number((sum / numbers.length + 1).toFixed(4))'
          )
        },
        {
          bugId: "cli-json-empty-stdin-exit0",
          description: "json on empty stdin returns [] + exit 0 instead of exit 2",
          patch: (s) => s.replace(
            'if (!stdin.trim()) {\n    process.stderr.write("json: expected CSV on stdin\\n");\n    process.exit(2);\n  }',
            'if (!stdin.trim()) { process.stdout.write("[]\\n"); process.exit(0); }'
          )
        },
        {
          bugId: "cli-renamed-stats-key",
          description: "stats JSON renames count key to total (exits 0, valid JSON)",
          patch: (s) => s.replace("count: numbers.length,", "total: numbers.length,")
        },
        {
          bugId: "cli-unknown-flag-exit0",
          description: "unknown flag exits 0 instead of non-zero",
          patch: (s) => s.replace(
            'process.stderr.write(`csv-tool: unknown command "${command}"\\n`);\nprocess.exit(1);',
            'process.stderr.write(`csv-tool: unknown command "${command}"\\n`);\nprocess.exit(0);'
          )
        }
      ];

      for (const m of cliMutants) {
        const patched = m.patch(refSrc);
        if (patched === refSrc) throw new Error(`CLI mutant patch had no effect: ${m.bugId}`);
        const mutFile = path.join(workDir, `${m.bugId}.ts`);
        fs.writeFileSync(mutFile, patched, "utf8");
        const mutTarget = `${quote(process.execPath)} ${quote(mutFile)}`;
        const baselinePassed = naiveCliCheck(mutTarget, workDir);
        const report = await verifyContract(contract, makeCtx(workDir, contract, mutTarget, false));
        mutations.push({
          domain: "cli",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 2. Web (02-web-kanban-mini) ---- */
    {
      const workDir = path.join(rootTmp, "web");
      fs.mkdirSync(workDir, { recursive: true });
      await task02.withReference({}, async ({ url }) => {
        const t0 = performance.now();
        const ing = await ingest({ ...task02.ingestOptions({ url }), cwd: workDir }, { playwright: null });
        const ingestMs = performance.now() - t0;
        const contract = makeContractFromIngest("02-web-kanban-mini", url, ing);

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, url, false), { playwright: null });
        const verifyMs = performance.now() - t1;

        coverage.push({
          task: "02-web-kanban-mini",
          domain: "web",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });

        const tasksFixture = [
          { id: 1, title: "Write spec", status: "todo" },
          { id: 2, title: "Sketch layout", status: "doing" },
          { id: 3, title: "Ship v0", status: "done" }
        ];
        const kanbanHtml = (
          p: string,
          { pageTitle = "Mini Kanban", h1 = "Mini Kanban", includeForm = true, includeNav = true }: {
            pageTitle?: string;
            h1?: string;
            includeForm?: boolean;
            includeNav?: boolean;
          } = {}
        ): string => {
          const sectionHeading = p === "/board" ? "All tasks" : "Today";
          const cards = tasksFixture.map((t) => `<li data-id="${t.id}" data-status="${t.status}">${t.title}</li>`).join("");
          const cols = ["todo", "doing", "done"]
            .map(
              (c) =>
                `<section data-column="${c}"><h2>${c[0].toUpperCase() + c.slice(1)}</h2><ul>${tasksFixture
                  .filter((t) => t.status === c)
                  .map((t) => `<li>${t.title}</li>`)
                  .join("")}</ul></section>`
            )
            .join("\n    ");
          const nav = includeNav
            ? '<nav><a href="/">Board</a> · <a href="/board">Full board</a></nav>'
            : '<div class="nav"><a href="/">Board</a> · <a href="/board">Full board</a></div>';
          const form = includeForm
            ? '<form method="post" action="/api/tasks"><input name="title" placeholder="New task" aria-label="New task"><button type="submit">Add task</button></form>'
            : "<div><span>Add task</span></div>";
          return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${pageTitle}</title></head><body><header><h1>${h1}</h1></header>${nav}<main><h2>${sectionHeading}</h2>${form}<ul id="tasks">${cards}</ul>${cols}</main><footer>vibecode-anything benchmark fixture</footer></body></html>`;
        };

        const webMutants: Array<{ bugId: string; description: string; makeHtml: (route: string) => string }> = [
          {
            bugId: "web-wrong-title",
            description: "<title> altered to Task App (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { pageTitle: "Task App" })
          },
          {
            bugId: "web-wrong-h1-text",
            description: "<h1> text altered to Wrong Board while tag kept (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { h1: "Wrong Board" })
          },
          {
            bugId: "web-missing-form-on-board",
            description: "<form> omitted on /board route (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { includeForm: p !== "/board" })
          },
          {
            bugId: "web-swapped-routes",
            description: "/ serves /board HTML and vice versa (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p === "/board" ? "/" : "/board")
          },
          {
            bugId: "web-div-replaces-nav",
            description: "<nav> replaced by <div> while <title> and <h1> stay intact (HTTP 200)",
            makeHtml: (p) => kanbanHtml(p, { includeNav: false })
          }
        ];

        for (const m of webMutants) {
          const srv = await startEphemeralServer((req, res) => {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(m.makeHtml(u.pathname));
          });
          try {
            const baselinePassed = await naiveWebCheck(srv.baseUrl);
            const report = await verifyContract(contract, makeCtx(workDir, contract, srv.baseUrl, false), { playwright: null });
            mutations.push({
              domain: "web",
              bugId: m.bugId,
              description: m.description,
              baselineCaught: !baselinePassed,
              oracleCaught: !report.gate.passed,
              gateStatus: report.gate.status,
              sampleDiff: summarizeFailure(report)
            });
          } finally {
            await stopServer(srv.server);
          }
        }
      });
    }

    /* ---- 3. Image (03-image-pricing-card) ---- */
    {
      const workDir = path.join(rootTmp, "image");
      fs.mkdirSync(workDir, { recursive: true });
      const refPng = path.join(workDir, "reference.png");
      fs.writeFileSync(refPng, encodePng(renderPricingCard()));

      const t0 = performance.now();
      const ing = await ingest({ domain: "image", source: refPng, name: "03-image-pricing-card", cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("03-image-pricing-card", refPng, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refPng, true));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "03-image-pricing-card",
        domain: "image",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const imgMutants: Array<{ bugId: string; description: string; img: RgbaImage }> = [
        {
          bugId: "img-wrong-brand-palette",
          description: "brand colors replaced by crimson/amber theme (900x700 PNG)",
          img: paintPricingCard({ accents: [[220, 38, 38], [234, 88, 12], [202, 138, 4]], cardBg: [254, 243, 199], pageBg: [255, 247, 237] })
        },
        {
          bugId: "img-missing-third-column",
          description: "3rd pricing tier column dropped (900x700 PNG)",
          img: paintPricingCard({ accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]], cardBg: [255, 255, 255], pageBg: [248, 250, 252], columns: 2 })
        },
        {
          bugId: "img-dark-inversion",
          description: "background & cards inverted to dark slate (900x700 PNG)",
          img: paintPricingCard({ accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]], cardBg: [30, 41, 59], pageBg: [15, 23, 42] })
        },
        {
          bugId: "img-shifted-column-geometry",
          description: "altered header/column layout geometry at exact 900x700 dims",
          img: paintPricingCard({
            accents: [[59, 130, 246], [16, 185, 129], [139, 92, 246]],
            cardBg: [255, 255, 255],
            pageBg: [248, 250, 252],
            headerH: 180,
            cardY: 220,
            cardH: 410,
            cardW: 210,
            gap: 18,
            cardXOffset: -70
          })
        },
        {
          bugId: "img-washed-low-contrast",
          description: "low-contrast desaturated render at exact 900x700 dims",
          img: washOutImage(renderPricingCard())
        }
      ];

      for (const m of imgMutants) {
        const mutPng = path.join(workDir, `${m.bugId}.png`);
        fs.writeFileSync(mutPng, encodePng(m.img));
        const baselinePassed = await naiveImageCheck(mutPng, 900, 700);
        const report = await verifyContract(contract, makeCtx(workDir, contract, mutPng, true));
        mutations.push({
          domain: "image",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 4. Video (04-video-modal-wizard) ---- */
    {
      const workDir = path.join(rootTmp, "video");
      const refFramesDir = path.join(workDir, "ref-frames");
      fs.mkdirSync(workDir, { recursive: true });
      renderWizardFrames({ dir: refFramesDir });

      const t0 = performance.now();
      const ing = await ingest({ domain: "video", source: refFramesDir, name: "04-video-modal-wizard", cwd: workDir });
      const ingestMs = performance.now() - t0;
      const contract = makeContractFromIngest("04-video-modal-wizard", refFramesDir, ing);

      const t1 = performance.now();
      const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refFramesDir, true));
      const verifyMs = performance.now() - t1;

      coverage.push({
        task: "04-video-modal-wizard",
        domain: "video",
        ingestMs: Number(ingestMs.toFixed(1)),
        verifyMs: Number(verifyMs.toFixed(1)),
        invariants: contract.invariants.length,
        hard: contract.invariants.filter((i) => i.severity === "hard").length,
        soft: contract.invariants.filter((i) => i.severity === "soft").length,
        cleanGate: cleanReport.gate.status,
        cleanHardParity: cleanReport.hard.parity
      });

      const frameFiles = [0, 1, 2, 3].map((i) => path.join(refFramesDir, `frame-00${i}.png`));
      const copySeq = (name: string, indices: number[]): string => {
        const dir = path.join(workDir, name);
        fs.mkdirSync(dir, { recursive: true });
        indices.forEach((srcIdx, pos) => {
          fs.copyFileSync(frameFiles[srcIdx], path.join(dir, `frame-00${pos}.png`));
        });
        return dir;
      };

      const vidMutants: Array<{ bugId: string; description: string; dir: string; strict: boolean }> = [
        {
          bugId: "vid-swapped-order",
          description: "steps 1 and 2 reordered (0 -> 2 -> 1 -> 3, 4 valid PNGs)",
          dir: copySeq("mut-swap", [0, 2, 1, 3]),
          strict: false
        },
        {
          bugId: "vid-skipped-step-1",
          description: "step 1 omitted / duplicated step 0 (0 -> 0 -> 2 -> 3, 4 valid PNGs)",
          dir: copySeq("mut-skip", [0, 0, 2, 3]),
          strict: false
        },
        {
          bugId: "vid-darkened-steps-2-3",
          description: "steps 2 & 3 brightness degraded 28% (order intact, 4 valid PNGs)",
          dir: copySeq("mut-dark", [0, 1, 2, 3]),
          strict: true
        },
        {
          bugId: "vid-frozen-final-step",
          description: "final step frozen repeating step 2 (0 -> 1 -> 2 -> 2, 4 valid PNGs)",
          dir: copySeq("mut-frozen", [0, 1, 2, 2]),
          strict: false
        },
        {
          bugId: "vid-corrupted-step-2-banner",
          description: "localized error banner in step 2 while order remains monotonic",
          dir: copySeq("mut-banner", [0, 1, 2, 3]),
          strict: true
        }
      ];

      for (const m of vidMutants) {
        if (m.bugId === "vid-darkened-steps-2-3") {
          for (const pos of [2, 3]) {
            const decoded = await decodeImage(frameFiles[pos]);
            fs.writeFileSync(path.join(m.dir, `frame-00${pos}.png`), encodePng(darkenFrame(decoded, 0.72)));
          }
        } else if (m.bugId === "vid-corrupted-step-2-banner") {
          const decoded = await decodeImage(frameFiles[2]);
          fs.writeFileSync(path.join(m.dir, "frame-002.png"), encodePng(paintBannerOverlay(decoded)));
        }
        const baselinePassed = await naiveVideoCheck(m.dir, 4, 640, 400);
        const report = await verifyContract(contract, makeCtx(workDir, contract, m.dir, m.strict));
        mutations.push({
          domain: "video",
          bugId: m.bugId,
          description: m.description,
          baselineCaught: !baselinePassed,
          oracleCaught: !report.gate.passed,
          gateStatus: report.gate.status,
          sampleDiff: summarizeFailure(report)
        });
      }
    }

    /* ---- 5. API (05-api-tasks-rest) ---- */
    {
      const workDir = path.join(rootTmp, "api");
      fs.mkdirSync(workDir, { recursive: true });
      const endpoints = [
        { id: "inv-api-health", method: "GET", path: "/health" },
        { id: "inv-api-tasks-all", method: "GET", path: "/api/tasks" },
        { id: "inv-api-tasks-done", method: "GET", path: "/api/tasks", query: { status: "done" } }
      ];
      let contract: ContractV02 | undefined;
      const refSrv = await startEphemeralServer(makeTasksApiHandler());
      try {
        const t0 = performance.now();
        const ing = await ingest({
          domain: "api",
          source: refSrv.baseUrl,
          name: "05-api-tasks-rest",
          endpoints,
          cwd: workDir
        });
        const ingestMs = performance.now() - t0;
        contract = makeContractFromIngest("05-api-tasks-rest", refSrv.baseUrl, ing);

        const t1 = performance.now();
        const cleanReport = await verifyContract(contract, makeCtx(workDir, contract, refSrv.baseUrl, false));
        const verifyMs = performance.now() - t1;

        coverage.push({
          task: "05-api-tasks-rest",
          domain: "api",
          ingestMs: Number(ingestMs.toFixed(1)),
          verifyMs: Number(verifyMs.toFixed(1)),
          invariants: contract.invariants.length,
          hard: contract.invariants.filter((i) => i.severity === "hard").length,
          soft: contract.invariants.filter((i) => i.severity === "soft").length,
          cleanGate: cleanReport.gate.status,
          cleanHardParity: cleanReport.hard.parity
        });
      } finally {
        await stopServer(refSrv.server);
      }

      if (!contract) throw new Error("05-api-tasks-rest contract was not generated");

      const apiMutants: Array<{ bugId: string; description: string; opts: TasksApiOptions }> = [
        {
          bugId: "api-wrong-field-type",
          description: "integer count field returned as numeric string (HTTP 200, valid JSON)",
          opts: { wrongFieldType: true }
        },
        {
          bugId: "api-ignores-query-filter",
          description: "?status=done returns unfiltered todo/doing items (HTTP 200, valid JSON)",
          opts: { ignoreQueryFilter: true }
        },
        {
          bugId: "api-missing-required-field",
          description: "drops version field from /health response (HTTP 200, valid JSON)",
          opts: { dropVersion: true }
        }
      ];

      for (const m of apiMutants) {
        const srv = await startEphemeralServer(makeTasksApiHandler(m.opts));
        try {
          const baselinePassed = await naiveApiCheck(srv.baseUrl);
          const report = await verifyContract(contract, makeCtx(workDir, contract, srv.baseUrl, false));
          mutations.push({
            domain: "api",
            bugId: m.bugId,
            description: m.description,
            baselineCaught: !baselinePassed,
            oracleCaught: !report.gate.passed,
            gateStatus: report.gate.status,
            sampleDiff: summarizeFailure(report)
          });
        } finally {
          await stopServer(srv.server);
        }
      }
    }

    const totalBugs = mutations.length;
    const baselineCaught = mutations.filter((m) => m.baselineCaught).length;
    const oracleCaught = mutations.filter((m) => m.oracleCaught).length;

    const payload = {
      coverage,
      mutations,
      totals: {
        bugsInjected: totalBugs,
        baselineCaught,
        baselineRate: baselineCaught / totalBugs,
        oracleCaught,
        oracleRate: oracleCaught / totalBugs
      }
    };

    if (process.argv.includes("--json")) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    } else {
      process.stdout.write("## Contract Generation Speed & Invariant Coverage\n\n");
      process.stdout.write("| Task | Domain | Ingest (ms) | Verify (ms) | Invariants (Hard / Soft) | Clean Gate |\n");
      process.stdout.write("| :--- | :--- | ---: | ---: | :---: | :--- |\n");
      for (const c of coverage) {
        process.stdout.write(
          `| ${c.task} | ${c.domain} | ${c.ingestMs} | ${c.verifyMs} | ${c.invariants} (${c.hard} / ${c.soft}) | ${c.cleanGate} (${c.cleanHardParity}) |\n`
        );
      }

      process.stdout.write("\n## Subtle-Bug Detection Accuracy (Baseline vs. vibecode-anything)\n\n");
      process.stdout.write("| Domain | Injected Bug | Baseline Caught | Oracle Caught | Sample Actionable Diff |\n");
      process.stdout.write("| :--- | :--- | :---: | :---: | :--- |\n");
      for (const m of mutations) {
        process.stdout.write(
          `| ${m.domain} | ${m.bugId}: ${m.description} | ${m.baselineCaught ? "YES" : "NO (false pass)"} | ${m.oracleCaught ? "YES" : "NO"} | \`${m.sampleDiff}\` |\n`
        );
      }
      process.stdout.write(
        `\nTotals: Baseline caught ${baselineCaught}/${totalBugs} (${((baselineCaught / totalBugs) * 100).toFixed(1)}%) | ` +
          `vibecode-anything Oracle caught ${oracleCaught}/${totalBugs} (${((oracleCaught / totalBugs) * 100).toFixed(1)}%)\n`
      );
    }

    if (oracleCaught !== totalBugs) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
}

runBenchmarks().catch((err: unknown) => {
  const detail = err as { stack?: string; message?: string };
  process.stderr.write(`${detail?.stack || detail?.message || err}\n`);
  process.exitCode = 1;
});
