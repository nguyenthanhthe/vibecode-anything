import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveWorkspace } from "./store.js";
import type { ContractV02, Invariant, InvariantType } from "./types.js";

export interface WriteSpecOptions {
  contract: ContractV02;
  outPath?: string;
}

const MAX_GOLDEN_CHARS = 4096;

function escapeBackticks(text: string): string {
  return text.replace(/```/g, "` ` `");
}

function truncateFence(text: string, maxChars = MAX_GOLDEN_CHARS): string {
  const safe = escapeBackticks(text);
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, maxChars)}\n... [truncated ${safe.length - maxChars} chars]`;
}

function mdCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function formatJsonBlock(value: unknown): string {
  return `\`\`\`json\n${escapeBackticks(JSON.stringify(value, null, 2))}\n\`\`\``;
}

function renderInvariantSection(inv: Invariant): string {
  const lines: string[] = [];
  lines.push(`#### \`${inv.id}\` (${inv.type}, ${inv.severity})`);
  if (inv.description) lines.push("", inv.description);
  lines.push("");

  const inp = inv.input || {};
  const exp = inv.expected || {};
  const tol = inv.tolerance || {};

  switch (inv.type) {
    case "command": {
      if (Array.isArray(inp.args)) lines.push(`- **Args:** \`${JSON.stringify(inp.args)}\``);
      if (inp.stdin !== undefined && inp.stdin !== null) lines.push(`- **Stdin:** \`${JSON.stringify(inp.stdin)}\``);
      if (typeof exp.exitCode === "number") lines.push(`- **Expected Exit Code:** \`${exp.exitCode}\``);
      if (Array.isArray(exp.stdoutContains) && exp.stdoutContains.length) {
        lines.push(`- **Stdout Contains:** ${exp.stdoutContains.map((s) => `\`${escapeBackticks(s)}\``).join(", ")}`);
      }
      if (Array.isArray(exp.stderrContains) && exp.stderrContains.length) {
        lines.push(`- **Stderr Contains:** ${exp.stderrContains.map((s) => `\`${escapeBackticks(s)}\``).join(", ")}`);
      }
      if (exp.jsonSchema) {
        lines.push("", "**Expected JSON Schema:**", "", formatJsonBlock(exp.jsonSchema));
      }
      if (typeof exp.goldenStdout === "string" && exp.goldenStdout.length > 0) {
        lines.push("", "**Golden Stdout:**", "", `\`\`\`text\n${truncateFence(exp.goldenStdout)}\n\`\`\``);
      }
      break;
    }
    case "web_route":
    case "web_flow":
    case "web_network": {
      if (typeof inp.path === "string") lines.push(`- **Path:** \`${inp.path}\``);
      if (typeof inp.startPath === "string") lines.push(`- **Start Path:** \`${inp.startPath}\``);
      if (typeof inp.triggerPath === "string") lines.push(`- **Trigger Path:** \`${inp.triggerPath}\``);
      if (typeof exp.status === "number") lines.push(`- **Expected Status:** \`${exp.status}\``);
      if (typeof exp.titleContains === "string") lines.push(`- **Title Contains:** \`${escapeBackticks(exp.titleContains)}\``);
      if (Array.isArray(exp.landmarks) && exp.landmarks.length) {
        lines.push("", "**Landmarks:**", "", formatJsonBlock(exp.landmarks));
      }
      if (Array.isArray(inp.steps) && inp.steps.length) {
        lines.push("", "**Flow Steps:**", "", formatJsonBlock(inp.steps));
      }
      if (Array.isArray(exp.networkCalls) && exp.networkCalls.length) {
        lines.push("", "**Expected Network Calls:**", "", formatJsonBlock(exp.networkCalls));
      }
      break;
    }
    case "http": {
      if (typeof inp.method === "string") lines.push(`- **Method:** \`${inp.method}\``);
      if (typeof inp.path === "string") lines.push(`- **Path:** \`${inp.path}\``);
      if (inp.query && Object.keys(inp.query).length) lines.push(`- **Query:** \`${JSON.stringify(inp.query)}\``);
      if (typeof exp.status === "number") lines.push(`- **Expected Status:** \`${exp.status}\``);
      if (exp.jsonSubset !== undefined) {
        lines.push("", "**Expected JSON Subset:**", "", formatJsonBlock(exp.jsonSubset));
      }
      if (exp.jsonSchema) {
        lines.push("", "**Expected JSON Schema:**", "", formatJsonBlock(exp.jsonSchema));
      }
      break;
    }
    case "image_layout":
    case "image_perceptual": {
      if (exp.dimensions) lines.push(`- **Dimensions:** \`${JSON.stringify(exp.dimensions)}\``);
      if (Array.isArray(exp.palette) && exp.palette.length) {
        lines.push(`- **Palette:** \`${JSON.stringify(exp.palette)}\``);
      }
      if (Array.isArray(exp.regions) && exp.regions.length) {
        lines.push("", "**Layout Regions:**", "", formatJsonBlock(exp.regions));
      }
      const tolParts: string[] = [];
      if (typeof tol.minSSIM === "number") tolParts.push(`minSSIM=${tol.minSSIM}`);
      if (typeof tol.maxPixelDiffRatio === "number") tolParts.push(`maxPixelDiffRatio=${tol.maxPixelDiffRatio}`);
      if (typeof tol.minLayoutIoU === "number") tolParts.push(`minLayoutIoU=${tol.minLayoutIoU}`);
      if (tolParts.length) lines.push(`- **Tolerance:** ${tolParts.join(", ")}`);
      break;
    }
    case "video_timeline": {
      if (Array.isArray(exp.states) && exp.states.length) {
        lines.push("", "**Expected States:**", "", formatJsonBlock(exp.states));
      }
      if (Array.isArray(exp.transitions) && exp.transitions.length) {
        lines.push("", "**Expected Transitions:**", "", formatJsonBlock(exp.transitions));
      }
      if (typeof tol.stateMatchFloor === "number") {
        lines.push(`- **State Match Floor:** \`${tol.stateMatchFloor}\``);
      }
      break;
    }
    case "repo_exports": {
      if (Array.isArray(exp.filesPresent) && exp.filesPresent.length) {
        lines.push(`- **Files Present:** ${exp.filesPresent.map((f) => `\`${f}\``).join(", ")}`);
      }
      if (Array.isArray(exp.exports) && exp.exports.length) {
        lines.push("", "**Expected Exports:**", "", formatJsonBlock(exp.exports));
      }
      break;
    }
  }

  return lines.join("\n");
}

export function buildSpecMarkdown(contract: ContractV02): string {
  const allInvariants = contract.invariants || [];
  const visible = allInvariants.filter((inv) => inv.holdout !== true);
  const holdoutCount = allInvariants.length - visible.length;

  const targetName = contract.target?.name || "target";
  const domains = (contract.target?.domains || []).join(", ") || "cli";
  const sources = (contract.target?.sources || []).map((s) => `${s.kind}: ${s.ref}`).join("; ") || "unknown";
  const thresholds = contract.thresholds;

  const out: string[] = [];
  out.push(`# ${targetName} — Re-Implementation Specification`);
  out.push("");
  out.push("| Field | Value |");
  out.push("| :--- | :--- |");
  out.push(`| Domains | ${mdCell(domains)} |`);
  out.push(`| Sources | ${mdCell(sources)} |`);
  out.push(`| Hard Behavioral Parity | ${thresholds.hardBehavioralParity} |`);
  out.push(`| Soft Perceptual Parity | ${thresholds.softPerceptualParity} |`);
  out.push(`| Soft Gate Mode | ${thresholds.softGateMode} |`);
  out.push("");
  out.push("## Zero-Assumption Contract Rules");
  out.push("");
  out.push(
    "Every parameter default, error exit code, JSON schema field, and layout constraint listed below is binding. Internal helper structure is unconstrained as long as every invariant passes differential verification."
  );
  out.push("");

  out.push("## Slices");
  out.push("");
  const slices = contract.slices ?? [];
  if (slices.length === 0) {
    out.push("_No explicit slices defined._");
  } else {
    out.push("| ID | Title | Depends On | Invariant IDs |");
    out.push("| :--- | :--- | :--- | :--- |");
    for (const s of slices) {
      out.push(
        `| ${mdCell(s.id)} | ${mdCell(s.title)} | ${mdCell((s.dependsOn || []).join(", ") || "—")} | ${mdCell((s.invariantIds || []).join(", "))} |`
      );
    }
  }
  out.push("");

  out.push("## Visible Contracts");
  out.push("");
  if (visible.length === 0) {
    out.push("_No visible invariants._");
    out.push("");
  } else {
    const typeOrder: InvariantType[] = [
      "command",
      "web_route",
      "web_flow",
      "web_network",
      "http",
      "image_layout",
      "image_perceptual",
      "video_timeline",
      "repo_exports"
    ];
    for (const t of typeOrder) {
      const group = visible.filter((inv) => inv.type === t);
      if (group.length === 0) continue;
      out.push(`### ${t}`);
      out.push("");
      for (const inv of group) {
        out.push(renderInvariantSection(inv));
        out.push("");
      }
    }
  }

  out.push("## Holdout Verification");
  out.push("");
  out.push(
    `> ${holdoutCount} unseen holdout invariants (negative inputs, boundary cases) are stored in .vibecode/contract.json and checked during verify.`
  );
  out.push("");

  return out.join("\n");
}

export function writeSpecFile(workspaceDir: string, options: WriteSpecOptions): string {
  const outPath = options.outPath || resolveWorkspace(workspaceDir).specPath;
  ensureDir(path.dirname(outPath));
  const content = buildSpecMarkdown(options.contract);
  const tmp = outPath + ".tmp";
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, outPath);
  return outPath;
}
