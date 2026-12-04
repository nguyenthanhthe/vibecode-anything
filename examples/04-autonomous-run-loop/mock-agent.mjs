#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

function readStdinSync() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function readGoldfishPrompt() {
  const promptFile = process.env.VIBECODE_PROMPT_FILE;
  if (promptFile && fs.existsSync(promptFile)) {
    return fs.readFileSync(promptFile, "utf8");
  }
  const rawStdin = readStdinSync();
  if (rawStdin.trim()) {
    try {
      const parsed = JSON.parse(rawStdin);
      if (typeof parsed.prompt === "string") return parsed.prompt;
    } catch {
      return rawStdin;
    }
  }
  return "";
}

function resolveCandidateFile(prompt) {
  const cwd = path.resolve(process.cwd());
  const defaultCandidate = path.join(cwd, "candidate-app.ts");
  if (fs.existsSync(defaultCandidate)) {
    return defaultCandidate;
  }
  const targetMatch = prompt.match(/- Target:\s*`([^`]+)`/);
  if (targetMatch) {
    const fileMatch = targetMatch[1].match(/([^\s"']+\.ts)\b/);
    if (fileMatch) {
      const resolved = path.resolve(cwd, fileMatch[1]);
      if (resolved.startsWith(cwd + path.sep) && fs.existsSync(resolved)) {
        return resolved;
      }
    }
  }
  throw new Error(`mock-agent: could not locate candidate-app.ts inside workspace ${cwd}`);
}

function replaceBlock(source, marker, replacement) {
  const startTag = `/* @patch:${marker}:start */`;
  const endTag = `/* @patch:${marker}:end */`;
  const startIdx = source.indexOf(startTag);
  const endIdx = source.indexOf(endTag);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    return { updated: source, changed: false };
  }
  const next =
    source.slice(0, startIdx) +
    `${startTag}\n${replacement.trim()}\n${endTag}` +
    source.slice(endIdx + endTag.length);
  return { updated: next, changed: next !== source };
}

const FIXED_FORMAT_ENV = `
function toEnvKey(key: string): string {
  return key
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function formatEnvValue(val: JsonPrimitive): string {
  if (val === null) return "";
  const text = String(val);
  if (/[\\s"=]/.test(text)) {
    return JSON.stringify(text);
  }
  return text;
}

function formatEnv(data: JsonObject): string {
  const lines: string[] = [];
  for (const key of Object.keys(data).sort()) {
    lines.push(\`\${toEnvKey(key)}=\${formatEnvValue(data[key])}\`);
  }
  return lines.join("\\n") + (lines.length > 0 ? "\\n" : "");
}

function runFormat(data: JsonObject, mode: FormatMode, strict: boolean): void {
  if (strict) {
    const issues = collectIssues(data);
    if (issues.length > 0) {
      const badKeys = issues.map((item) => item.key).join(", ");
      process.stderr.write(\`kvfmt: strict check failed for keys: \${badKeys}\\n\`);
      process.exit(2);
    }
  }

  if (mode === "env") {
    process.stdout.write(formatEnv(data));
    process.exit(0);
  }

  process.stdout.write(JSON.stringify(data, null, 2) + "\\n");
  process.exit(0);
}
`;

const FIXED_RUN_CHECK = `
function runCheck(data: JsonObject, strict: boolean): void {
  const keys = Object.keys(data).sort();
  const issues = collectIssues(data);
  const ok = strict ? issues.length === 0 : true;
  const report = {
    ok,
    strict,
    count: keys.length,
    keys,
    issues
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\\n");
  process.exit(ok ? 0 : 1);
}
`;

const FIXED_PARSE_CLI = `
function parseCli(argv: string[]): ParseResult {
  let command = "";
  let help = false;
  let version = false;
  let strict = false;
  let mode: FormatMode = "json";

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--version") {
      version = true;
    } else if (token === "--strict") {
      strict = true;
    } else if (token === "--mode" || token.startsWith("--mode=")) {
      let val: string;
      if (token.startsWith("--mode=")) {
        val = token.slice("--mode=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("-")) {
          return { error: "kvfmt: option --mode requires a value" };
        }
        val = next;
        i++;
      }
      if (!val) {
        return { error: "kvfmt: option --mode requires a value" };
      }
      if (val !== "json" && val !== "env") {
        return { error: \`kvfmt: invalid --mode value: \${val}\` };
      }
      mode = val;
    } else if (token.startsWith("-")) {
      return { error: \`kvfmt: unknown option: \${token}\` };
    } else if (!command) {
      command = token;
    } else {
      return { error: \`kvfmt: unexpected argument: \${token}\` };
    }
  }

  return { parsed: { command, help, version, strict, mode } };
}
`;

const FIXED_PARSE_STDIN = `
function parseJsonObjectStdin(): { error?: string; data?: JsonObject } {
  const raw = readStdin();
  if (!raw.trim()) {
    return { error: "kvfmt: empty stdin" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: "kvfmt: invalid JSON object on stdin" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "kvfmt: invalid JSON object on stdin" };
  }
  const obj = parsed as Record<string, unknown>;
  const out: JsonObject = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (
      val !== null &&
      typeof val !== "string" &&
      typeof val !== "number" &&
      typeof val !== "boolean"
    ) {
      return { error: \`kvfmt: unsupported non-scalar value for key: \${key}\` };
    }
    out[key] = typeof val === "string" ? val.trim() : val;
  }
  return { data: out };
}
`;

function main() {
  const prompt = readGoldfishPrompt();
  if (!prompt.includes("# Vibecode Closed-Loop Fix Task")) {
    throw new Error("mock-agent: missing Goldfish prompt header");
  }
  // Confirm Goldfish prompt does not leak vault paths or raw holdout stdin payloads
  if (prompt.includes(".vibecode-vault") || prompt.includes("{bad-json")) {
    throw new Error("mock-agent: detected unredacted holdout leakage in Goldfish prompt");
  }

  const candidatePath = resolveCandidateFile(prompt);
  let source = fs.readFileSync(candidatePath, "utf8");
  const patched = [];

  const hasVisibleFormatFailure =
    /###\s+inv-cli-format-(?:mode-env|strict)/i.test(prompt);
  const hasVisibleCheckFailure =
    /###\s+inv-cli-check-strict/i.test(prompt);
  const hasHoldoutModeFailure =
    /###\s+inv-cli-holdout-missing/i.test(prompt) ||
    /Missing value handling for --mode/i.test(prompt);
  const hasHoldoutStdinFailure =
    /###\s+inv-cli-holdout-stdin/i.test(prompt) ||
    /Invalid or empty stdin handling/i.test(prompt);

  if (hasVisibleFormatFailure) {
    const res = replaceBlock(source, "format-env", FIXED_FORMAT_ENV);
    if (res.changed) {
      source = res.updated;
      patched.push("format-env+strict");
    }
  }

  if (hasVisibleCheckFailure) {
    const res = replaceBlock(source, "run-check", FIXED_RUN_CHECK);
    if (res.changed) {
      source = res.updated;
      patched.push("check-strict");
    }
  }

  if (hasHoldoutModeFailure) {
    const res = replaceBlock(source, "parse-cli", FIXED_PARSE_CLI);
    if (res.changed) {
      source = res.updated;
      patched.push("holdout-missing-mode");
    }
  }

  if (hasHoldoutStdinFailure) {
    const res = replaceBlock(source, "parse-stdin", FIXED_PARSE_STDIN);
    if (res.changed) {
      source = res.updated;
      patched.push("holdout-malformed-stdin");
    }
  }

  if (patched.length > 0) {
    fs.writeFileSync(candidatePath, source, "utf8");
  }

  process.stdout.write(
    JSON.stringify({
      ok: true,
      candidate: path.basename(candidatePath),
      patched
    }) + "\n"
  );
}

main();
