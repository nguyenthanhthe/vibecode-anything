import type { DiffLinesOptions, DiffLinesResult, JsonSubsetDiff } from "./types.js";

/**
 * Output normalizers and diff utilities.
 */

export function normalizeText(text: unknown, modes: readonly string[] = []): string {
  let out = text == null ? "" : String(text);
  for (const mode of modes) {
    switch (mode) {
      case "crlf":
        out = out.replace(/\r\n/g, "\n");
        break;
      case "ansi":
        // eslint-disable-next-line no-control-regex
        out = out.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
        break;
      case "timestamps":
        // ISO-like timestamps, common log timestamps, unix-ish epoch ms
        out = out.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>");
        out = out.replace(/\b\d{13}\b/g, "<TS_MS>");
        break;
      case "uuids":
        out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "<UUID>");
        break;
      case "ids":
        out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "<ID>");
        out = out.replace(/("(?:id|_id|uuid|requestId|traceId)"\s*:\s*)"[^"]{6,64}"/gi, '$1"<ID>"');
        break;
      case "paths":
        // Normalize Windows paths to POSIX-ish for comparison
        out = out.replace(/[A-Za-z]:\\[^\s"']+/g, (m) => m.replace(/\\/g, "/"));
        break;
      case "trim":
        out = out.trim();
        break;
      default:
        break;
    }
  }
  return out;
}

interface DiffEdit {
  type: "equal" | "add" | "remove";
  line: string;
}

/**
 * Simple LCS-based unified diff.
 */
export function diffLines(
  expected: unknown,
  actual: unknown,
  { context = 2, maxLines = 40 }: DiffLinesOptions = {}
): DiffLinesResult {
  const exp = String(expected ?? "").replace(/\r\n/g, "\n").split("\n");
  const act = String(actual ?? "").replace(/\r\n/g, "\n").split("\n");
  // Trim trailing empty line caused by final newline for cleaner diffs
  if (exp.length > 1 && exp[exp.length - 1] === "") exp.pop();
  if (act.length > 1 && act[act.length - 1] === "") act.pop();

  if (exp.length === act.length && exp.every((l, i) => l === act[i])) {
    return { identical: true, added: 0, removed: 0, truncated: false, unified: "" };
  }

  const edits = lcsEdits(exp, act);
  let added = 0;
  let removed = 0;
  for (const e of edits) {
    if (e.type === "add") added++;
    if (e.type === "remove") removed++;
  }

  // Build hunks with context
  const changeIndices: number[] = [];
  for (let i = 0; i < edits.length; i++) {
    if (edits[i].type !== "equal") changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return { identical: true, added: 0, removed: 0, truncated: false, unified: "" };
  }

  const ranges: Array<[number, number]> = [];
  let start = Math.max(0, changeIndices[0] - context);
  let end = Math.min(edits.length - 1, changeIndices[0] + context);
  for (let k = 1; k < changeIndices.length; k++) {
    const idx = changeIndices[k];
    const s = Math.max(0, idx - context);
    const e = Math.min(edits.length - 1, idx + context);
    if (s <= end + 1) end = e;
    else { ranges.push([start, end]); start = s; end = e; }
  }
  ranges.push([start, end]);

  const lines = ["--- expected", "+++ actual"];
  let emitted = 0;
  let truncated = false;
  outer: for (const [s, e] of ranges) {
    lines.push("@@");
    for (let i = s; i <= e; i++) {
      if (emitted >= maxLines) { truncated = true; break outer; }
      const edit = edits[i];
      if (edit.type === "equal") lines.push(" " + edit.line);
      else if (edit.type === "remove") lines.push("-" + edit.line);
      else if (edit.type === "add") lines.push("+" + edit.line);
      emitted++;
    }
  }
  if (truncated) lines.push("... diff truncated ...");

  return { identical: false, added, removed, truncated, unified: lines.join("\n") };
}

function lcsEdits(a: string[], b: string[]): DiffEdit[] {
  const n = a.length;
  const m = b.length;
  // Optimize for common case: small inputs; for larger, use Myers-like? N*M is fine for CLI output.
  // Guard against very large outputs to avoid OOM
  const MAX = 4000;
  if (n > MAX || m > MAX) {
    // Fallback: simple prefix/suffix diff
    return simpleEdits(a, b);
  }
  const dp: Uint16Array[] = new Array<Uint16Array>(n + 1);
  for (let i = 0; i <= n; i++) {
    dp[i] = new Uint16Array(m + 1);
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const edits: DiffEdit[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { edits.push({ type: "equal", line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { edits.push({ type: "remove", line: a[i] }); i++; }
    else { edits.push({ type: "add", line: b[j] }); j++; }
  }
  while (i < n) { edits.push({ type: "remove", line: a[i++] }); }
  while (j < m) { edits.push({ type: "add", line: b[j++] }); }
  return edits;
}

function simpleEdits(a: string[], b: string[]): DiffEdit[] {
  const edits: DiffEdit[] = [];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  for (let i = 0; i < prefix; i++) edits.push({ type: "equal", line: a[i] });
  for (let i = prefix; i < a.length - suffix; i++) edits.push({ type: "remove", line: a[i] });
  for (let j = prefix; j < b.length - suffix; j++) edits.push({ type: "add", line: b[j] });
  for (let i = a.length - suffix; i < a.length; i++) edits.push({ type: "equal", line: a[i] });
  return edits;
}

export function diffJsonSubset(expectedSubset: unknown, actual: unknown, path = "$"): JsonSubsetDiff[] {
  const diffs: JsonSubsetDiff[] = [];
  walk(expectedSubset, actual, path, diffs);
  return diffs;
}

function walk(exp: unknown, act: unknown, p: string, diffs: JsonSubsetDiff[]): void {
  if (Array.isArray(exp)) {
    if (!Array.isArray(act)) { diffs.push({ path: p, expected: exp, actual: act }); return; }
    // subset semantics: each expected element must match by index
    for (let i = 0; i < exp.length; i++) {
      if (i >= act.length) diffs.push({ path: `${p}[${i}]`, expected: exp[i], actual: undefined });
      else walk(exp[i], act[i], `${p}[${i}]`, diffs);
    }
    return;
  }
  if (exp && typeof exp === "object") {
    if (!act || typeof act !== "object" || Array.isArray(act)) { diffs.push({ path: p, expected: exp, actual: act }); return; }
    const expObj = exp as Record<string, unknown>;
    const actObj = act as Record<string, unknown>;
    for (const k of Object.keys(expObj)) {
      if (!(k in actObj)) diffs.push({ path: `${p}.${k}`, expected: expObj[k], actual: undefined });
      else walk(expObj[k], actObj[k], `${p}.${k}`, diffs);
    }
    return;
  }
  if (exp !== act) diffs.push({ path: p, expected: exp, actual: act });
}
