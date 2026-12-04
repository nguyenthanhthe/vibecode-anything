import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonSchema } from "./types.js";

export type GraphqlExportFormat = "sdl" | "introspection";

export interface ExportGraphqlOptions {
  format?: GraphqlExportFormat;
  title?: string;
  includeRestFallback?: boolean;
  includeSkippedComments?: boolean;
}

export interface ExportGraphqlResult {
  format: GraphqlExportFormat;
  suggestedFilename: string;
  content: string;
  exportedCount: number;
  skippedCount: number;
  warnings: string[];
  queryFields: string[];
  mutationFields: string[];
  typeNames: string[];
  outPath?: string;
}

const VALID_FORMATS = new Set<string>(["sdl", "introspection"]);
const MAX_SCHEMA_DEPTH = 12;
const MAX_OBJECT_FIELDS = 100;
const MAX_ENUM_VALUES = 100;
const MAX_PRETTY_ITEMS = 20;
const MAX_PRETTY_WARNINGS = 10;

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const BUILTIN_SCALARS = new Set<string>(["String", "Int", "Float", "Boolean", "ID"]);
const BUILTIN_SCALAR_ORDER = ["String", "Int", "Float", "Boolean", "ID"] as const;

const GRAPHQL_RESERVED_TYPE_NAMES = new Set<string>([
  "Query",
  "Mutation",
  "Subscription",
  "String",
  "Int",
  "Float",
  "Boolean",
  "ID",
  "schema",
  "type",
  "interface",
  "union",
  "enum",
  "input",
  "scalar",
  "directive",
  "extend",
  "implements",
  "repeatable",
  "on",
  "true",
  "false",
  "null"
]);

const GRAPHQL_FORBIDDEN_ENUM_VALUES = new Set<string>(["true", "false", "null"]);
const SUPPORTED_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
const MUTATING_HTTP_METHODS = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);

const EXTRA_SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|token|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session[-_]?id|jwt|(?:^|[-_])auth(?:$|[-_]))/i;

const EXTRA_SENSITIVE_QUERY_RE =
  /(?:token|api[-_]?key|apikey|secret|password|passwd|passphrase|jwt|session[-_]?id|private[-_]?key|authorization|cookie|csrf|xsrf|bearer|credential|(?:^|[-_])(?:auth|sig|signature)(?:$|[-_]))/i;

// Careful not to false-positive on normal domain words like `author` or `authors`.
const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf|auth(?:orization|entication|[_-]?(?:token|header|key|secret|code|pass))|(?:^|[_-])auth(?:$|[_-]))/i;

const AUTH_SCHEME_VALUE_RE = /^(?:\s*(?:bearer|basic|token|digest|apikey)\s+\S+)|\bbearer\s+\S+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE =
  /\b([bB][aA][sS][iI][cC])\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[A-Z]))[A-Za-z0-9._~+/=-]{6,}/g;
const INLINE_SCHEME_TOKEN_RE =
  /\b([tT][oO][kK][eE][nN]|[aA][pP][iI][kK][eE][yY])\s+(?=[A-Za-z0-9._~+/=:-]*(?:[0-9._~+/=:-]|[A-Z]))[A-Za-z0-9._~+/=:-]{6,}/g;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{6,})/gi;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s,\r\n;]+)*|(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+(?:\[REDACTED\]|[^\s,;]+)|[^\s,;]+))/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#]+)=([^&\s#]+)/g;
const INLINE_SENSITIVE_ENV_RE =
  /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;`"']+)/g;

const GRAPHQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

type NamedTypeKind = "OBJECT" | "INPUT_OBJECT" | "ENUM" | "SCALAR";

interface GqlTypeRef {
  kind: "NAMED" | "NON_NULL" | "LIST";
  name?: string;
  ofType?: GqlTypeRef;
}

interface GqlArg {
  name: string;
  type: GqlTypeRef;
  description?: string;
}

interface GqlField {
  name: string;
  args: GqlArg[];
  type: GqlTypeRef;
  description?: string;
}

interface GqlInputField {
  name: string;
  type: GqlTypeRef;
  description?: string;
}

interface GqlNamedType {
  kind: NamedTypeKind;
  name: string;
  description?: string;
  fields?: GqlField[];
  inputFields?: GqlInputField[];
  enumValues?: string[];
}

type OpTokenKind = "NAME" | "INT" | "FLOAT" | "STRING" | "PUNCT" | "EOF";

interface OpToken {
  kind: OpTokenKind;
  value: string;
}

type LiteralAst =
  | { kind: "VARIABLE"; name: string }
  | { kind: "INT"; value: number }
  | { kind: "FLOAT"; value: number }
  | { kind: "STRING"; value: string }
  | { kind: "BOOLEAN"; value: boolean }
  | { kind: "NULL" }
  | { kind: "ENUM"; value: string }
  | { kind: "LIST"; values: LiteralAst[] }
  | { kind: "OBJECT"; fields: Array<{ name: string; value: LiteralAst }> };

interface SelectionAst {
  name: string;
  alias?: string;
  args: Array<{ name: string; value: LiteralAst }>;
  children: SelectionAst[];
}

interface ParsedOperationDoc {
  operationKind: "query" | "mutation" | "subscription";
  operationName?: string;
  variables: Map<string, GqlTypeRef>;
  selections: SelectionAst[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || EXTRA_SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  const trimmed = String(name).trim();
  return (
    isSensitiveQueryParam(trimmed) ||
    EXTRA_SENSITIVE_QUERY_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed)
  );
}

function isSecretFieldName(name: string): boolean {
  const trimmed = String(name).trim();
  if (!trimmed) return false;
  return (
    SECRET_FIELD_NAME_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed) ||
    isSensitiveQueryName(trimmed)
  );
}

function hasAuthSchemeValue(value: string): boolean {
  return AUTH_SCHEME_VALUE_RE.test(value);
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT_PATH]");
}

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");
  try {
    const parsed = new URL(withoutAuth);
    parsed.username = "";
    parsed.password = "";
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (hasAuthSchemeValue(v)) continue;
      safeParams.append(k, redactVaultPaths(v));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return withoutAuth
      .replace(/#.*$/, "")
      .replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, key: string) =>
        isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
      );
  }
}

function sanitizeText(raw: string): string {
  const noNul = raw.replace(/\0/g, "");
  const noVault = redactVaultPaths(noNul);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noSensQuery = noBasicAuth.replace(
    INLINE_SENSITIVE_QUERY_RE,
    (match, sep: string, key: string) =>
      isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
  );
  const noBearer = noSensQuery.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  const noDigest = noScheme.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
  const noSensHeader = noDigest.replace(INLINE_SENSITIVE_HEADER_RE, (_m, cookieHdr, otherHdr) =>
    `${cookieHdr || otherHdr}: [REDACTED]`
  );
  return noSensHeader.replace(INLINE_SENSITIVE_ENV_RE, (match, key: string) =>
    isSecretFieldName(key) ? `${key}=[REDACTED]` : match
  );
}

function sanitizeSingleLineText(raw: string): string {
  return sanitizeText(raw)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeDescription(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeSingleLineText(raw);
  if (!cleaned) return undefined;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function formatSdlString(text: string): string {
  const clean = sanitizeSingleLineText(text);
  // Single-line double-quoted GraphQL string; JSON.stringify escapes every `"` and `\`
  // so neither `"` nor `"""` can ever break out of the string literal.
  return JSON.stringify(clean).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function splitIdentifierWords(raw: string): string[] {
  const cleaned = sanitizeSingleLineText(raw);
  if (!cleaned) return [];
  return cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function toCamelCase(raw: string, fallback = "field"): string {
  const words = splitIdentifierWords(raw);
  if (words.length === 0) return fallback;
  const joined = words
    .map((w, idx) => {
      const lower = w.toLowerCase();
      if (idx === 0) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join("");
  return sanitizeFieldIdentifier(joined, fallback);
}

function toPascalCase(raw: string, fallback = "Payload"): string {
  const words = splitIdentifierWords(raw);
  if (words.length === 0) return fallback;
  const joined = words
    .map((w) => {
      const lower = w.toLowerCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join("");
  return sanitizeTypeIdentifier(joined, fallback);
}

function sanitizeFieldIdentifier(raw: string, fallback = "field"): string {
  const cleaned = sanitizeSingleLineText(raw);
  if (!cleaned || isForbiddenKey(cleaned)) return fallback;
  let ident = cleaned.replace(/[^A-Za-z0-9_]+/g, "_");
  // GraphQL forbids `__` prefix (introspection reserved)
  ident = ident.replace(/^_+/, (m) => (m.length >= 2 ? "_" : m));
  if (!ident || ident === "_") return fallback;
  if (/^[0-9]/.test(ident)) {
    ident = `f_${ident}`;
  }
  if (ident.startsWith("__")) {
    ident = `f_${ident.replace(/^_+/, "") || "field"}`;
  }
  if (isForbiddenKey(ident) || !GRAPHQL_IDENTIFIER_RE.test(ident)) {
    return fallback;
  }
  return ident;
}

function sanitizeTypeIdentifier(raw: string, fallback = "Payload"): string {
  const cleaned = sanitizeSingleLineText(raw);
  if (!cleaned || isForbiddenKey(cleaned)) return fallback;
  let ident = cleaned.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+/, "");
  if (!ident) return fallback;
  if (/^[0-9]/.test(ident)) {
    ident = `T_${ident}`;
  }
  ident = ident.charAt(0).toUpperCase() + ident.slice(1);
  if (ident.startsWith("__")) {
    ident = `T_${ident.replace(/^_+/, "") || "Type"}`;
  }
  if (isForbiddenKey(ident) || !GRAPHQL_IDENTIFIER_RE.test(ident)) {
    return fallback;
  }
  if (GRAPHQL_RESERVED_TYPE_NAMES.has(ident)) {
    ident = `${ident}Payload`;
  }
  return ident;
}

function containsEmbeddedJsonOrSecretKv(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") return true;
    } catch {
      // fall through to key=value / secret checks
    }
  }
  const hasSecretKv = (s: string): boolean => {
    let found = false;
    s.replace(INLINE_SENSITIVE_ENV_RE, (match, key: string) => {
      if (isSecretFieldName(key)) found = true;
      return match;
    });
    return found;
  };
  return hasSecretKv(raw);
}

function sanitizeEnumValueIdentifier(raw: string): string | null {
  if (containsEmbeddedJsonOrSecretKv(raw)) return null;
  const cleaned = sanitizeSingleLineText(raw);
  if (!cleaned || isForbiddenKey(cleaned)) return null;
  if (GRAPHQL_FORBIDDEN_ENUM_VALUES.has(cleaned)) return null;
  if (GRAPHQL_IDENTIFIER_RE.test(cleaned) && !cleaned.startsWith("__")) {
    return cleaned;
  }
  let ident = cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  if (!ident) return null;
  if (/^[0-9]/.test(ident)) {
    ident = `V_${ident}`;
  }
  if (ident.startsWith("__")) {
    ident = `V_${ident.replace(/^_+/, "")}`;
  }
  if (
    !ident ||
    isForbiddenKey(ident) ||
    GRAPHQL_FORBIDDEN_ENUM_VALUES.has(ident) ||
    !GRAPHQL_IDENTIFIER_RE.test(ident)
  ) {
    return null;
  }
  return ident;
}

function isIdLikeFieldName(name: string): boolean {
  return name === "id" || name.endsWith("Id") || name.endsWith("_id");
}

function nonNull(ref: GqlTypeRef): GqlTypeRef {
  return ref.kind === "NON_NULL" ? ref : { kind: "NON_NULL", ofType: ref };
}

function listOf(ref: GqlTypeRef): GqlTypeRef {
  return { kind: "LIST", ofType: ref };
}

function namedType(name: string): GqlTypeRef {
  return { kind: "NAMED", name };
}

function unwrapNullable(ref: GqlTypeRef): GqlTypeRef {
  return ref.kind === "NON_NULL" && ref.ofType ? ref.ofType : ref;
}

function unwrapNamedTypeName(ref: GqlTypeRef): string {
  let cur: GqlTypeRef | undefined = ref;
  let guard = 0;
  while (cur && guard < 32) {
    if (cur.kind === "NAMED") return cur.name || "String";
    cur = cur.ofType;
    guard += 1;
  }
  return "String";
}

function renderTypeRefSdl(ref: GqlTypeRef, depth = 0): string {
  if (depth > 32) return "String";
  if (ref.kind === "NON_NULL" && ref.ofType) {
    return `${renderTypeRefSdl(ref.ofType, depth + 1)}!`;
  }
  if (ref.kind === "LIST" && ref.ofType) {
    return `[${renderTypeRefSdl(ref.ofType, depth + 1)}]`;
  }
  return ref.name || "String";
}

function typeSignature(def: GqlNamedType): string {
  if (def.kind === "SCALAR") return `SCALAR:${def.name}`;
  if (def.kind === "ENUM") {
    return `ENUM:${(def.enumValues || []).join(",")}`;
  }
  if (def.kind === "INPUT_OBJECT") {
    const parts = (def.inputFields || [])
      .map((f) => `${f.name}:${renderTypeRefSdl(f.type)}`)
      .sort();
    return `INPUT:${parts.join(";")}`;
  }
  const parts = (def.fields || [])
    .map((f) => {
      const argSig = f.args.map((a) => `${a.name}:${renderTypeRefSdl(a.type)}`).join(",");
      return `${f.name}(${argSig}):${renderTypeRefSdl(f.type)}`;
    })
    .sort();
  return `OBJECT:${parts.join(";")}`;
}

class SchemaBuilder {
  readonly types = new Map<string, GqlNamedType>();
  readonly queryFields = new Map<string, GqlField>();
  readonly mutationFields = new Map<string, GqlField>();
  readonly warnings: string[] = [];
  private readonly warningSet = new Set<string>();
  private readonly signatureToName = new Map<string, string>();
  private usedJsonScalar = false;

  addWarning(message: string): void {
    const clean = sanitizeSingleLineText(message);
    if (!clean || this.warningSet.has(clean)) return;
    this.warningSet.add(clean);
    this.warnings.push(clean);
  }

  ensureJsonScalar(): GqlTypeRef {
    if (!this.usedJsonScalar) {
      this.usedJsonScalar = true;
      if (!this.types.has("JSON")) {
        this.types.set("JSON", {
          kind: "SCALAR",
          name: "JSON",
          description: "Arbitrary JSON scalar value"
        });
      }
    }
    return namedType("JSON");
  }

  registerNamedType(preferredName: string, defWithoutName: Omit<GqlNamedType, "name">): string {
    const baseName = sanitizeTypeIdentifier(preferredName, "Payload");
    const tempDef: GqlNamedType = { ...defWithoutName, name: baseName };
    const sig = typeSignature(tempDef);

    // Reuse existing identical non-scalar type when structurally identical.
    if (defWithoutName.kind !== "SCALAR") {
      const exactSame = this.types.get(baseName);
      if (exactSame && typeSignature(exactSame) === sig) {
        return baseName;
      }
      const existingBySig = this.signatureToName.get(sig);
      if (existingBySig && this.types.has(existingBySig)) {
        return existingBySig;
      }
    } else if (this.types.has(baseName)) {
      return baseName;
    }

    let candidate = baseName;
    let suffix = 2;
    while (this.types.has(candidate) || GRAPHQL_RESERVED_TYPE_NAMES.has(candidate)) {
      candidate = `${baseName}${suffix}`;
      suffix += 1;
    }

    const finalDef: GqlNamedType = { ...defWithoutName, name: candidate };
    this.types.set(candidate, finalDef);
    if (defWithoutName.kind !== "SCALAR") {
      this.signatureToName.set(sig, candidate);
    }
    return candidate;
  }

  registerExplicitType(name: string, def: GqlNamedType): string {
    const safeName = sanitizeTypeIdentifier(name, "Payload");
    const existing = this.types.get(safeName);
    if (existing) {
      if (existing.kind === def.kind) {
        if (def.kind === "INPUT_OBJECT" && def.inputFields && existing.inputFields) {
          const seen = new Set(existing.inputFields.map((f) => f.name));
          for (const field of def.inputFields) {
            if (!seen.has(field.name)) {
              existing.inputFields.push(field);
              seen.add(field.name);
            }
          }
        }
        return safeName;
      }
      return this.registerNamedType(`${safeName}Type`, {
        kind: def.kind,
        ...(def.description ? { description: def.description } : {}),
        ...(def.fields ? { fields: def.fields } : {}),
        ...(def.inputFields ? { inputFields: def.inputFields } : {}),
        ...(def.enumValues ? { enumValues: def.enumValues } : {})
      });
    }
    const finalDef: GqlNamedType = { ...def, name: safeName };
    this.types.set(safeName, finalDef);
    if (def.kind !== "SCALAR") {
      this.signatureToName.set(typeSignature(finalDef), safeName);
    }
    return safeName;
  }

  addRootField(
    root: "query" | "mutation",
    field: GqlField,
    mergeIfExists: boolean
  ): string {
    const map = root === "query" ? this.queryFields : this.mutationFields;
    const baseName = sanitizeFieldIdentifier(field.name, root === "query" ? "queryField" : "mutationField");

    if (mergeIfExists && map.has(baseName)) {
      const existing = map.get(baseName)!;
      const existingArgNames = new Set(existing.args.map((a) => a.name));
      for (const arg of field.args) {
        if (!existingArgNames.has(arg.name)) {
          existing.args.push(arg);
          existingArgNames.add(arg.name);
        }
      }
      // Prefer a structured object return type over a generic scalar fallback.
      const existingNamed = unwrapNamedTypeName(existing.type);
      const incomingNamed = unwrapNamedTypeName(field.type);
      if (BUILTIN_SCALARS.has(existingNamed) && !BUILTIN_SCALARS.has(incomingNamed)) {
        existing.type = field.type;
      }
      return baseName;
    }

    let candidate = baseName;
    let suffix = 2;
    while (map.has(candidate)) {
      candidate = `${baseName}${suffix}`;
      suffix += 1;
    }
    map.set(candidate, { ...field, name: candidate });
    return candidate;
  }
}

function tokenizeOperation(rawText: string): OpToken[] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const tokens: OpToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i];
    const code = text.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "," || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "#") {
      while (i < len && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }

    if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
      tokens.push({ kind: "PUNCT", value: "..." });
      i += 3;
      continue;
    }

    if ("!$():=@[{}]|&".includes(ch) || ch === "]") {
      tokens.push({ kind: "PUNCT", value: ch });
      i += 1;
      continue;
    }

    // Block string """..."""
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      i += 3;
      let val = "";
      while (i < len) {
        if (text[i] === "\\" && text[i + 1] === '"' && text[i + 2] === '"' && text[i + 3] === '"') {
          val += '"""';
          i += 4;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          i += 3;
          break;
        }
        val += text[i];
        i += 1;
      }
      tokens.push({ kind: "STRING", value: val });
      continue;
    }

    // Quoted string "..."
    if (ch === '"') {
      i += 1;
      let val = "";
      while (i < len) {
        const c = text[i];
        if (c === "\n" || c === "\r") break;
        if (c === '"') {
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < len) {
          const esc = text[i + 1];
          if (esc === "n") val += "\n";
          else if (esc === "r") val += "\r";
          else if (esc === "t") val += "\t";
          else val += esc;
          i += 2;
          continue;
        }
        val += c;
        i += 1;
      }
      tokens.push({ kind: "STRING", value: val });
      continue;
    }

    // Number
    if (ch === "-" || (code >= 48 && code <= 57)) {
      const start = i;
      if (text[i] === "-") i += 1;
      while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i += 1;
      let isFloat = false;
      if (text[i] === ".") {
        isFloat = true;
        i += 1;
        while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i += 1;
      }
      if (text[i] === "e" || text[i] === "E") {
        isFloat = true;
        i += 1;
        if (text[i] === "+" || text[i] === "-") i += 1;
        while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i += 1;
      }
      const numStr = text.slice(start, i);
      if (numStr === "-") {
        i = start + 1;
        continue;
      }
      tokens.push({ kind: isFloat ? "FLOAT" : "INT", value: numStr });
      continue;
    }

    // Identifier
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
      const start = i;
      i += 1;
      while (i < len) {
        const cc = text.charCodeAt(i);
        if (
          (cc >= 65 && cc <= 90) ||
          (cc >= 97 && cc <= 122) ||
          (cc >= 48 && cc <= 57) ||
          cc === 95
        ) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: "NAME", value: text.slice(start, i) });
      continue;
    }

    // Unexpected char — skip safely to avoid infinite loop
    i += 1;
  }

  tokens.push({ kind: "EOF", value: "" });
  return tokens;
}

function parseGraphqlOperationDocument(
  rawQuery: string,
  targetOperationName?: string
): ParsedOperationDoc | null {
  const tokens = tokenizeOperation(rawQuery);
  let pos = 0;

  const peek = (offset = 0): OpToken => tokens[Math.min(pos + offset, tokens.length - 1)];
  const next = (): OpToken => {
    const tok = peek();
    if (pos < tokens.length - 1) pos += 1;
    return tok;
  };
  const matchPunct = (val: string): boolean => {
    const tok = peek();
    if (tok.kind === "PUNCT" && tok.value === val) {
      next();
      return true;
    }
    return false;
  };

  const parseTypeRef = (depth = 0): GqlTypeRef | null => {
    if (depth > MAX_SCHEMA_DEPTH) return namedType("String");
    let ref: GqlTypeRef | null = null;
    if (matchPunct("[")) {
      const inner = parseTypeRef(depth + 1);
      if (!inner) return null;
      if (!matchPunct("]")) return null;
      ref = listOf(inner);
    } else if (peek().kind === "NAME") {
      const rawName = next().value;
      const safeName = BUILTIN_SCALARS.has(rawName)
        ? rawName
        : sanitizeTypeIdentifier(rawName, "Payload");
      ref = namedType(safeName);
    } else {
      return null;
    }
    if (matchPunct("!")) {
      ref = nonNull(ref);
    }
    return ref;
  };

  const parseValue = (depth = 0): LiteralAst | null => {
    if (depth > MAX_SCHEMA_DEPTH) return { kind: "STRING", value: "" };
    const tok = peek();
    if (tok.kind === "PUNCT" && tok.value === "$") {
      next();
      if (peek().kind !== "NAME") return null;
      return { kind: "VARIABLE", name: next().value };
    }
    if (tok.kind === "INT") {
      next();
      return { kind: "INT", value: Number.parseInt(tok.value, 10) };
    }
    if (tok.kind === "FLOAT") {
      next();
      return { kind: "FLOAT", value: Number.parseFloat(tok.value) };
    }
    if (tok.kind === "STRING") {
      next();
      return { kind: "STRING", value: tok.value };
    }
    if (tok.kind === "NAME") {
      next();
      if (tok.value === "true") return { kind: "BOOLEAN", value: true };
      if (tok.value === "false") return { kind: "BOOLEAN", value: false };
      if (tok.value === "null") return { kind: "NULL" };
      return { kind: "ENUM", value: tok.value };
    }
    if (matchPunct("[")) {
      const values: LiteralAst[] = [];
      let guard = 0;
      while (!(peek().kind === "PUNCT" && peek().value === "]") && peek().kind !== "EOF" && guard < 200) {
        guard += 1;
        const val = parseValue(depth + 1);
        if (!val) break;
        values.push(val);
      }
      matchPunct("]");
      return { kind: "LIST", values };
    }
    if (matchPunct("{")) {
      const fields: Array<{ name: string; value: LiteralAst }> = [];
      let guard = 0;
      while (!(peek().kind === "PUNCT" && peek().value === "}") && peek().kind !== "EOF" && guard < 200) {
        guard += 1;
        if (peek().kind !== "NAME") break;
        const fieldName = next().value;
        if (!matchPunct(":")) break;
        const fieldVal = parseValue(depth + 1);
        if (!fieldVal) break;
        if (!isForbiddenKey(fieldName)) {
          fields.push({ name: fieldName, value: fieldVal });
        }
      }
      matchPunct("}");
      return { kind: "OBJECT", fields };
    }
    return null;
  };

  const skipDirectives = (): void => {
    let guard = 0;
    while (peek().kind === "PUNCT" && peek().value === "@" && guard < 32) {
      guard += 1;
      next();
      if (peek().kind === "NAME") next();
      if (matchPunct("(")) {
        let argGuard = 0;
        while (!(peek().kind === "PUNCT" && peek().value === ")") && peek().kind !== "EOF" && argGuard < 64) {
          argGuard += 1;
          if (peek().kind === "NAME") next();
          if (matchPunct(":")) {
            parseValue(0);
          } else {
            next();
          }
        }
        matchPunct(")");
      }
    }
  };

  const fragments = new Map<string, SelectionAst[]>();

  const skipSelectionSet = (): void => {
    if (!matchPunct("{")) return;
    let braceDepth = 1;
    let guard = 0;
    while (braceDepth > 0 && peek().kind !== "EOF" && guard < 10000) {
      guard += 1;
      const tok = next();
      if (tok.kind === "PUNCT" && tok.value === "{") braceDepth += 1;
      else if (tok.kind === "PUNCT" && tok.value === "}") braceDepth -= 1;
    }
  };

  const parseSelectionSet = (depth = 0): SelectionAst[] => {
    if (!matchPunct("{")) return [];
    const selections: SelectionAst[] = [];
    let guard = 0;
    while (!(peek().kind === "PUNCT" && peek().value === "}") && peek().kind !== "EOF" && guard < 500) {
      guard += 1;
      if (matchPunct("...")) {
        if (peek().kind === "NAME" && peek().value === "on") {
          next();
          if (peek().kind === "NAME") next(); // type condition
          skipDirectives();
          if (depth < MAX_SCHEMA_DEPTH) {
            selections.push(...parseSelectionSet(depth + 1));
          } else {
            skipSelectionSet();
          }
        } else if (peek().kind === "NAME") {
          const fragName = next().value;
          skipDirectives();
          selections.push({
            name: `...${fragName}`,
            args: [],
            children: []
          });
        } else {
          skipDirectives();
          if (peek().kind === "PUNCT" && peek().value === "{") {
            if (depth < MAX_SCHEMA_DEPTH) {
              selections.push(...parseSelectionSet(depth + 1));
            } else {
              skipSelectionSet();
            }
          }
        }
        continue;
      }

      if (peek().kind !== "NAME") {
        next();
        continue;
      }

      const firstName = next().value;
      let alias: string | undefined;
      let fieldName = firstName;
      if (matchPunct(":")) {
        if (peek().kind !== "NAME") continue;
        alias = firstName;
        fieldName = next().value;
      }

      const args: Array<{ name: string; value: LiteralAst }> = [];
      if (matchPunct("(")) {
        let argGuard = 0;
        while (!(peek().kind === "PUNCT" && peek().value === ")") && peek().kind !== "EOF" && argGuard < 100) {
          argGuard += 1;
          if (peek().kind !== "NAME") {
            next();
            continue;
          }
          const argName = next().value;
          if (!matchPunct(":")) continue;
          const argVal = parseValue(0);
          if (argVal && !isForbiddenKey(argName)) {
            args.push({ name: argName, value: argVal });
          }
        }
        matchPunct(")");
      }

      skipDirectives();

      let children: SelectionAst[] = [];
      if (peek().kind === "PUNCT" && peek().value === "{") {
        if (depth < MAX_SCHEMA_DEPTH) {
          children = parseSelectionSet(depth + 1);
        } else {
          skipSelectionSet();
        }
      }

      selections.push({
        name: fieldName,
        ...(alias ? { alias } : {}),
        args,
        children
      });
    }
    matchPunct("}");
    return selections;
  };

  const expandFragments = (nodes: SelectionAst[], seen: Set<string>, depth = 0): SelectionAst[] => {
    if (depth > MAX_SCHEMA_DEPTH) return [];
    const out: SelectionAst[] = [];
    for (const node of nodes) {
      if (node.name.startsWith("...")) {
        const fragName = node.name.slice(3);
        if (seen.has(fragName)) continue;
        const fragSelections = fragments.get(fragName);
        if (!fragSelections) continue;
        const nextSeen = new Set(seen);
        nextSeen.add(fragName);
        out.push(...expandFragments(fragSelections, nextSeen, depth + 1));
      } else {
        out.push({
          ...node,
          children: expandFragments(node.children, seen, depth + 1)
        });
      }
    }
    return out;
  };

  const operations: ParsedOperationDoc[] = [];
  let topGuard = 0;

  while (peek().kind !== "EOF" && topGuard < 100) {
    topGuard += 1;
    const tok = peek();
    if (tok.kind === "PUNCT" && tok.value === "{") {
      const selections = parseSelectionSet(0);
      if (selections.length > 0) {
        operations.push({
          operationKind: "query",
          variables: new Map(),
          selections
        });
      }
      continue;
    }

    if (tok.kind === "NAME" && tok.value === "fragment") {
      next();
      if (peek().kind !== "NAME") break;
      const fragName = next().value;
      if (peek().kind === "NAME" && peek().value === "on") {
        next();
        if (peek().kind === "NAME") next();
      }
      skipDirectives();
      const fragSelections = parseSelectionSet(0);
      if (!isForbiddenKey(fragName)) {
        fragments.set(fragName, fragSelections);
      }
      continue;
    }

    if (
      tok.kind === "NAME" &&
      (tok.value === "query" || tok.value === "mutation" || tok.value === "subscription")
    ) {
      const opKind = next().value as "query" | "mutation" | "subscription";
      let opName: string | undefined;
      if (peek().kind === "NAME") {
        opName = next().value;
      }

      const variables = new Map<string, GqlTypeRef>();
      if (matchPunct("(")) {
        let varGuard = 0;
        while (!(peek().kind === "PUNCT" && peek().value === ")") && peek().kind !== "EOF" && varGuard < 100) {
          varGuard += 1;
          if (!matchPunct("$")) {
            next();
            continue;
          }
          if (peek().kind !== "NAME") continue;
          const varName = next().value;
          if (!matchPunct(":")) continue;
          const varType = parseTypeRef(0);
          if (matchPunct("=")) {
            parseValue(0);
          }
          skipDirectives();
          if (varType && !isForbiddenKey(varName)) {
            variables.set(varName, varType);
          }
        }
        matchPunct(")");
      }

      skipDirectives();
      const selections = parseSelectionSet(0);
      if (selections.length > 0) {
        operations.push({
          operationKind: opKind,
          ...(opName ? { operationName: opName } : {}),
          variables,
          selections
        });
      }
      continue;
    }

    // Not a recognized GraphQL operation token
    return null;
  }

  if (operations.length === 0) return null;

  let chosen = operations[0];
  if (targetOperationName) {
    const match = operations.find((op) => op.operationName === targetOperationName);
    if (match) chosen = match;
  }

  return {
    ...chosen,
    selections: expandFragments(chosen.selections, new Set<string>(), 0)
  };
}

function parseJsonBody(rawBody: unknown): unknown {
  if (typeof rawBody === "string") {
    const trimmed = rawBody.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return rawBody;
      }
    }
    return rawBody;
  }
  return rawBody;
}

interface DetectedGraphqlPayload {
  query: string;
  operationName?: string;
  variables?: Record<string, unknown>;
}

function looksLikeGraphqlOperationText(text: string): boolean {
  const cleaned = text.replace(/^\uFEFF/, "").replace(/(?:^|\n)\s*#[^\n]*/g, "").trim();
  if (!cleaned) return false;
  return /^(?:query|mutation|subscription|fragment)\b/i.test(cleaned) || cleaned.startsWith("{");
}

function detectNativeGraphqlPayload(inv: Invariant): DetectedGraphqlPayload | null {
  const input = isRecord(inv.input) ? inv.input : {};
  const rawBody = parseJsonBody(input.body);

  if (isRecord(rawBody) && typeof rawBody.query === "string" && rawBody.query.trim()) {
    const query = rawBody.query.trim();
    if (looksLikeGraphqlOperationText(query)) {
      const operationName =
        typeof rawBody.operationName === "string" && rawBody.operationName.trim()
          ? rawBody.operationName.trim()
          : undefined;
      const variables = isRecord(rawBody.variables) ? rawBody.variables : undefined;
      return {
        query,
        ...(operationName ? { operationName } : {}),
        ...(variables ? { variables } : {})
      };
    }
  }

  // Also check GET /graphql?query=...
  const rawPath = typeof input.path === "string" ? input.path : typeof input.urlPath === "string" ? input.urlPath : "";
  const hasGraphqlHint =
    /\/(?:graphql|gql)(?:$|[/?#])/i.test(rawPath) ||
    (Array.isArray(inv.tags) && inv.tags.some((t) => typeof t === "string" && t.toLowerCase() === "graphql"));

  if (hasGraphqlHint) {
    if (isRecord(input.query) && typeof input.query.query === "string" && looksLikeGraphqlOperationText(input.query.query)) {
      let variables: Record<string, unknown> | undefined;
      if (typeof input.query.variables === "string") {
        try {
          const parsedVars = JSON.parse(input.query.variables);
          if (isRecord(parsedVars)) variables = parsedVars;
        } catch {
          // ignore malformed variables
        }
      }
      return {
        query: input.query.query.trim(),
        ...(typeof input.query.operationName === "string" && input.query.operationName.trim()
          ? { operationName: input.query.operationName.trim() }
          : {}),
        ...(variables ? { variables } : {})
      };
    }

    if (rawPath.includes("?")) {
      try {
        const parsedUrl = new URL(rawPath.startsWith("http") ? rawPath : `http://local.invalid${rawPath.startsWith("/") ? "" : "/"}${rawPath}`);
        const q = parsedUrl.searchParams.get("query");
        if (q && looksLikeGraphqlOperationText(q)) {
          const opName = parsedUrl.searchParams.get("operationName") || undefined;
          let variables: Record<string, unknown> | undefined;
          const rawVars = parsedUrl.searchParams.get("variables");
          if (rawVars) {
            try {
              const parsedVars = JSON.parse(rawVars);
              if (isRecord(parsedVars)) variables = parsedVars;
            } catch {
              // ignore
            }
          }
          return {
            query: q.trim(),
            ...(opName ? { operationName: opName } : {}),
            ...(variables ? { variables } : {})
          };
        }
      } catch {
        // ignore URL parse error
      }
    }
  }

  return null;
}

function inferTypeFromConcreteValue(
  value: unknown,
  builder: SchemaBuilder,
  contextName: string,
  mode: "output" | "input",
  depth: number,
  activeObjects: Set<object>,
  fieldNameHint?: string
): GqlTypeRef {
  if (depth > MAX_SCHEMA_DEPTH) {
    builder.addWarning(
      `Schema exceeded maximum nesting depth (${MAX_SCHEMA_DEPTH}); deeper nodes were flattened to String.`
    );
    return namedType("String");
  }

  if (value === null || value === undefined) {
    return namedType("String");
  }

  if (typeof value === "boolean") {
    return namedType("Boolean");
  }

  if (typeof value === "number") {
    return namedType(Number.isInteger(value) ? "Int" : "Float");
  }

  if (typeof value === "string") {
    if (fieldNameHint && isIdLikeFieldName(fieldNameHint) && !isSecretFieldName(fieldNameHint)) {
      return namedType("ID");
    }
    return namedType("String");
  }

  if (Array.isArray(value)) {
    if (activeObjects.has(value)) {
      builder.addWarning("Circular schema reference detected; cycle was broken safely.");
      return listOf(namedType("String"));
    }
    activeObjects.add(value);
    try {
      const firstNonNull = value.find((item) => item !== null && item !== undefined);
      if (firstNonNull === undefined) {
        return listOf(namedType("String"));
      }
      const elemType = inferTypeFromConcreteValue(
        firstNonNull,
        builder,
        `${contextName}Item`,
        mode,
        depth + 1,
        activeObjects
      );
      const hasNull = value.some((item) => item === null);
      return listOf(hasNull ? elemType : nonNull(elemType));
    } finally {
      activeObjects.delete(value);
    }
  }

  if (isRecord(value)) {
    if (activeObjects.has(value)) {
      builder.addWarning("Circular schema reference detected; cycle was broken safely.");
      return namedType("String");
    }
    activeObjects.add(value);
    try {
      const entries = Object.entries(value).filter(
        ([k]) => !isForbiddenKey(k) && !k.startsWith("__")
      );
      if (entries.length === 0) {
        return mode === "output" ? builder.ensureJsonScalar() : namedType("String");
      }

      const usedFieldNames = new Set<string>();
      const makeUniqueFieldName = (rawKey: string): string => {
        const base = sanitizeFieldIdentifier(rawKey, "field");
        let name = base;
        let n = 2;
        while (usedFieldNames.has(name)) {
          name = `${base}${n}`;
          n += 1;
        }
        usedFieldNames.add(name);
        return name;
      };

      if (mode === "input") {
        const inputFields: GqlInputField[] = [];
        for (const [rawKey, rawVal] of entries.slice(0, MAX_OBJECT_FIELDS)) {
          const fieldName = makeUniqueFieldName(rawKey);
          const secret = isSecretFieldName(rawKey) || isSecretFieldName(fieldName);
          const fieldType = secret
            ? namedType("String")
            : inferTypeFromConcreteValue(
                rawVal,
                builder,
                `${contextName}${toPascalCase(fieldName, "Field")}`,
                "input",
                depth + 1,
                activeObjects,
                fieldName
              );
          inputFields.push({
            name: fieldName,
            type: rawVal === null || rawVal === undefined ? fieldType : nonNull(fieldType)
          });
        }
        const typeName = builder.registerNamedType(
          contextName.endsWith("Input") ? contextName : `${contextName}Input`,
          { kind: "INPUT_OBJECT", inputFields }
        );
        return namedType(typeName);
      }

      const fields: GqlField[] = [];
      for (const [rawKey, rawVal] of entries.slice(0, MAX_OBJECT_FIELDS)) {
        const fieldName = makeUniqueFieldName(rawKey);
        const secret = isSecretFieldName(rawKey) || isSecretFieldName(fieldName);
        const fieldType = secret
          ? namedType("String")
          : inferTypeFromConcreteValue(
              rawVal,
              builder,
              `${contextName}${toPascalCase(fieldName, "Field")}`,
              "output",
              depth + 1,
              activeObjects,
              fieldName
            );
        fields.push({
          name: fieldName,
          args: [],
          type: rawVal === null || rawVal === undefined ? fieldType : nonNull(fieldType)
        });
      }
      const typeName = builder.registerNamedType(contextName, {
        kind: "OBJECT",
        fields
      });
      return namedType(typeName);
    } finally {
      activeObjects.delete(value);
    }
  }

  return namedType("String");
}

function inferTypeFromLiteralAst(
  ast: LiteralAst,
  builder: SchemaBuilder,
  contextName: string,
  variables: ReadonlyMap<string, GqlTypeRef>,
  runtimeVariables: Record<string, unknown> | undefined,
  depth: number,
  fieldNameHint?: string
): GqlTypeRef {
  if (depth > MAX_SCHEMA_DEPTH) {
    builder.addWarning(
      `Schema exceeded maximum nesting depth (${MAX_SCHEMA_DEPTH}); deeper nodes were flattened to String.`
    );
    return namedType("String");
  }

  switch (ast.kind) {
    case "VARIABLE": {
      const declared = variables.get(ast.name);
      if (declared) {
        return ensureReferencedInputTypeDefined(declared, ast.name, runtimeVariables, builder);
      }
      if (runtimeVariables && !isForbiddenKey(ast.name) && hasOwn(runtimeVariables, ast.name)) {
        const inferred = inferTypeFromConcreteValue(
          runtimeVariables[ast.name],
          builder,
          `${contextName}${toPascalCase(ast.name, "Input")}`,
          "input",
          depth + 1,
          new Set<object>(),
          ast.name
        );
        return nonNull(inferred);
      }
      return nonNull(namedType(fieldNameHint && isIdLikeFieldName(fieldNameHint) ? "ID" : "String"));
    }
    case "INT":
      return nonNull(namedType("Int"));
    case "FLOAT":
      return nonNull(namedType("Float"));
    case "BOOLEAN":
      return nonNull(namedType("Boolean"));
    case "STRING":
      return nonNull(
        namedType(
          fieldNameHint && isIdLikeFieldName(fieldNameHint) && !isSecretFieldName(fieldNameHint)
            ? "ID"
            : "String"
        )
      );
    case "ENUM": {
      if (fieldNameHint && isSecretFieldName(fieldNameHint)) {
        return nonNull(namedType("String"));
      }
      const validVal = sanitizeEnumValueIdentifier(ast.value);
      if (validVal) {
        const enumName = builder.registerNamedType(`${contextName}Enum`, {
          kind: "ENUM",
          enumValues: [validVal]
        });
        return nonNull(namedType(enumName));
      }
      return nonNull(namedType("String"));
    }
    case "NULL":
      return namedType("String");
    case "LIST": {
      const first = ast.values.find((v) => v.kind !== "NULL");
      if (!first) return nonNull(listOf(namedType("String")));
      const elem = inferTypeFromLiteralAst(
        first,
        builder,
        `${contextName}Item`,
        variables,
        runtimeVariables,
        depth + 1
      );
      return nonNull(listOf(elem));
    }
    case "OBJECT": {
      if (ast.fields.length === 0) {
        return nonNull(namedType("String"));
      }
      const usedFieldNames = new Set<string>();
      const inputFields: GqlInputField[] = [];
      for (const f of ast.fields.slice(0, MAX_OBJECT_FIELDS)) {
        if (isForbiddenKey(f.name) || f.name.startsWith("__")) continue;
        const base = sanitizeFieldIdentifier(f.name, "field");
        let name = base;
        let n = 2;
        while (usedFieldNames.has(name)) {
          name = `${base}${n}`;
          n += 1;
        }
        usedFieldNames.add(name);
        const secret = isSecretFieldName(f.name) || isSecretFieldName(name);
        const fieldType = secret
          ? nonNull(namedType("String"))
          : inferTypeFromLiteralAst(
              f.value,
              builder,
              `${contextName}${toPascalCase(name, "Field")}`,
              variables,
              runtimeVariables,
              depth + 1,
              name
            );
        inputFields.push({ name, type: fieldType });
      }
      if (inputFields.length === 0) {
        return nonNull(namedType("String"));
      }
      const inputName = builder.registerNamedType(
        contextName.endsWith("Input") ? contextName : `${contextName}Input`,
        { kind: "INPUT_OBJECT", inputFields }
      );
      return nonNull(namedType(inputName));
    }
  }
}

function replaceNamedTypeName(ref: GqlTypeRef, nextName: string): GqlTypeRef {
  if (ref.kind === "NAMED") return { kind: "NAMED", name: nextName };
  return {
    kind: ref.kind,
    ...(ref.ofType ? { ofType: replaceNamedTypeName(ref.ofType, nextName) } : {})
  };
}

function ensureReferencedInputTypeDefined(
  ref: GqlTypeRef,
  varName: string,
  runtimeVariables: Record<string, unknown> | undefined,
  builder: SchemaBuilder
): GqlTypeRef {
  const typeName = unwrapNamedTypeName(ref);
  if (BUILTIN_SCALARS.has(typeName)) return ref;
  const existingType = builder.types.get(typeName);
  if (existingType && existingType.kind !== "OBJECT") return ref;

  let targetTypeName = typeName;
  if (existingType?.kind === "OBJECT") {
    const candidateInput = `${typeName}Input`;
    const existingInput = builder.types.get(candidateInput);
    if (existingInput && existingInput.kind !== "OBJECT") {
      return replaceNamedTypeName(ref, candidateInput);
    }
    targetTypeName = candidateInput;
  }

  let sampleVal: unknown;
  if (runtimeVariables && !isForbiddenKey(varName) && hasOwn(runtimeVariables, varName)) {
    sampleVal = runtimeVariables[varName];
    if (Array.isArray(sampleVal)) {
      sampleVal = sampleVal.find((item) => item !== null && item !== undefined);
    }
  }

  if (isRecord(sampleVal)) {
    const entries = Object.entries(sampleVal).filter(
      ([k]) => !isForbiddenKey(k) && !k.startsWith("__")
    );
    const inputFields: GqlInputField[] = [];
    const used = new Set<string>();
    for (const [k, v] of entries.slice(0, MAX_OBJECT_FIELDS)) {
      const base = sanitizeFieldIdentifier(k, "field");
      let fieldName = base;
      let n = 2;
      while (used.has(fieldName)) {
        fieldName = `${base}${n}`;
        n += 1;
      }
      used.add(fieldName);
      const secret = isSecretFieldName(k) || isSecretFieldName(fieldName);
      const ft = secret
        ? namedType("String")
        : inferTypeFromConcreteValue(
            v,
            builder,
            `${targetTypeName}${toPascalCase(fieldName, "Field")}`,
            "input",
            1,
            new Set<object>([sampleVal]),
            fieldName
          );
      inputFields.push({
        name: fieldName,
        type: v === null || v === undefined ? ft : nonNull(ft)
      });
    }
    if (inputFields.length > 0) {
      const registeredName = builder.registerExplicitType(targetTypeName, {
        kind: "INPUT_OBJECT",
        name: targetTypeName,
        inputFields
      });
      return registeredName === typeName ? ref : replaceNamedTypeName(ref, registeredName);
    }
  }

  // Fallback definition so SDL & Introspection never reference an undefined type.
  if (existingType?.kind === "OBJECT" || /(?:Input|Filter|Params|Args|Payload)$/i.test(targetTypeName)) {
    const registeredName = builder.registerExplicitType(targetTypeName, {
      kind: "INPUT_OBJECT",
      name: targetTypeName,
      inputFields: [{ name: "value", type: namedType("String") }]
    });
    return registeredName === typeName ? ref : replaceNamedTypeName(ref, registeredName);
  }
  const registeredName = builder.registerExplicitType(targetTypeName, {
    kind: "SCALAR",
    name: targetTypeName
  });
  return registeredName === typeName ? ref : replaceNamedTypeName(ref, registeredName);
}

function mergeAllOfSchemas(
  schemas: JsonSchema[],
  activeSchemas: Set<object>,
  depth: number,
  builder: SchemaBuilder
): JsonSchema {
  const properties: Record<string, JsonSchema> = Object.create(null);
  const required = new Set<string>();
  let nullable = false;

  for (const sub of schemas) {
    if (!isRecord(sub)) continue;
    if (activeSchemas.has(sub)) {
      builder.addWarning("Circular schema reference detected; cycle was broken safely.");
      continue;
    }
    if (depth > MAX_SCHEMA_DEPTH) {
      builder.addWarning(
        `Schema exceeded maximum nesting depth (${MAX_SCHEMA_DEPTH}); deeper nodes were flattened to String.`
      );
      break;
    }
    if (sub.nullable === true) nullable = true;
    if (Array.isArray(sub.type) && sub.type.includes("null")) nullable = true;
    if (isRecord(sub.properties)) {
      for (const [k, v] of Object.entries(sub.properties)) {
        if (isForbiddenKey(k) || k.startsWith("__") || !isRecord(v)) continue;
        properties[k] = v as JsonSchema;
      }
    }
    if (Array.isArray(sub.required)) {
      for (const r of sub.required) {
        if (typeof r === "string" && !isForbiddenKey(r) && !r.startsWith("__")) {
          required.add(r);
        }
      }
    }
  }

  return {
    type: nullable ? ["object", "null"] : "object",
    properties,
    ...(required.size > 0 ? { required: [...required] } : {})
  };
}

function extractSchemaTypes(schema: JsonSchema): { primaryTypes: string[]; isNullable: boolean } {
  let isNullable = schema.nullable === true;
  const primaryTypes: string[] = [];

  if (typeof schema.type === "string") {
    if (schema.type === "null") isNullable = true;
    else primaryTypes.push(schema.type);
  } else if (Array.isArray(schema.type)) {
    for (const t of schema.type) {
      if (t === "null") isNullable = true;
      else if (typeof t === "string") primaryTypes.push(t);
    }
  }

  if (Array.isArray(schema.enum) && schema.enum.includes(null)) {
    isNullable = true;
  }

  return { primaryTypes, isNullable };
}

function convertJsonSchemaToTypeRef(
  rawSchema: unknown,
  builder: SchemaBuilder,
  contextName: string,
  mode: "output" | "input",
  depth: number,
  activeSchemas: Set<object>,
  options: {
    fieldNameHint?: string;
    isSecretField?: boolean;
    selectionChildren?: readonly SelectionAst[];
    requireNonNull?: boolean;
  } = {}
): GqlTypeRef {
  if (!isRecord(rawSchema)) {
    const base = namedType("String");
    return options.requireNonNull ? nonNull(base) : base;
  }

  if (activeSchemas.has(rawSchema)) {
    builder.addWarning("Circular schema reference detected; cycle was broken safely.");
    const base = namedType("String");
    return options.requireNonNull ? nonNull(base) : base;
  }

  if (depth > MAX_SCHEMA_DEPTH) {
    builder.addWarning(
      `Schema exceeded maximum nesting depth (${MAX_SCHEMA_DEPTH}); deeper nodes were flattened to String.`
    );
    const base = namedType("String");
    return options.requireNonNull ? nonNull(base) : base;
  }

  const schema = rawSchema as JsonSchema;
  const isSecret = options.isSecretField === true;

  activeSchemas.add(rawSchema);
  try {
    // Handle anyOf / oneOf with nullability unwrapping
    const unionBranches = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : null;
    if (unionBranches && unionBranches.length > 0) {
      let hasNullBranch = schema.nullable === true;
      const nonNullBranches: JsonSchema[] = [];
      for (const branch of unionBranches) {
        if (!isRecord(branch)) continue;
        if (branch.type === "null") {
          hasNullBranch = true;
        } else {
          nonNullBranches.push(branch as JsonSchema);
        }
      }
      if (nonNullBranches.length === 1) {
        const inner = convertJsonSchemaToTypeRef(
          nonNullBranches[0],
          builder,
          contextName,
          mode,
          depth + 1,
          activeSchemas,
          {
            ...options,
            requireNonNull: options.requireNonNull === true && !hasNullBranch
          }
        );
        return hasNullBranch ? unwrapNullable(inner) : inner;
      }
      if (nonNullBranches.length > 1) {
        const preferred =
          nonNullBranches.find((b) => b.type === "object" || isRecord(b.properties)) ||
          nonNullBranches[0];
        const inner = convertJsonSchemaToTypeRef(
          preferred,
          builder,
          contextName,
          mode,
          depth + 1,
          activeSchemas,
          {
            ...options,
            requireNonNull: options.requireNonNull === true && !hasNullBranch
          }
        );
        return hasNullBranch ? unwrapNullable(inner) : inner;
      }
    }

    // Handle allOf object composition
    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const merged = mergeAllOfSchemas(schema.allOf, activeSchemas, depth + 1, builder);
      return convertJsonSchemaToTypeRef(merged, builder, contextName, mode, depth + 1, activeSchemas, options);
    }

    const { primaryTypes, isNullable } = extractSchemaTypes(schema);
    const shouldBeNonNull = options.requireNonNull === true && !isNullable;

    // Secret fields: never emit enum values, defaults, examples, or descriptions
    if (isSecret) {
      const scalar =
        primaryTypes[0] === "integer"
          ? "Int"
          : primaryTypes[0] === "number"
            ? "Float"
            : primaryTypes[0] === "boolean"
              ? "Boolean"
              : "String";
      const ref = namedType(scalar);
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    // Determine effective primary type
    let primaryType = primaryTypes[0];
    if (!primaryType) {
      if (isRecord(schema.properties)) primaryType = "object";
      else if (schema.items !== undefined) primaryType = "array";
      else if (Array.isArray(schema.enum)) {
        const firstVal = schema.enum.find((v) => v !== null && v !== undefined);
        if (typeof firstVal === "string") primaryType = "string";
        else if (typeof firstVal === "number") primaryType = Number.isInteger(firstVal) ? "integer" : "number";
        else if (typeof firstVal === "boolean") primaryType = "boolean";
      } else if (schema.const !== undefined && schema.const !== null) {
        if (typeof schema.const === "string") primaryType = "string";
        else if (typeof schema.const === "number") primaryType = Number.isInteger(schema.const) ? "integer" : "number";
        else if (typeof schema.const === "boolean") primaryType = "boolean";
      }
    }

    // Enum on string schema
    if (primaryType === "string" && Array.isArray(schema.enum)) {
      const rawNonNull = schema.enum.filter((v): v is string => typeof v === "string");
      if (rawNonNull.length > 0 && rawNonNull.length <= MAX_ENUM_VALUES) {
        const enumValues: string[] = [];
        const seen = new Set<string>();
        let allValid = true;
        for (const item of rawNonNull) {
          const validIdent = sanitizeEnumValueIdentifier(item);
          if (!validIdent) {
            allValid = false;
            break;
          }
          if (!seen.has(validIdent)) {
            seen.add(validIdent);
            enumValues.push(validIdent);
          }
        }
        if (allValid && enumValues.length > 0) {
          const preferredEnumName =
            typeof schema.title === "string" && schema.title.trim()
              ? schema.title.trim()
              : contextName;
          const enumName = builder.registerNamedType(preferredEnumName, {
            kind: "ENUM",
            enumValues,
            ...(sanitizeDescription(schema.description)
              ? { description: sanitizeDescription(schema.description) }
              : {})
          });
          const ref = namedType(enumName);
          return shouldBeNonNull ? nonNull(ref) : ref;
        }
      }
    }

    if (primaryType === "integer") {
      const ref = namedType("Int");
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    if (primaryType === "number") {
      const ref = namedType("Float");
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    if (primaryType === "boolean") {
      const ref = namedType("Boolean");
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    if (primaryType === "string") {
      const isId =
        schema.format === "uuid" ||
        (options.fieldNameHint !== undefined && isIdLikeFieldName(options.fieldNameHint));
      const ref = namedType(isId ? "ID" : "String");
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    if (primaryType === "array") {
      const itemSchema = Array.isArray(schema.items) ? schema.items[0] : schema.items;
      const itemRef = itemSchema
        ? convertJsonSchemaToTypeRef(
            itemSchema,
            builder,
            `${contextName}Item`,
            mode,
            depth + 1,
            activeSchemas,
            {
              selectionChildren: options.selectionChildren,
              requireNonNull: true
            }
          )
        : nonNull(namedType("String"));
      const listRef = listOf(itemRef);
      return shouldBeNonNull ? nonNull(listRef) : listRef;
    }

    if (primaryType === "object") {
      const rawProps = isRecord(schema.properties) ? schema.properties : {};
      const requiredSet = new Set<string>(
        Array.isArray(schema.required)
          ? schema.required.filter((r): r is string => typeof r === "string")
          : []
      );

      const propEntries = Object.entries(rawProps).filter(
        ([k]) => !isForbiddenKey(k) && !k.startsWith("__")
      );

      // Build selection lookup if we also have GraphQL selection children
      const selectionByName = new Map<string, SelectionAst>();
      if (options.selectionChildren) {
        for (const child of options.selectionChildren) {
          if (!isForbiddenKey(child.name) && !child.name.startsWith("__")) {
            selectionByName.set(child.alias || child.name, child);
            selectionByName.set(child.name, child);
          }
        }
      }

      if (propEntries.length === 0) {
        // Fallback to selection children if present
        if (options.selectionChildren && options.selectionChildren.length > 0 && mode === "output") {
          const selRef = inferObjectFromSelections(
            options.selectionChildren,
            builder,
            contextName,
            depth + 1
          );
          if (selRef) {
            return shouldBeNonNull ? nonNull(selRef) : selRef;
          }
        }
        const scalarFallback = mode === "output" ? builder.ensureJsonScalar() : namedType("String");
        return shouldBeNonNull ? nonNull(scalarFallback) : scalarFallback;
      }

      const preferredTypeName =
        typeof schema.title === "string" && schema.title.trim()
          ? schema.title.trim()
          : contextName;
      const typeDesc = sanitizeDescription(schema.description);

      const usedFieldNames = new Set<string>();
      const makeUniqueFieldName = (rawKey: string): string => {
        const base = sanitizeFieldIdentifier(rawKey, "field");
        let name = base;
        let n = 2;
        while (usedFieldNames.has(name)) {
          name = `${base}${n}`;
          n += 1;
        }
        usedFieldNames.add(name);
        return name;
      };

      if (mode === "input") {
        const inputFields: GqlInputField[] = [];
        for (const [rawKey, propSchema] of propEntries.slice(0, MAX_OBJECT_FIELDS)) {
          const fieldName = makeUniqueFieldName(rawKey);
          const secretField = isSecretFieldName(rawKey) || isSecretFieldName(fieldName);
          const isReq = requiredSet.has(rawKey);
          const fieldType = convertJsonSchemaToTypeRef(
            propSchema,
            builder,
            `${toPascalCase(preferredTypeName, "Input")}${toPascalCase(fieldName, "Field")}`,
            "input",
            depth + 1,
            activeSchemas,
            {
              fieldNameHint: fieldName,
              isSecretField: secretField,
              requireNonNull: isReq
            }
          );
          const fieldDesc =
            !secretField && isRecord(propSchema)
              ? sanitizeDescription(propSchema.description)
              : undefined;
          inputFields.push({
            name: fieldName,
            type: fieldType,
            ...(fieldDesc ? { description: fieldDesc } : {})
          });
        }
        const typeName = builder.registerNamedType(
          preferredTypeName.endsWith("Input") ? preferredTypeName : `${preferredTypeName}Input`,
          {
            kind: "INPUT_OBJECT",
            inputFields,
            ...(typeDesc ? { description: typeDesc } : {})
          }
        );
        const ref = namedType(typeName);
        return shouldBeNonNull ? nonNull(ref) : ref;
      }

      const fields: GqlField[] = [];
      for (const [rawKey, propSchema] of propEntries.slice(0, MAX_OBJECT_FIELDS)) {
        const fieldName = makeUniqueFieldName(rawKey);
        const secretField = isSecretFieldName(rawKey) || isSecretFieldName(fieldName);
        const isReq = requiredSet.has(rawKey);
        const matchingSel = selectionByName.get(rawKey) || selectionByName.get(fieldName);
        const fieldType = convertJsonSchemaToTypeRef(
          propSchema,
          builder,
          `${toPascalCase(preferredTypeName, "Type")}${toPascalCase(fieldName, "Field")}`,
          "output",
          depth + 1,
          activeSchemas,
          {
            fieldNameHint: fieldName,
            isSecretField: secretField,
            selectionChildren: matchingSel?.children,
            requireNonNull: isReq
          }
        );
        const fieldDesc =
          !secretField && isRecord(propSchema)
            ? sanitizeDescription(propSchema.description)
            : undefined;
        fields.push({
          name: fieldName,
          args: [],
          type: fieldType,
          ...(fieldDesc ? { description: fieldDesc } : {})
        });
      }

      const typeName = builder.registerNamedType(preferredTypeName, {
        kind: "OBJECT",
        fields,
        ...(typeDesc ? { description: typeDesc } : {})
      });
      const ref = namedType(typeName);
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    // Multiple non-null scalar types (e.g., custom scalar from ingestGraphql) or unconstrained `{}`
    if (primaryTypes.length >= 4 || primaryTypes.length === 0) {
      const ref = mode === "output" ? builder.ensureJsonScalar() : namedType("String");
      return shouldBeNonNull ? nonNull(ref) : ref;
    }

    const fallback = namedType("String");
    return shouldBeNonNull ? nonNull(fallback) : fallback;
  } finally {
    activeSchemas.delete(rawSchema);
  }
}

function inferObjectFromSelections(
  selections: readonly SelectionAst[],
  builder: SchemaBuilder,
  contextName: string,
  depth: number
): GqlTypeRef | null {
  if (depth > MAX_SCHEMA_DEPTH) {
    builder.addWarning(
      `Schema exceeded maximum nesting depth (${MAX_SCHEMA_DEPTH}); deeper nodes were flattened to String.`
    );
    return namedType("String");
  }

  const usable = selections.filter(
    (s) => !isForbiddenKey(s.name) && !s.name.startsWith("__")
  );
  if (usable.length === 0) return null;

  const fields: GqlField[] = [];
  const used = new Set<string>();
  for (const child of usable.slice(0, MAX_OBJECT_FIELDS)) {
    const base = sanitizeFieldIdentifier(child.name, "field");
    let fieldName = base;
    let n = 2;
    while (used.has(fieldName)) {
      fieldName = `${base}${n}`;
      n += 1;
    }
    used.add(fieldName);

    let fieldType: GqlTypeRef;
    if (child.children.length > 0) {
      fieldType =
        inferObjectFromSelections(
          child.children,
          builder,
          `${contextName}${toPascalCase(fieldName, "Field")}`,
          depth + 1
        ) || namedType("String");
    } else if (isIdLikeFieldName(fieldName) && !isSecretFieldName(fieldName)) {
      fieldType = namedType("ID");
    } else {
      fieldType = namedType("String");
    }

    fields.push({ name: fieldName, args: [], type: fieldType });
  }

  if (fields.length === 0) return null;
  const typeName = builder.registerNamedType(contextName, {
    kind: "OBJECT",
    fields
  });
  return namedType(typeName);
}

function extractGraphqlFieldResponseSchema(
  inv: Invariant,
  responseKey: string,
  fieldName: string
): JsonSchema | undefined {
  const expected = isRecord(inv.expected) ? inv.expected : {};
  const rootSchema = isRecord(expected.jsonSchema) ? (expected.jsonSchema as JsonSchema) : undefined;
  if (!rootSchema || !isRecord(rootSchema.properties)) return undefined;

  if (hasOwn(rootSchema.properties, "data") && isRecord(rootSchema.properties.data)) {
    const dataSchema = rootSchema.properties.data as JsonSchema;
    if (isRecord(dataSchema.properties)) {
      if (!isForbiddenKey(responseKey) && hasOwn(dataSchema.properties, responseKey)) {
        return dataSchema.properties[responseKey] as JsonSchema;
      }
      if (!isForbiddenKey(fieldName) && hasOwn(dataSchema.properties, fieldName)) {
        return dataSchema.properties[fieldName] as JsonSchema;
      }
    }
  }

  if (!isForbiddenKey(responseKey) && hasOwn(rootSchema.properties, responseKey)) {
    return rootSchema.properties[responseKey] as JsonSchema;
  }
  return undefined;
}

function extractGraphqlFieldResponseSubset(
  inv: Invariant,
  responseKey: string,
  fieldName: string
): unknown {
  const expected = isRecord(inv.expected) ? inv.expected : {};
  const subset = expected.jsonSubset;
  if (!isRecord(subset)) return undefined;
  if (hasOwn(subset, "data") && isRecord(subset.data)) {
    const dataObj = subset.data;
    if (!isForbiddenKey(responseKey) && hasOwn(dataObj, responseKey)) {
      return dataObj[responseKey];
    }
    if (!isForbiddenKey(fieldName) && hasOwn(dataObj, fieldName)) {
      return dataObj[fieldName];
    }
  }
  return undefined;
}

function processNativeGraphqlInvariant(
  inv: Invariant,
  payload: DetectedGraphqlPayload,
  builder: SchemaBuilder
): boolean {
  const parsedOp = parseGraphqlOperationDocument(payload.query, payload.operationName);
  if (!parsedOp) {
    builder.addWarning(
      `Skipped malformed GraphQL operation in invariant ${sanitizeSingleLineText(inv.id || "unknown")}.`
    );
    return false;
  }

  if (parsedOp.operationKind === "subscription") {
    builder.addWarning(
      `Skipped GraphQL subscription invariant ${sanitizeSingleLineText(inv.id || "unknown")} (subscriptions are not exported).`
    );
    return false;
  }

  const rootKind = parsedOp.operationKind;
  let extractedAny = false;
  const invDesc = sanitizeDescription(inv.description);

  for (const sel of parsedOp.selections) {
    if (isForbiddenKey(sel.name) || sel.name.startsWith("__")) continue;
    const fieldName = sanitizeFieldIdentifier(sel.name, rootKind === "query" ? "queryField" : "mutationField");
    const responseKey = sel.alias || sel.name;
    const typeContext = toPascalCase(fieldName, "Payload");

    // Extract field arguments (stripping secret defaults/examples/descriptions)
    const args: GqlArg[] = [];
    const seenArgs = new Set<string>();
    for (const arg of sel.args) {
      if (isForbiddenKey(arg.name) || arg.name.startsWith("__")) continue;
      const argName = sanitizeFieldIdentifier(arg.name, "arg");
      if (seenArgs.has(argName)) continue;
      seenArgs.add(argName);

      const secretArg = isSecretFieldName(arg.name) || isSecretFieldName(argName);
      let argType: GqlTypeRef;
      if (secretArg) {
        // Preserve variable nullability if declared, otherwise String!
        const varDecl =
          arg.value.kind === "VARIABLE" ? parsedOp.variables.get(arg.value.name) : undefined;
        argType = varDecl && varDecl.kind === "NON_NULL" ? nonNull(namedType("String")) : namedType("String");
      } else {
        argType = inferTypeFromLiteralAst(
          arg.value,
          builder,
          `${typeContext}${toPascalCase(argName, "Arg")}`,
          parsedOp.variables,
          payload.variables,
          0,
          argName
        );
      }
      args.push({ name: argName, type: argType });
    }

    // Extract return type from expected.jsonSchema -> expected.jsonSubset -> query selection set
    const fieldJsonSchema = extractGraphqlFieldResponseSchema(inv, responseKey, sel.name);
    const fieldJsonSubset = extractGraphqlFieldResponseSubset(inv, responseKey, sel.name);
    const secretRoot = isSecretFieldName(sel.name) || isSecretFieldName(fieldName);

    let returnType: GqlTypeRef;
    if (fieldJsonSchema) {
      returnType = convertJsonSchemaToTypeRef(
        fieldJsonSchema,
        builder,
        typeContext,
        "output",
        0,
        new Set<object>(),
        {
          fieldNameHint: fieldName,
          isSecretField: secretRoot,
          selectionChildren: sel.children,
          requireNonNull: true
        }
      );
    } else if (fieldJsonSubset !== undefined) {
      const inferred = inferTypeFromConcreteValue(
        fieldJsonSubset,
        builder,
        typeContext,
        "output",
        0,
        new Set<object>(),
        fieldName
      );
      returnType = fieldJsonSubset === null ? inferred : nonNull(inferred);
    } else if (sel.children.length > 0) {
      returnType =
        inferObjectFromSelections(sel.children, builder, typeContext, 0) || namedType("String");
    } else {
      returnType = namedType(isIdLikeFieldName(fieldName) ? "ID" : "String");
    }

    builder.addRootField(
      rootKind,
      {
        name: fieldName,
        args,
        type: returnType,
        ...(!secretRoot && invDesc ? { description: invDesc } : {})
      },
      true
    );
    extractedAny = true;
  }

  return extractedAny;
}

interface ParsedRestPath {
  pathname: string;
  pathParams: string[];
  queryEntries: Array<[string, string]>;
}

function parseAndSanitizeRestPath(inv: Invariant): ParsedRestPath | null {
  const input = isRecord(inv.input) ? inv.input : {};
  const rawPath =
    typeof input.path === "string"
      ? input.path.trim()
      : typeof input.urlPath === "string"
        ? input.urlPath.trim()
        : "";
  if (!rawPath) return null;

  const cleanedRaw = redactVaultPaths(rawPath.replace(/\0/g, ""))
    .replace(URL_BASIC_AUTH_RE, "$1")
    .replace(/#.*$/, "");

  let pathname = "/";
  const queryEntries: Array<[string, string]> = [];
  const seenQueryKeys = new Set<string>();

  try {
    const fakeUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleanedRaw)
      ? new URL(cleanedRaw)
      : new URL(cleanedRaw.startsWith("/") ? `http://local.invalid${cleanedRaw}` : `http://local.invalid/${cleanedRaw}`);
    pathname = (fakeUrl.pathname || "/")
      .replace(/%7b/gi, "{")
      .replace(/%7d/gi, "}")
      .replace(/%3c/gi, "<")
      .replace(/%3e/gi, ">");
    for (const [k, v] of fakeUrl.searchParams.entries()) {
      const key = k.trim();
      if (!key || isForbiddenKey(key) || isSensitiveQueryName(key) || hasAuthSchemeValue(v)) continue;
      if (seenQueryKeys.has(key)) continue;
      seenQueryKeys.add(key);
      queryEntries.push([key, sanitizeSingleLineText(v)]);
    }
  } catch {
    const stripped = cleanedRaw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "") || "/";
    const qIdx = stripped.indexOf("?");
    pathname = qIdx >= 0 ? stripped.slice(0, qIdx) : stripped;
    if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  }

  // Merge explicit `input.query` parameters (skipping sensitive & forbidden keys)
  if (isRecord(input.query)) {
    for (const [rawKey, rawVal] of Object.entries(input.query)) {
      const key = rawKey.trim();
      if (!key || isForbiddenKey(key) || isSensitiveQueryName(key)) continue;
      if (rawVal === undefined || rawVal === null) continue;
      const valStr = String(rawVal);
      if (hasAuthSchemeValue(valStr)) continue;
      if (seenQueryKeys.has(key)) continue;
      seenQueryKeys.add(key);
      queryEntries.push([key, valStr]);
    }
  }

  // Extract path params like `:id`, `{userId}`, `<slug>`
  const pathParams: string[] = [];
  const segments = pathname.split("/").filter((seg) => seg.length > 0);
  for (const seg of segments) {
    let paramName: string | null = null;
    if (seg.startsWith(":") && seg.length > 1) {
      paramName = seg.slice(1);
    } else if (seg.startsWith("{") && seg.endsWith("}") && seg.length > 2) {
      paramName = seg.slice(1, -1);
    } else if (seg.startsWith("<") && seg.endsWith(">") && seg.length > 2) {
      paramName = seg.slice(1, -1);
    }
    if (paramName && !isForbiddenKey(paramName) && !isSensitiveQueryName(paramName)) {
      pathParams.push(paramName);
    }
  }

  return { pathname, pathParams, queryEntries };
}

function deriveRestFieldName(method: string, pathname: string): string {
  const rawSegments = pathname.split("/").filter((s) => s.length > 0);
  const staticSegments: string[] = [];
  let trailingParam: string | null = null;

  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    const isParam =
      (seg.startsWith(":") && seg.length > 1) ||
      (seg.startsWith("{") && seg.endsWith("}") && seg.length > 2) ||
      (seg.startsWith("<") && seg.endsWith(">") && seg.length > 2);
    if (isParam) {
      if (i === rawSegments.length - 1) {
        trailingParam = seg.replace(/^[:{<]+|[}>]+$/g, "");
      }
      continue;
    }
    staticSegments.push(seg);
  }

  // Strip leading `/api` / `/v1` prefixes only if descriptive segments follow
  const trimmedStatic = staticSegments.slice();
  while (
    trimmedStatic.length > 1 &&
    (/^(?:api|v\d+)$/i.test(trimmedStatic[0]))
  ) {
    trimmedStatic.shift();
  }

  const baseWords = trimmedStatic.length > 0 ? trimmedStatic.join(" ") : "root";
  const suffix = trailingParam ? ` by ${trailingParam}` : "";
  const fullPhrase = `${baseWords}${suffix}`;

  if (method === "GET") {
    return toCamelCase(fullPhrase, "queryRoot");
  }
  if (method === "HEAD") {
    return toCamelCase(`head ${fullPhrase}`, "headRoot");
  }
  if (method === "OPTIONS") {
    return toCamelCase(`options ${fullPhrase}`, "optionsRoot");
  }
  if (method === "POST") {
    return toCamelCase(`create ${fullPhrase}`, "createRoot");
  }
  if (method === "PUT") {
    return toCamelCase(`update ${fullPhrase}`, "updateRoot");
  }
  if (method === "PATCH") {
    return toCamelCase(`patch ${fullPhrase}`, "patchRoot");
  }
  if (method === "DELETE") {
    return toCamelCase(`delete ${fullPhrase}`, "deleteRoot");
  }
  return toCamelCase(`${method.toLowerCase()} ${fullPhrase}`, "operation");
}

function inferQueryArgType(key: string, value: unknown): GqlTypeRef {
  if (typeof value === "boolean") return namedType("Boolean");
  if (typeof value === "number") return namedType(Number.isInteger(value) ? "Int" : "Float");
  if (typeof value === "string") {
    if (value === "true" || value === "false") return namedType("Boolean");
    if (/^-?\d+$/.test(value) && !isIdLikeFieldName(key)) return namedType("Int");
    if (/^-?\d+\.\d+$/.test(value)) return namedType("Float");
  }
  return namedType(isIdLikeFieldName(key) ? "ID" : "String");
}

function processRestFallbackInvariant(inv: Invariant, builder: SchemaBuilder): boolean {
  const input = isRecord(inv.input) ? inv.input : {};
  const method = (typeof input.method === "string" ? input.method : "GET").trim().toUpperCase();
  if (!SUPPORTED_HTTP_METHODS.has(method)) {
    return false;
  }

  const parsedPath = parseAndSanitizeRestPath(inv);
  if (!parsedPath) return false;

  const rootKind: "query" | "mutation" = MUTATING_HTTP_METHODS.has(method) ? "mutation" : "query";
  const fieldName = deriveRestFieldName(method, parsedPath.pathname);
  const typeContext = toPascalCase(fieldName, "Payload");

  const args: GqlArg[] = [];
  const seenArgs = new Set<string>();

  // 1. Path parameters -> required scalar args
  for (const rawParam of parsedPath.pathParams) {
    const argName = sanitizeFieldIdentifier(toCamelCase(rawParam, "id"), "id");
    if (seenArgs.has(argName) || isSecretFieldName(rawParam) || isSecretFieldName(argName)) continue;
    seenArgs.add(argName);
    args.push({
      name: argName,
      type: nonNull(namedType(isIdLikeFieldName(argName) ? "ID" : "String"))
    });
  }

  // 2. Query parameters -> nullable scalar args (sensitive keys already stripped)
  const rawInputQuery = isRecord(input.query) ? input.query : undefined;
  for (const [rawKey, valStr] of parsedPath.queryEntries) {
    const argName = sanitizeFieldIdentifier(toCamelCase(rawKey, "param"), "param");
    if (seenArgs.has(argName) || isSecretFieldName(rawKey) || isSecretFieldName(argName)) continue;
    seenArgs.add(argName);
    const typedVal =
      rawInputQuery && !isForbiddenKey(rawKey) && hasOwn(rawInputQuery, rawKey)
        ? rawInputQuery[rawKey]
        : valStr;
    args.push({
      name: argName,
      type: inferQueryArgType(argName, typedVal)
    });
  }

  // 3. Request body (for mutating methods) -> `input: <OpPascal>Input!`
  if (MUTATING_HTTP_METHODS.has(method) && input.body !== undefined && input.body !== null) {
    const parsedBody = parseJsonBody(input.body);
    if (parsedBody !== undefined && parsedBody !== null) {
      const bodyType = inferTypeFromConcreteValue(
        parsedBody,
        builder,
        `${typeContext}Input`,
        "input",
        0,
        new Set<object>()
      );
      let argName = "input";
      let n = 2;
      while (seenArgs.has(argName)) {
        argName = `input${n}`;
        n += 1;
      }
      seenArgs.add(argName);
      args.push({
        name: argName,
        type: nonNull(bodyType)
      });
    }
  }

  // 4. Response return type from expected.jsonSchema -> expected.jsonSubset -> expected.bodyExact
  const expected = isRecord(inv.expected) ? inv.expected : {};
  let returnType: GqlTypeRef;

  if (isRecord(expected.jsonSchema)) {
    returnType = convertJsonSchemaToTypeRef(
      expected.jsonSchema,
      builder,
      `${typeContext}Response`,
      "output",
      0,
      new Set<object>(),
      { requireNonNull: true }
    );
  } else if (expected.jsonSubset !== undefined) {
    const inferred = inferTypeFromConcreteValue(
      expected.jsonSubset,
      builder,
      `${typeContext}Response`,
      "output",
      0,
      new Set<object>()
    );
    returnType = expected.jsonSubset === null ? inferred : nonNull(inferred);
  } else if (typeof expected.bodyExact === "string" && expected.bodyExact.trim()) {
    const parsedExact = parseJsonBody(expected.bodyExact);
    if (typeof parsedExact === "string") {
      returnType = nonNull(namedType("String"));
    } else {
      const inferred = inferTypeFromConcreteValue(
        parsedExact,
        builder,
        `${typeContext}Response`,
        "output",
        0,
        new Set<object>()
      );
      returnType = parsedExact === null ? inferred : nonNull(inferred);
    }
  } else {
    const status = Array.isArray(expected.status) ? expected.status[0] : expected.status;
    returnType = status === 204 ? nonNull(namedType("Boolean")) : namedType("String");
  }

  const invDesc = sanitizeDescription(inv.description);
  builder.addRootField(
    rootKind,
    {
      name: fieldName,
      args,
      type: returnType,
      ...(invDesc ? { description: invDesc } : {})
    },
    false
  );
  return true;
}

function renderSdl(
  builder: SchemaBuilder,
  title: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean,
  hasPlaceholderQuery: boolean
): string {
  const blocks: string[] = [];

  const headerLines = [
    "# GraphQL SDL exported by vibecode-anything",
    `# Title: ${sanitizeSingleLineText(title)}`
  ];
  if (includeSkippedComments && skippedIds.length > 0) {
    const safeIds = skippedIds.map((id) => sanitizeSingleLineText(id)).filter(Boolean);
    headerLines.push(
      `# Skipped ${skippedIds.length} non-exported ${skippedIds.length === 1 ? "invariant" : "invariants"}: ${safeIds.join(", ")}`
    );
  }
  blocks.push(headerLines.join("\n"));

  const scalars: GqlNamedType[] = [];
  const enums: GqlNamedType[] = [];
  const inputs: GqlNamedType[] = [];
  const objects: GqlNamedType[] = [];

  for (const def of builder.types.values()) {
    if (def.kind === "SCALAR") scalars.push(def);
    else if (def.kind === "ENUM") enums.push(def);
    else if (def.kind === "INPUT_OBJECT") inputs.push(def);
    else if (def.kind === "OBJECT") objects.push(def);
  }

  for (const s of scalars) {
    const lines: string[] = [];
    if (s.description) lines.push(formatSdlString(s.description));
    lines.push(`scalar ${s.name}`);
    blocks.push(lines.join("\n"));
  }

  for (const e of enums) {
    const lines: string[] = [];
    if (e.description) lines.push(formatSdlString(e.description));
    lines.push(`enum ${e.name} {`);
    for (const val of e.enumValues || []) {
      lines.push(`  ${val}`);
    }
    lines.push("}");
    blocks.push(lines.join("\n"));
  }

  for (const inp of inputs) {
    const lines: string[] = [];
    if (inp.description) lines.push(formatSdlString(inp.description));
    lines.push(`input ${inp.name} {`);
    const fields = inp.inputFields && inp.inputFields.length > 0
      ? inp.inputFields
      : [{ name: "value", type: namedType("String") }];
    for (const f of fields) {
      if (f.description) lines.push(`  ${formatSdlString(f.description)}`);
      lines.push(`  ${f.name}: ${renderTypeRefSdl(f.type)}`);
    }
    lines.push("}");
    blocks.push(lines.join("\n"));
  }

  const renderObjectBlock = (typeName: string, fields: readonly GqlField[], description?: string): string => {
    const lines: string[] = [];
    if (description) lines.push(formatSdlString(description));
    lines.push(`type ${typeName} {`);
    for (const f of fields) {
      if (f.description) lines.push(`  ${formatSdlString(f.description)}`);
      const argsPart =
        f.args.length > 0
          ? `(${f.args.map((a) => `${a.name}: ${renderTypeRefSdl(a.type)}`).join(", ")})`
          : "";
      lines.push(`  ${f.name}${argsPart}: ${renderTypeRefSdl(f.type)}`);
    }
    lines.push("}");
    return lines.join("\n");
  };

  for (const obj of objects) {
    const fields = obj.fields && obj.fields.length > 0
      ? obj.fields
      : [{ name: "id", args: [], type: namedType("ID") }];
    blocks.push(renderObjectBlock(obj.name, fields, obj.description));
  }

  const queryFields: GqlField[] = hasPlaceholderQuery
    ? [{ name: "_empty", args: [], type: namedType("Boolean") }]
    : [...builder.queryFields.values()];
  blocks.push(renderObjectBlock("Query", queryFields));

  if (builder.mutationFields.size > 0) {
    blocks.push(renderObjectBlock("Mutation", [...builder.mutationFields.values()]));
  }

  return `${blocks.join("\n\n")}\n`;
}

function buildIntrospectionTypeRef(
  ref: GqlTypeRef,
  builder: SchemaBuilder,
  depth = 0
): Record<string, unknown> {
  if (depth > 32) {
    return { kind: "SCALAR", name: "String", ofType: null };
  }
  if (ref.kind === "NON_NULL" && ref.ofType) {
    return {
      kind: "NON_NULL",
      name: null,
      ofType: buildIntrospectionTypeRef(ref.ofType, builder, depth + 1)
    };
  }
  if (ref.kind === "LIST" && ref.ofType) {
    return {
      kind: "LIST",
      name: null,
      ofType: buildIntrospectionTypeRef(ref.ofType, builder, depth + 1)
    };
  }
  const name = ref.name || "String";
  let kind: string = "SCALAR";
  if (BUILTIN_SCALARS.has(name)) {
    kind = "SCALAR";
  } else if (name === "Query" || name === "Mutation") {
    kind = "OBJECT";
  } else {
    const def = builder.types.get(name);
    kind = def ? def.kind : "SCALAR";
  }
  return { kind, name, ofType: null };
}

function buildIntrospectionField(field: GqlField, builder: SchemaBuilder): Record<string, unknown> {
  return {
    name: field.name,
    description: field.description ?? null,
    args: field.args.map((arg) => ({
      name: arg.name,
      description: arg.description ?? null,
      type: buildIntrospectionTypeRef(arg.type, builder),
      defaultValue: null
    })),
    type: buildIntrospectionTypeRef(field.type, builder),
    isDeprecated: false,
    deprecationReason: null
  };
}

function renderIntrospectionJson(
  builder: SchemaBuilder,
  hasPlaceholderQuery: boolean
): string {
  const types: Array<Record<string, unknown>> = [];

  const queryFields: GqlField[] = hasPlaceholderQuery
    ? [{ name: "_empty", args: [], type: namedType("Boolean") }]
    : [...builder.queryFields.values()];

  types.push({
    kind: "OBJECT",
    name: "Query",
    description: null,
    fields: queryFields.map((f) => buildIntrospectionField(f, builder)),
    inputFields: null,
    interfaces: [],
    enumValues: null,
    possibleTypes: null
  });

  const hasMutations = builder.mutationFields.size > 0;
  if (hasMutations) {
    types.push({
      kind: "OBJECT",
      name: "Mutation",
      description: null,
      fields: [...builder.mutationFields.values()].map((f) => buildIntrospectionField(f, builder)),
      inputFields: null,
      interfaces: [],
      enumValues: null,
      possibleTypes: null
    });
  }

  for (const def of builder.types.values()) {
    if (def.kind === "OBJECT") {
      const fields = def.fields && def.fields.length > 0
        ? def.fields
        : [{ name: "id", args: [], type: namedType("ID") }];
      types.push({
        kind: "OBJECT",
        name: def.name,
        description: def.description ?? null,
        fields: fields.map((f) => buildIntrospectionField(f, builder)),
        inputFields: null,
        interfaces: [],
        enumValues: null,
        possibleTypes: null
      });
    } else if (def.kind === "INPUT_OBJECT") {
      const inputFields = def.inputFields && def.inputFields.length > 0
        ? def.inputFields
        : [{ name: "value", type: namedType("String") }];
      types.push({
        kind: "INPUT_OBJECT",
        name: def.name,
        description: def.description ?? null,
        fields: null,
        inputFields: inputFields.map((f) => ({
          name: f.name,
          description: f.description ?? null,
          type: buildIntrospectionTypeRef(f.type, builder),
          defaultValue: null
        })),
        interfaces: null,
        enumValues: null,
        possibleTypes: null
      });
    } else if (def.kind === "ENUM") {
      types.push({
        kind: "ENUM",
        name: def.name,
        description: def.description ?? null,
        fields: null,
        inputFields: null,
        interfaces: null,
        enumValues: (def.enumValues || []).map((val) => ({
          name: val,
          description: null,
          isDeprecated: false,
          deprecationReason: null
        })),
        possibleTypes: null
      });
    } else if (def.kind === "SCALAR") {
      types.push({
        kind: "SCALAR",
        name: def.name,
        description: def.description ?? null,
        fields: null,
        inputFields: null,
        interfaces: null,
        enumValues: null,
        possibleTypes: null
      });
    }
  }

  for (const scalarName of BUILTIN_SCALAR_ORDER) {
    types.push({
      kind: "SCALAR",
      name: scalarName,
      description: null,
      fields: null,
      inputFields: null,
      interfaces: null,
      enumValues: null,
      possibleTypes: null
    });
  }

  const doc = {
    __schema: {
      queryType: { name: "Query" },
      mutationType: hasMutations ? { name: "Mutation" } : null,
      subscriptionType: null,
      types,
      directives: []
    }
  };

  return `${JSON.stringify(doc, null, 2)}\n`;
}

function suggestedFilenameFor(format: GraphqlExportFormat): string {
  return format === "introspection" ? "vibecode-introspection.json" : "vibecode-schema.graphql";
}

/**
 * Compile visible HTTP invariants from a ContractV02 into a valid GraphQL SDL (`.graphql`)
 * or W3C GraphQL Introspection JSON (`{ __schema: ... }`) schema.
 */
export function exportGraphqlSchema(
  contract: ContractV02,
  options: ExportGraphqlOptions = {}
): ExportGraphqlResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportGraphqlSchema requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "sdl";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported GraphQL export format "${String(formatRaw)}". Supported formats: sdl, introspection.`
    );
  }
  const format = formatRaw as GraphqlExportFormat;
  const includeRestFallback = options.includeRestFallback !== false;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const builder = new SchemaBuilder();
  const skippedIds: string[] = [];
  let exportedCount = 0;

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    // Holdouts are excluded completely: never in SDL, JSON, warnings, skippedCount, or comments.
    if (inv.holdout === true) {
      continue;
    }

    const invId = typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : "unknown";
    if (inv.type !== "http") {
      skippedIds.push(invId);
      continue;
    }

    const nativePayload = detectNativeGraphqlPayload(inv);
    if (nativePayload) {
      const ok = processNativeGraphqlInvariant(inv, nativePayload, builder);
      if (ok) {
        exportedCount += 1;
      } else {
        skippedIds.push(invId);
      }
      continue;
    }

    if (!includeRestFallback) {
      skippedIds.push(invId);
      continue;
    }

    const ok = processRestFallbackInvariant(inv, builder);
    if (ok) {
      exportedCount += 1;
    } else {
      skippedIds.push(invId);
    }
  }

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    "vibecode-graphql-schema";
  const title = sanitizeSingleLineText(rawTitle) || "vibecode-graphql-schema";

  const hasPlaceholderQuery = builder.queryFields.size === 0;
  if (hasPlaceholderQuery) {
    builder.addWarning(
      "No query operations were found; emitted placeholder Query._empty field to keep the GraphQL schema valid."
    );
  }

  const content =
    format === "introspection"
      ? renderIntrospectionJson(builder, hasPlaceholderQuery)
      : renderSdl(builder, title, skippedIds, includeSkippedComments, hasPlaceholderQuery);

  return {
    format,
    suggestedFilename: suggestedFilenameFor(format),
    content,
    exportedCount,
    skippedCount: skippedIds.length,
    warnings: builder.warnings,
    queryFields: [...builder.queryFields.keys()],
    mutationFields: [...builder.mutationFields.keys()],
    typeNames: [...builder.types.keys()]
  };
}

/**
 * Export and atomically write a GraphQL SDL or Introspection JSON schema to disk
 * (temp file + rename in target parent directory).
 */
export function writeGraphqlSchema(
  contract: ContractV02,
  outPath: string,
  options: ExportGraphqlOptions = {}
): ExportGraphqlResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeGraphqlSchema requires a valid non-empty outPath without NUL bytes."
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Cannot write GraphQL schema: "${resolvedOut}" is a directory.`,
      { fallbackHint: "Pass a file path (for example `.vibecode/schema.graphql`), not a directory." }
    );
  }
  const result = exportGraphqlSchema(contract, options);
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

function formatNameList(items: readonly string[], useColor: boolean, colorCode: string): string {
  if (items.length === 0) return style("none", ANSI.dim, useColor);
  const shown = items.slice(0, MAX_PRETTY_ITEMS).map((item) => sanitizeSingleLineText(item)).filter(Boolean);
  const rendered = shown.map((name) => style(name, colorCode, useColor)).join(", ");
  if (items.length > MAX_PRETTY_ITEMS) {
    return `${rendered} ${style(`(+${items.length - MAX_PRETTY_ITEMS} more)`, ANSI.dim, useColor)}`;
  }
  return rendered;
}

/**
 * Format a concise, sanitized terminal summary for a GraphQL schema export result.
 */
export function formatPrettyGraphqlExport(
  result: ExportGraphqlResult,
  outPath?: string,
  color?: boolean
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[GRAPHQL EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const formatLabel =
    result.format === "introspection"
      ? style("GraphQL Introspection JSON", ANSI.bold, useColor)
      : style("GraphQL SDL", ANSI.bold, useColor);
  lines.push(`${banner} ${formatLabel}`);

  const effectiveOut =
    (typeof outPath === "string" && outPath.trim()) ||
    (typeof result.outPath === "string" && result.outPath.trim()) ||
    "";
  if (effectiveOut) {
    lines.push(`Output:          ${sanitizeSingleLineText(effectiveOut)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const opLabel = result.exportedCount === 1 ? "operation" : "operations";
  const summaryParts = [
    `${result.exportedCount} ${opLabel}`,
    `${result.queryFields.length} ${result.queryFields.length === 1 ? "query" : "queries"}`,
    `${result.mutationFields.length} ${result.mutationFields.length === 1 ? "mutation" : "mutations"}`,
    `${result.typeNames.length} ${result.typeNames.length === 1 ? "type" : "types"}`
  ];
  if (result.skippedCount > 0) {
    summaryParts.push(`${result.skippedCount} skipped`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  lines.push(`Queries:         ${formatNameList(result.queryFields, useColor, ANSI.green)}`);
  lines.push(`Mutations:       ${formatNameList(result.mutationFields, useColor, ANSI.yellow)}`);
  lines.push(`Types:           ${formatNameList(result.typeNames, useColor, ANSI.cyan)}`);

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${style(sanitizeSingleLineText(warning), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
