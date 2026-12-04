import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { serializeYaml } from "./openapi-export.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02 } from "./types.js";

export type CiExportFormat = "github-actions" | "gitlab-ci" | "makefile";

export interface ExportCiOptions {
  format?: CiExportFormat;
  title?: string;
  target?: string;
  strict?: boolean;
  cache?: boolean;
  nodeVersion?: string;
}

export interface ExportCiResult {
  format: CiExportFormat;
  content: string;
  fileExtension: string;
  defaultFileName: string;
  invariantCount: number;
  domainSummary: string[];
  sliceIds: string[];
  warnings: string[];
  outPath?: string;
}

interface NormalizedSlice {
  id: string;
  title: string;
}

interface NormalizedCiModel {
  format: CiExportFormat;
  title: string;
  target?: string;
  strict: boolean;
  cache: boolean;
  nodeVersion: string;
  invariantCount: number;
  domainSummary: string[];
  slices: NormalizedSlice[];
  warnings: string[];
}

const DEFAULT_FORMAT: CiExportFormat = "github-actions";
const DEFAULT_NODE_VERSION = "22";
const DEFAULT_TITLE = "Vibecode Parity";
const MAX_TITLE_LEN = 120;
const MAX_TARGET_LEN = 256;
const MAX_SLICE_ID_LEN = 80;
const MAX_PRETTY_SLICES = 12;
const MAX_PRETTY_WARNINGS = 10;

const VALID_FORMATS = new Set<string>(["github-actions", "gitlab-ci", "makefile"]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const SAFE_NODE_VERSION_RE = /^v?([1-9]\d?(?:\.\d{1,3}){0,2})$/;

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const BIDI_AND_BOM_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CONTROL_CHAR_RE = /[\0\r\n\u0085\u2028\u2029\x00-\x1f\x7f-\x9f]+/g;

const SENSITIVE_HEADER_NAME_RE =
  /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|token|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session[-_]?id|jwt|hmac|signature|signing[-_]?key|webhook[-_]?secret|(?:^|[-_])auth(?:$|[-_]))/i;

const SENSITIVE_QUERY_NAME_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|webhook[-_]?secret|signing[_-]?key|password|passwd|passphrase|jwt|session[_-]?id|private[_-]?key|authorization|cookie|csrf|xsrf|bearer|credential|hmac|(?:^|[_-])(?:auth|sig|signature)(?:$|[_-]))/i;

const AUTH_SCHEME_VALUE_RE =
  /(?:^|\s)(?:bearer|basic|token|apikey|oauth|hmac)\s+\S+|(?:^|\s)digest\s+(?:[a-z0-9_-]+=(?:[^\s,"'`<>]+|"(?:\\.|[^"\\\r\n])*")|[a-z0-9._~+/:-]{6,})/i;

const VAULT_PATH_RE =
  /(?:~|[A-Za-z]:|\\\\[^\s"'`<>]+)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;

const URL_IN_TEXT_RE =
  /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<=^|[\s"'`(\[{=,;|])\/\/)[^\s"'`<>]+/g;
// Greedy match up to the final `@` in the authority (before `/`, `?`, or `#`) so multi-`@` passwords are fully stripped.
const URL_BASIC_AUTH_RE =
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<=^|[\s"'`(\[{=,;|])\/\/)([^/?#\s"'`<>]+)@/g;

// Scheme-before-header inline redaction patterns.
// Digest kv-first branch matches multi-pair RFC 7616 params before falling back to single token.
const INLINE_DIGEST_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"(?:\\.|[^"\\\r\n])*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"(?:\\.|[^"\\\r\n])*"))*|[A-Za-z0-9._~+/:-]{6,}={0,2})/gi;
const INLINE_BEARER_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE = /\b(Token|ApiKey|OAuth)\s+[A-Za-z0-9._~+/=:-]{4,}/gi;
const INLINE_COOKIE_RE =
  /\b(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;|]+(?:\s*;\s*[A-Za-z0-9_.-]+(?:=[^\s,\r\n;|]+)?)*/gi;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Webhook-Signature|X-Signature(?:-256|-sha256|-hmac)?|X-Hmac(?:-Signature|-Sha256)?|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token)\s*[:=]\s*(?:(?:[A-Za-z][A-Za-z0-9._-]{1,31})\s+(?:\[REDACTED\]|[^\s,;|]+)|[^\s,;|]+)/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#]+)=([^&\s#]+)/g;
const INLINE_KV_SECRET_RE =
  /\b([A-Za-z0-9_.-]*(?:aws[_-]?secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id|aws[_-]?session[_-]?token|stripe[_-]?secret[_-]?key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|session[_-]?id|session[_-]?secret|jwt[_-]?secret|webhook[_-]?secret|password|passwd|passphrase|secret|token|jwt|hmac|signature|credentials?|authorization|cookie|csrf[_-]?token|xsrf[_-]?token)[A-Za-z0-9_.-]*)(["']?)\s*([:=])\s*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s,;&"'`<>]+))/gi;
const BARE_SECRET_TOKEN_RE =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{8,}|pk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

const REPORT_COMMAND =
  "npx vibecode-anything report --out .vibecode/report.html --sarif .vibecode/results.sarif --junit .vibecode/junit.xml --badge .vibecode/parity-badge.svg --markdown .vibecode/pr-comment.md";

const REPORT_ARTIFACT_PATHS = [
  ".vibecode/report.html",
  ".vibecode/results.sarif",
  ".vibecode/junit.xml",
  ".vibecode/parity-badge.svg",
  ".vibecode/pr-comment.md",
  ".vibecode/last-report.json"
] as const;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function stripControlsAndBidi(raw: string): string {
  return String(raw)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(BIDI_AND_BOM_RE, "")
    .replace(CONTROL_CHAR_RE, " ");
}

function isSensitiveHeaderName(name: string): boolean {
  const normalized = stripControlsAndBidi(name).trim();
  if (!normalized) return false;
  return isSensitiveHeader(normalized) || SENSITIVE_HEADER_NAME_RE.test(normalized);
}

function isSensitiveQueryName(name: string): boolean {
  const normalized = stripControlsAndBidi(name).trim();
  if (!normalized) return false;
  return (
    isSensitiveQueryParam(normalized) ||
    SENSITIVE_QUERY_NAME_RE.test(normalized) ||
    isSensitiveHeaderName(normalized)
  );
}

function hasAuthSchemeValue(value: string): boolean {
  return AUTH_SCHEME_VALUE_RE.test(value);
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT]");
}

function stripUntrustedExpressions(text: string): string {
  let out = text;
  let outerPrev = "";
  while (out !== outerPrev) {
    outerPrev = out;
    // Strip complete expressions to fixed-point first so nested payloads like
    // `${$(shell id){ secrets.PWN }}` collapse to `${{ secrets.PWN }}` before opener stripping.
    let closedPrev = "";
    while (out !== closedPrev) {
      closedPrev = out;
      out = out.replace(/\$\{\{[\s\S]*?\}\}/g, "");
      out = out.replace(/\$\([^()]*\)/g, "");
      out = out.replace(/\$\{[^{}]*\}/g, "");
      out = out.replace(/`[^`]*`/g, "");
    }
    out = out
      .replace(/\$\{\{/g, "")
      .replace(/\$\(/g, "")
      .replace(/\$\{/g, "")
      .replace(/`/g, "");
  }
  return out;
}

function scrubInlineKvSecrets(text: string): string {
  return text.replace(
    INLINE_KV_SECRET_RE,
    (full: string, key: string, q: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (val === "[REDACTED]" || val === "[REDACTED_VAULT]") return full;
      if (dq !== undefined) return `${key}${q}${sep}"[REDACTED]"`;
      if (sq !== undefined) return `${key}${q}${sep}'[REDACTED]'`;
      return `${key}${q}${sep}[REDACTED]`;
    }
  );
}

function hasEmbeddedCredentialOrVault(text: string): boolean {
  const clean = stripControlsAndBidi(text);
  if (!clean) return false;
  if (/\.vibecode-vault/i.test(clean)) return true;
  if (clean.search(URL_BASIC_AUTH_RE) >= 0) return true;
  if (hasAuthSchemeValue(clean)) return true;
  return false;
}

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");

  const filterParams = (entries: Iterable<[string, string]>): string => {
    const safeParams = new URLSearchParams();
    for (const [k, v] of entries) {
      const cleanK = stripControlsAndBidi(k).trim();
      if (!cleanK || isForbiddenKey(cleanK) || isSensitiveQueryName(cleanK)) continue;
      if (hasEmbeddedCredentialOrVault(cleanK) || hasEmbeddedCredentialOrVault(v)) continue;
      const scrubbedVal = scrubSecrets(v);
      if (/\[REDACTED/i.test(scrubbedVal)) continue;
      safeParams.append(cleanK, scrubbedVal);
    }
    return safeParams.toString();
  };

  const isProtoRelative = withoutAuth.startsWith("//");

  try {
    const parsed = new URL(isProtoRelative ? `https:${withoutAuth}` : withoutAuth);
    if (!isProtoRelative && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "[REDACTED_URL]";
    }
    parsed.username = "";
    parsed.password = "";
    const serialized = filterParams(parsed.searchParams.entries());
    parsed.search = serialized ? `?${serialized}` : "";
    parsed.hash = "";
    if (isProtoRelative) {
      const basePath = parsed.pathname === "/" && !parsed.search && !withoutAuth.endsWith("/") ? "" : parsed.pathname;
      return `//${parsed.host}${basePath}${parsed.search}`;
    }
    const formatted = parsed.toString();
    // Preserve compact origin form when original had no trailing slash on root path.
    if (parsed.pathname === "/" && !parsed.search && !withoutAuth.endsWith("/")) {
      return formatted.replace(/\/$/, "");
    }
    return formatted;
  } catch {
    const cleanFallback = withoutAuth.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/|\/\/)[^/?#\s"'`<>]*@+/, "$1");
    if (!/^(?:https?:)?\/\//i.test(cleanFallback)) {
      return "[REDACTED_URL]";
    }
    const hashIdx = cleanFallback.indexOf("#");
    const noHash = hashIdx >= 0 ? cleanFallback.slice(0, hashIdx) : cleanFallback;
    const qIdx = noHash.indexOf("?");
    if (qIdx < 0) return noHash;
    const basePart = noHash.slice(0, qIdx);
    const serialized = filterParams(new URLSearchParams(noHash.slice(qIdx + 1)).entries());
    return serialized ? `${basePart}?${serialized}` : basePart;
  }
}

function scrubSecrets(raw: string): string {
  const noVault = redactVaultPaths(raw);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noSensQuery = noBasicAuth.replace(
    INLINE_SENSITIVE_QUERY_RE,
    (match, sep: string, key: string) =>
      isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
  );
  // Scheme-before-header redaction ensures Digest (kv-first), Bearer, Basic, Token, ApiKey are scrubbed first.
  const noDigest = noSensQuery.replace(INLINE_DIGEST_RE, "$1 [REDACTED]");
  const noBearer = noDigest.replace(INLINE_BEARER_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  const noCookie = noScheme.replace(INLINE_COOKIE_RE, "$1: [REDACTED]");
  const noSensHeader = noCookie.replace(INLINE_SENSITIVE_HEADER_RE, "$1: [REDACTED]");
  const noKv = scrubInlineKvSecrets(noSensHeader);
  return noKv.replace(BARE_SECRET_TOKEN_RE, "[REDACTED]");
}

function sanitizeUntrustedSingleLine(raw: string, maxLen: number): string {
  const noControls = stripControlsAndBidi(String(raw));
  const noExpr = stripUntrustedExpressions(noControls);
  const scrubbed = scrubSecrets(noExpr);
  const cleaned = stripUntrustedExpressions(scrubbed)
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen)).trim();
}

function sanitizeMakefileComment(raw: string): string {
  return sanitizeUntrustedSingleLine(raw, MAX_TITLE_LEN)
    .replace(/\\+$/, "")
    .trim();
}

function escapeMakeDollar(raw: string): string {
  return raw.replace(/\$/g, () => "$$");
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

function makefileShellSingleQuote(raw: string): string {
  // Double any `$` for Make before single-quoting for POSIX sh.
  return escapeMakeDollar(shellSingleQuote(raw));
}

function validateNodeVersion(raw: unknown): string {
  if (raw === undefined) return DEFAULT_NODE_VERSION;
  if (typeof raw !== "string") {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportCiPipeline option \"nodeVersion\" must be a valid Node.js version string (e.g. \"22\" or \"20.18.0\")."
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportCiPipeline option \"nodeVersion\" must be a valid Node.js version string (e.g. \"22\" or \"20.18.0\")."
    );
  }
  const match = SAFE_NODE_VERSION_RE.exec(trimmed);
  if (!match) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Invalid nodeVersion "${sanitizeUntrustedSingleLine(trimmed, 40)}". Expected a numeric Node.js version such as "22" or "20.18.0".`
    );
  }
  return match[1];
}

function sanitizeTargetOption(
  rawTarget: string | undefined,
  warnings: string[]
): string | undefined {
  if (rawTarget === undefined) return undefined;
  const trimmed = String(rawTarget).trim();
  if (!trimmed) return undefined;

  const compactRaw = stripControlsAndBidi(trimmed).replace(/\s+/g, "");
  if (/^(?:javascript|data|vbscript):/i.test(compactRaw)) {
    warnings.push(
      "Rejected unsafe URI scheme in target option; falling back to VIBECODE_TARGET environment variable."
    );
    return undefined;
  }

  const cleaned = sanitizeUntrustedSingleLine(trimmed, MAX_TARGET_LEN);
  if (
    !cleaned ||
    cleaned === "[REDACTED]" ||
    /\[REDACTED_VAULT\]/i.test(cleaned) ||
    /\[REDACTED_URL\]/i.test(cleaned) ||
    /^(?:javascript|data|vbscript):/i.test(cleaned)
  ) {
    warnings.push(
      "Rejected unsafe or fully redacted target option; falling back to VIBECODE_TARGET environment variable."
    );
    return undefined;
  }
  return cleaned;
}

function fileMetadataFor(format: CiExportFormat): {
  fileExtension: string;
  defaultFileName: string;
} {
  switch (format) {
    case "github-actions":
      return { fileExtension: ".yml", defaultFileName: "vibecode-parity.yml" };
    case "gitlab-ci":
      return { fileExtension: ".yml", defaultFileName: ".gitlab-ci.yml" };
    case "makefile":
      return { fileExtension: ".mk", defaultFileName: "Makefile.vibecode" };
  }
}

function buildVerifyCommand(
  target: string | undefined,
  strict: boolean,
  cache: boolean,
  sliceArg?: string
): string {
  const parts = ["npx vibecode-anything verify"];
  if (target) {
    parts.push(`--target ${shellSingleQuote(target)}`);
  } else {
    parts.push('--target "${VIBECODE_TARGET}"');
  }
  if (sliceArg) {
    parts.push(`--slice ${sliceArg}`);
  }
  if (strict) {
    parts.push("--strict");
  }
  if (cache) {
    parts.push("--cache");
  }
  parts.push("--pretty");
  return parts.join(" ");
}

function emitGithubActions(model: NormalizedCiModel): string {
  const verifyCmd = buildVerifyCommand(model.target, model.strict, model.cache);
  const lintCmd = `npx vibecode-anything lint${model.strict ? " --strict" : ""} --pretty`;

  const jobEnv: Record<string, string> = {};
  if (!model.target) {
    jobEnv.VIBECODE_TARGET = "${{ vars.VIBECODE_TARGET }}";
  }
  jobEnv.VIBECODE_AUTH_TOKEN = "${{ secrets.VIBECODE_AUTH_TOKEN }}";
  jobEnv.VIBECODE_API_KEY = "${{ secrets.VIBECODE_API_KEY }}";

  const setupNodeWith: Record<string, string> = {
    "node-version": model.nodeVersion
  };
  if (model.cache) {
    setupNodeWith.cache = "npm";
  }

  const paritySteps: Array<Record<string, unknown>> = [
    {
      name: "Checkout repository",
      uses: "actions/checkout@v4"
    },
    {
      name: "Setup Node.js",
      uses: "actions/setup-node@v4",
      with: setupNodeWith
    }
  ];

  if (model.cache) {
    paritySteps.push({
      name: "Cache vibecode verification state",
      uses: "actions/cache@v4",
      with: {
        path: ".vibecode/cache",
        key: "vibecode-cache-${{ runner.os }}-${{ hashFiles('.vibecode/contract.json') }}",
        "restore-keys": "vibecode-cache-${{ runner.os }}-"
      }
    });
  }

  paritySteps.push(
    {
      name: "Install dependencies",
      run: "npm ci || npm install"
    },
    {
      name: "Lint contract",
      run: lintCmd
    },
    {
      name: "Verify contract parity",
      id: "verify",
      run: verifyCmd
    },
    {
      name: "Generate parity reports",
      if: "always()",
      run: REPORT_COMMAND
    },
    {
      name: "Upload parity artifacts",
      if: "always()",
      uses: "actions/upload-artifact@v4",
      with: {
        name: "vibecode-parity-reports",
        path: REPORT_ARTIFACT_PATHS.join("\n"),
        "if-no-files-found": "warn"
      }
    }
  );

  const jobs: Record<string, unknown> = {
    parity: {
      name: "Verify Contract Parity",
      "runs-on": "ubuntu-latest",
      env: jobEnv,
      steps: paritySteps
    }
  };

  if (model.slices.length > 0) {
    const sliceIds = model.slices.map((s) => s.id);
    const sliceEnv: Record<string, string> = {
      ...jobEnv,
      VIBECODE_SLICE: "${{ matrix.slice }}"
    };
    const sliceVerifyCmd = buildVerifyCommand(
      model.target,
      model.strict,
      model.cache,
      '"${VIBECODE_SLICE}"'
    );

    const sliceSteps: Array<Record<string, unknown>> = [
      {
        name: "Checkout repository",
        uses: "actions/checkout@v4"
      },
      {
        name: "Setup Node.js",
        uses: "actions/setup-node@v4",
        with: setupNodeWith
      },
      {
        name: "Install dependencies",
        run: "npm ci || npm install"
      },
      {
        name: "Verify contract slice",
        run: sliceVerifyCmd
      }
    ];

    jobs["verify-slices"] = {
      name: "Verify Slice (${{ matrix.slice }})",
      "runs-on": "ubuntu-latest",
      needs: ["parity"],
      strategy: {
        "fail-fast": false,
        matrix: {
          slice: sliceIds
        }
      },
      env: sliceEnv,
      steps: sliceSteps
    };
  }

  const workflow: Record<string, unknown> = {
    name: model.title,
    on: {
      push: {
        branches: ["main"]
      },
      pull_request: {
        branches: ["main"]
      },
      workflow_dispatch: {}
    },
    permissions: {
      contents: "read"
    },
    concurrency: {
      group: "vibecode-parity-${{ github.ref }}",
      "cancel-in-progress": true
    },
    jobs
  };

  const headerLines = [
    "# Generated by vibecode-anything ci-export (github-actions)",
    `# Workflow: ${model.title}`,
    `# Domains: ${model.domainSummary.length > 0 ? model.domainSummary.join(", ") : "none"}`,
    `# Visible invariants: ${model.invariantCount}`
  ];

  return `${headerLines.join("\n")}\n${serializeYaml(workflow)}`;
}

function emitGitlabCi(model: NormalizedCiModel): string {
  const verifyCmd = buildVerifyCommand(model.target, model.strict, model.cache);
  const lintCmd = `npx vibecode-anything lint${model.strict ? " --strict" : ""} --pretty`;

  const variables: Record<string, string> = {
    VIBECODE_STRICT: model.strict ? "true" : "false"
  };
  if (model.cache) {
    variables.VIBECODE_CACHE = "true";
  }

  const doc: Record<string, unknown> = {
    image: `node:${model.nodeVersion}-alpine`,
    stages: ["lint", "verify"],
    variables
  };

  if (model.cache) {
    doc.cache = {
      key: "vibecode-${CI_COMMIT_REF_SLUG}",
      paths: ["node_modules/", ".vibecode/cache/"]
    };
  }

  doc["vibecode-lint"] = {
    stage: "lint",
    script: ["npm ci || npm install", lintCmd]
  };

  doc["vibecode-parity"] = {
    stage: "verify",
    script: [
      "npm ci || npm install",
      "set +e",
      verifyCmd,
      "VERIFY_EXIT=$?",
      `${REPORT_COMMAND} || true`,
      "exit $VERIFY_EXIT"
    ],
    artifacts: {
      when: "always",
      paths: [...REPORT_ARTIFACT_PATHS],
      reports: {
        junit: ".vibecode/junit.xml"
      }
    }
  };

  if (model.slices.length > 0) {
    const sliceVerifyCmd = buildVerifyCommand(
      model.target,
      model.strict,
      model.cache,
      '"${VIBECODE_SLICE}"'
    );
    doc["vibecode-parity-slices"] = {
      stage: "verify",
      parallel: {
        matrix: [
          {
            VIBECODE_SLICE: model.slices.map((s) => s.id)
          }
        ]
      },
      script: ["npm ci || npm install", sliceVerifyCmd]
    };
  }

  const headerLines = [
    "# Generated by vibecode-anything ci-export (gitlab-ci)",
    `# Pipeline: ${model.title}`,
    `# Domains: ${model.domainSummary.length > 0 ? model.domainSummary.join(", ") : "none"}`,
    `# Visible invariants: ${model.invariantCount}`,
    "# Configure secrets (VIBECODE_AUTH_TOKEN, VIBECODE_API_KEY) as masked GitLab CI/CD Variables."
  ];

  return `${headerLines.join("\n")}\n${serializeYaml(doc)}`;
}

function emitMakefile(model: NormalizedCiModel): string {
  const safeTitle = sanitizeMakefileComment(model.title) || DEFAULT_TITLE;
  const quotedTitle = makefileShellSingleQuote(safeTitle);
  const safeMakeVarTitle = quotedTitle.replace(/#/g, "\\#");
  const domainsLabel =
    model.domainSummary.length > 0
      ? sanitizeMakefileComment(model.domainSummary.join(", ")) || "none"
      : "none";

  const verifyFlagsParts: string[] = [];
  if (model.strict) verifyFlagsParts.push("--strict");
  if (model.cache) verifyFlagsParts.push("--cache");
  const verifyFlagsSuffix =
    verifyFlagsParts.length > 0 ? ` ${verifyFlagsParts.join(" ")}` : "";
  const strictVerifyFlagsSuffix = model.cache ? " --strict --cache" : " --strict";
  const lintFlagsSuffix = model.strict ? " --strict" : "";

  const targetResolveExpr = (flagsSuffix: string): string => {
    if (model.target) {
      const quotedTarget = makefileShellSingleQuote(model.target);
      return (
        `\t@printf '[vibecode] %s\\n' ${quotedTitle}; ` +
        'target="$${VIBECODE_TARGET:-}"; ' +
        `if [ -z "$$target" ]; then target=${quotedTarget}; fi; ` +
        `$(VIBECODE_BIN) verify --target "$$target"${flagsSuffix} --pretty`
      );
    }
    return (
      `\t@printf '[vibecode] %s\\n' ${quotedTitle}; ` +
      'if [ -z "$${VIBECODE_TARGET:-}" ]; then echo "Error: set VIBECODE_TARGET" >&2; exit 2; fi; ' +
      '$(VIBECODE_BIN) verify --target "$${VIBECODE_TARGET}"' + `${flagsSuffix} --pretty`
    );
  };

  const lines: string[] = [
    "# Generated by vibecode-anything ci-export (makefile)",
    `# Pipeline: ${safeTitle}`,
    `# Domains: ${domainsLabel}`,
    `# Visible invariants: ${model.invariantCount}`,
    `# Node.js: ${model.nodeVersion}`,
    "",
    "VIBECODE_BIN ?= npx vibecode-anything",
    `VIBECODE_TITLE := ${safeMakeVarTitle}`,
    `VIBECODE_NODE_VERSION := ${model.nodeVersion}`,
    "",
    ".PHONY: verify verify-strict report lint clean",
    "",
    "verify:",
    targetResolveExpr(verifyFlagsSuffix),
    "",
    "verify-strict:",
    targetResolveExpr(strictVerifyFlagsSuffix),
    "",
    "report:",
    `\t$(VIBECODE_BIN) report --out .vibecode/report.html --sarif .vibecode/results.sarif --junit .vibecode/junit.xml --badge .vibecode/parity-badge.svg --markdown .vibecode/pr-comment.md`,
    "",
    "lint:",
    `\t$(VIBECODE_BIN) lint${lintFlagsSuffix} --pretty`,
    "",
    "clean:",
    "\trm -rf .vibecode/report.html .vibecode/results.sarif .vibecode/junit.xml .vibecode/parity-badge.svg .vibecode/pr-comment.md .vibecode/cache"
  ];

  if (model.slices.length > 0) {
    const quotedSlices = model.slices
      .map((s) => makefileShellSingleQuote(s.id))
      .join(" ");
    const sliceRecipe = model.target
      ? '\t@target="$${VIBECODE_TARGET:-}"; ' +
        `if [ -z "$$target" ]; then target=${makefileShellSingleQuote(model.target)}; fi; ` +
        `for slice in ${quotedSlices}; do printf '[vibecode] slice: %s\\n' "$$slice"; $(VIBECODE_BIN) verify --target "$$target" --slice "$$slice"${verifyFlagsSuffix} --pretty || exit $$?; done`
      : '\t@if [ -z "$${VIBECODE_TARGET:-}" ]; then echo "Error: set VIBECODE_TARGET" >&2; exit 2; fi; ' +
        `for slice in ${quotedSlices}; do printf '[vibecode] slice: %s\\n' "$$slice"; ` +
        '$(VIBECODE_BIN) verify --target "$${VIBECODE_TARGET}" --slice "$$slice"' +
        `${verifyFlagsSuffix} --pretty || exit $$?; done`;

    lines.push("", ".PHONY: verify-slices", "", "verify-slices:", sliceRecipe);
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Compile a ContractV02 into a zero-dependency CI/CD parity pipeline
 * (`github-actions`, `gitlab-ci`, or `makefile`) with 100% holdout invisibility
 * and hardened secret/injection sanitization.
 */
export function exportCiPipeline(
  contract: ContractV02,
  options: ExportCiOptions = {}
): ExportCiResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportCiPipeline requires a valid contract object with an invariants array.",
      { fallbackHint: "Load or normalize a ContractV02 object before exporting a CI pipeline." }
    );
  }

  if (options !== undefined && !isRecord(options)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportCiPipeline options must be a plain object when provided.",
      { fallbackHint: 'Pass an options object such as { format: "github-actions" } or omit options.' }
    );
  }
  const opts: ExportCiOptions = options ?? {};

  const formatRaw = opts.format ?? DEFAULT_FORMAT;
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported CI export format "${sanitizeUntrustedSingleLine(String(formatRaw), 48)}". Supported formats: github-actions, gitlab-ci, makefile.`,
      { fallbackHint: 'Pass format: "github-actions", "gitlab-ci", or "makefile".' }
    );
  }
  const format = formatRaw as CiExportFormat;
  const strict = opts.strict === true;
  const cache = opts.cache === true;
  const nodeVersion = validateNodeVersion(opts.nodeVersion);

  const warnings: string[] = [];

  const contractNameRaw =
    isRecord(contract.target) &&
    typeof contract.target.name === "string" &&
    contract.target.name.trim()
      ? contract.target.name.trim()
      : "";
  const contractName = sanitizeUntrustedSingleLine(contractNameRaw, MAX_TITLE_LEN);

  const rawTitle =
    typeof opts.title === "string" && opts.title.trim()
      ? opts.title.trim()
      : contractName
        ? `${contractName} Parity`
        : DEFAULT_TITLE;
  const title = sanitizeUntrustedSingleLine(rawTitle, MAX_TITLE_LEN) || DEFAULT_TITLE;

  const target = sanitizeTargetOption(opts.target, warnings);

  // 100% Holdout Invisibility: holdout invariants never contribute to counts, domains, slices, or warnings.
  const visibleInvariantIds = new Set<string>();
  const domainSet = new Set<string>();
  let visibleCount = 0;

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;
    if (inv.holdout === true) continue;

    visibleCount += 1;
    if (typeof inv.id === "string" && inv.id.trim()) {
      visibleInvariantIds.add(inv.id.trim());
    }
    if (typeof inv.domain === "string" && inv.domain.trim()) {
      const cleanDomain = sanitizeUntrustedSingleLine(inv.domain.trim(), 32).toLowerCase();
      if (cleanDomain && !isForbiddenKey(cleanDomain) && !cleanDomain.includes("[redacted")) {
        domainSet.add(cleanDomain);
      }
    }
  }

  const domainSummary = [...domainSet].sort();

  // 100% Holdout Invisibility for slices: drop any slice that contains zero visible invariants.
  const slices: NormalizedSlice[] = [];
  const seenSliceIds = new Set<string>();
  if (Array.isArray(contract.slices)) {
    for (const rawSlice of contract.slices) {
      if (!isRecord(rawSlice)) continue;
      if (!Array.isArray(rawSlice.invariantIds)) continue;
      const hasVisibleInvariant = rawSlice.invariantIds.some(
        (id) => typeof id === "string" && visibleInvariantIds.has(id.trim())
      );
      if (!hasVisibleInvariant) continue;

      const rawId = typeof rawSlice.id === "string" ? rawSlice.id : "";
      const cleanId = sanitizeUntrustedSingleLine(rawId, MAX_SLICE_ID_LEN);
      if (
        !cleanId ||
        isForbiddenKey(cleanId) ||
        seenSliceIds.has(cleanId) ||
        cleanId === "[REDACTED]" ||
        cleanId === "[REDACTED_VAULT]" ||
        cleanId === "[REDACTED_URL]"
      ) {
        continue;
      }
      seenSliceIds.add(cleanId);

      const rawSliceTitle = typeof rawSlice.title === "string" ? rawSlice.title : cleanId;
      const cleanSliceTitle =
        sanitizeUntrustedSingleLine(rawSliceTitle, MAX_TITLE_LEN) || cleanId;
      slices.push({ id: cleanId, title: cleanSliceTitle });
    }
  }

  if (visibleCount === 0) {
    warnings.push("No visible invariants found in contract.");
  }

  const dedupedWarnings = [...new Set(warnings)];

  const model: NormalizedCiModel = {
    format,
    title,
    ...(target ? { target } : {}),
    strict,
    cache,
    nodeVersion,
    invariantCount: visibleCount,
    domainSummary,
    slices,
    warnings: dedupedWarnings
  };

  let content: string;
  if (format === "github-actions") {
    content = emitGithubActions(model);
  } else if (format === "gitlab-ci") {
    content = emitGitlabCi(model);
  } else {
    content = emitMakefile(model);
  }

  const { fileExtension, defaultFileName } = fileMetadataFor(format);

  return {
    format,
    content,
    fileExtension,
    defaultFileName,
    invariantCount: visibleCount,
    domainSummary,
    sliceIds: slices.map((s) => s.id),
    warnings: dedupedWarnings
  };
}

/**
 * Generate and atomically write a CI/CD parity pipeline to disk (temp file + rename).
 */
export function writeCiPipeline(
  contract: ContractV02,
  outPath: string,
  options: ExportCiOptions = {}
): ExportCiResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeCiPipeline requires a valid non-empty outPath without NUL bytes.",
      { fallbackHint: "Pass a file path such as .github/workflows/vibecode-parity.yml." }
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Cannot write CI pipeline: "${sanitizeUntrustedSingleLine(resolvedOut, 240)}" is a directory.`,
      { fallbackHint: "Pass a file path rather than a directory." }
    );
  }

  const result = exportCiPipeline(contract, options);
  const parentDir = path.dirname(resolvedOut);
  fs.mkdirSync(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolvedOut)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );

  try {
    fs.writeFileSync(tmpPath, result.content, "utf8");
    fs.renameSync(tmpPath, resolvedOut);
  } catch (err: unknown) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return {
    ...result,
    outPath: resolvedOut
  };
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

/**
 * Format a concise, sanitized terminal summary for a CI pipeline export result.
 */
export function formatPrettyCiExport(
  result: ExportCiResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[CI EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmtLabel =
    result.format === "github-actions"
      ? "GitHub Actions"
      : result.format === "gitlab-ci"
        ? "GitLab CI"
        : "Makefile";
  const safeExt = sanitizeUntrustedSingleLine(result.fileExtension || "", 16);
  const safeDefaultName = sanitizeUntrustedSingleLine(result.defaultFileName || "", 64);
  lines.push(
    `${banner} ${style(fmtLabel, ANSI.bold, useColor)} (${safeExt}, ${safeDefaultName})`
  );

  const effectiveOut =
    (typeof outPath === "string" && outPath.trim()) ||
    (typeof result.outPath === "string" && result.outPath.trim()) ||
    "";
  if (effectiveOut) {
    lines.push(`Output:          ${sanitizeUntrustedSingleLine(effectiveOut, 240)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const invCount = Number.isInteger(result.invariantCount) && result.invariantCount >= 0
    ? result.invariantCount
    : 0;
  const invLabel = style(
    `${invCount} ${invCount === 1 ? "invariant" : "invariants"}`,
    invCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );

  const safeDomains = Array.isArray(result.domainSummary)
    ? result.domainSummary
        .map((d) => sanitizeUntrustedSingleLine(String(d), 32))
        .filter(Boolean)
    : [];
  const safeSlices = Array.isArray(result.sliceIds)
    ? result.sliceIds
        .map((s) => sanitizeUntrustedSingleLine(String(s), MAX_SLICE_ID_LEN))
        .filter(Boolean)
    : [];

  const summaryParts = [
    invLabel,
    `domains: ${safeDomains.length > 0 ? safeDomains.join(", ") : "none"}`
  ];
  if (safeSlices.length > 0) {
    summaryParts.push(`${safeSlices.length} ${safeSlices.length === 1 ? "slice" : "slices"}`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (safeSlices.length > 0) {
    const shown = safeSlices.slice(0, MAX_PRETTY_SLICES).join(", ");
    const extra =
      safeSlices.length > MAX_PRETTY_SLICES
        ? ` (+${safeSlices.length - MAX_PRETTY_SLICES} more)`
        : "";
    lines.push(`Slices:          ${shown}${extra}`);
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(
        `  - ${style(sanitizeUntrustedSingleLine(String(warning), 200), ANSI.yellow, useColor)}`
      );
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
