import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract, validateJsonSchema } from "../core/schema.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders, redactHeaders } from "./trace.js";
import type {
  Diagnostic,
  HttpResponseObservation,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonSchema
} from "../core/types.js";

const GRAPHQL_MAX_INVARIANTS = 50;
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_SELECTION_DEPTH = 2;
const MAX_SELECTED_FIELDS_PER_TYPE = 25;
const MAX_TYPE_REF_DEPTH = 32;
const MAX_SUBSET_BYTES = 64 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;

const BUILTIN_SCALARS: ReadonlySet<string> = new Set(["String", "Int", "Float", "Boolean", "ID"]);
const EXTRA_SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  "x-csrf-token",
  "x-xsrf-token",
  "csrf-token"
]);
const TOP_LEVEL_SDL_KEYWORDS: ReadonlySet<string> = new Set([
  "schema",
  "type",
  "interface",
  "union",
  "enum",
  "input",
  "scalar",
  "directive",
  "extend"
]);

export interface GraphqlTypeRef {
  kind: "NAMED" | "NON_NULL" | "LIST";
  name?: string;
  ofType?: GraphqlTypeRef;
}

export interface GraphqlArgSpec {
  name: string;
  type: GraphqlTypeRef;
  required: boolean;
  defaultValue?: string;
  description?: string;
}

export interface GraphqlFieldSpec {
  name: string;
  args: GraphqlArgSpec[];
  type: GraphqlTypeRef;
  description?: string;
}

export interface GraphqlInputFieldSpec {
  name: string;
  type: GraphqlTypeRef;
  required: boolean;
  defaultValue?: string;
  description?: string;
}

export interface GraphqlTypeDef {
  kind: "OBJECT" | "INTERFACE" | "INPUT_OBJECT" | "ENUM" | "SCALAR" | "UNION";
  name: string;
  description?: string;
  fields?: GraphqlFieldSpec[];
  inputFields?: GraphqlInputFieldSpec[];
  enumValues?: string[];
  possibleTypes?: string[];
  interfaces?: string[];
}

export interface ParsedGraphqlSchema {
  queryRoot: string;
  mutationRoot: string | null;
  subscriptionRoot: string | null;
  queries: GraphqlFieldSpec[];
  mutations: GraphqlFieldSpec[];
  subscriptions: GraphqlFieldSpec[];
  skippedMutationCount: number;
  skippedSubscriptionCount: number;
  types: Record<string, GraphqlTypeDef>;
  scalars: string[];
  enums: Record<string, string[]>;
  inputs: Record<string, GraphqlInputFieldSpec[]>;
  unions: Record<string, string[]>;
  interfaces: Record<string, GraphqlFieldSpec[]>;
}

type TokenKind = "NAME" | "INT" | "FLOAT" | "STRING" | "PUNCT" | "EOF";

interface GraphqlToken {
  kind: TokenKind;
  value: string;
  line: number;
  col: number;
}

interface SelectedFieldNode {
  name: string;
  argsText: string;
  type: GraphqlTypeRef;
  children?: SelectedFieldNode[];
}

interface ParsedBaseUrl {
  safeBaseUrl: string;
  endpointPath: string;
  probeUrl: string;
  ephemeralBasicAuth: string | null;
  redactedSecrets: boolean;
  secretValues: string[];
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isGraphqlSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return isSensitiveHeader(lower) || EXTRA_SENSITIVE_HEADERS.has(lower);
}

function stripSensitiveHeaders(headers: Record<string, string> | undefined): {
  safe: Record<string, string>;
  redacted: boolean;
  secretValues: string[];
} {
  if (!isObject(headers)) return { safe: {}, redacted: false, secretValues: [] };
  const candidate: Record<string, string> = {};
  const secretValues: string[] = [];
  let redacted = false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    const valStr = String(rawVal);
    if (isGraphqlSensitiveHeader(key)) {
      redacted = true;
      const trimmedVal = valStr.trim();
      if (trimmedVal) {
        secretValues.push(trimmedVal);
        const bare = trimmedVal.replace(/^(?:bearer|basic|token|digest|apikey)\s+/i, "").trim();
        if (bare && bare !== trimmedVal) secretValues.push(bare);
      }
      continue;
    }
    candidate[key] = valStr;
  }
  const safe = redactHeaders(candidate, "strip");
  if (Object.keys(safe).length < Object.keys(candidate).length) {
    redacted = true;
  }
  return { safe, redacted, secretValues };
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

function isNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isNameContinue(code: number): boolean {
  return isNameStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function tokenizeGraphql(rawText: string): GraphqlToken[] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const tokens: GraphqlToken[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advanceLine = (): void => {
    line += 1;
    col = 1;
  };

  while (i < len) {
    const ch = text[i];
    const code = text.charCodeAt(i);

    // Ignored horizontal whitespace & commas (insignificant in GraphQL)
    if (ch === " " || ch === "\t" || ch === ",") {
      i += 1;
      col += 1;
      continue;
    }

    // Line terminators
    if (ch === "\n") {
      i += 1;
      advanceLine();
      continue;
    }
    if (ch === "\r") {
      i += text[i + 1] === "\n" ? 2 : 1;
      advanceLine();
      continue;
    }

    // Line comments `# ...`
    if (ch === "#") {
      i += 1;
      col += 1;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        i += 1;
        col += 1;
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Spread punctuator `...`
    if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
      tokens.push({ kind: "PUNCT", value: "...", line: startLine, col: startCol });
      i += 3;
      col += 3;
      continue;
    }

    // Single-character punctuators
    if (
      ch === "!" ||
      ch === "$" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === ":" ||
      ch === "=" ||
      ch === "@" ||
      ch === "[" ||
      ch === "]" ||
      ch === "{" ||
      ch === "|" ||
      ch === "}"
    ) {
      tokens.push({ kind: "PUNCT", value: ch, line: startLine, col: startCol });
      i += 1;
      col += 1;
      continue;
    }

    // Block string `"""..."""`
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      i += 3;
      col += 3;
      let val = "";
      let closed = false;
      while (i < len) {
        if (text[i] === "\\" && text[i + 1] === '"' && text[i + 2] === '"' && text[i + 3] === '"') {
          val += '"""';
          i += 4;
          col += 4;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          i += 3;
          col += 3;
          closed = true;
          break;
        }
        if (text[i] === "\n") {
          val += "\n";
          i += 1;
          advanceLine();
          continue;
        }
        if (text[i] === "\r") {
          val += "\n";
          i += text[i + 1] === "\n" ? 2 : 1;
          advanceLine();
          continue;
        }
        val += text[i];
        i += 1;
        col += 1;
      }
      if (!closed) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `Unterminated GraphQL block string at line ${startLine}, column ${startCol}`
        );
      }
      tokens.push({ kind: "STRING", value: val.trim(), line: startLine, col: startCol });
      continue;
    }

    // Single-line string `"..."`
    if (ch === '"') {
      i += 1;
      col += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        const c = text[i];
        if (c === "\n" || c === "\r") {
          throw new VibecodeError(
            "BRIDGE_FORMAT_ERROR",
            `Unterminated GraphQL string literal at line ${startLine}, column ${startCol}`
          );
        }
        if (c === '"') {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        if (c === "\\") {
          i += 1;
          col += 1;
          if (i >= len) {
            throw new VibecodeError(
              "BRIDGE_FORMAT_ERROR",
              `Unterminated escape in GraphQL string at line ${startLine}, column ${startCol}`
            );
          }
          const esc = text[i];
          if (esc === '"') { val += '"'; i += 1; col += 1; }
          else if (esc === "\\") { val += "\\"; i += 1; col += 1; }
          else if (esc === "/") { val += "/"; i += 1; col += 1; }
          else if (esc === "b") { val += "\b"; i += 1; col += 1; }
          else if (esc === "f") { val += "\f"; i += 1; col += 1; }
          else if (esc === "n") { val += "\n"; i += 1; col += 1; }
          else if (esc === "r") { val += "\r"; i += 1; col += 1; }
          else if (esc === "t") { val += "\t"; i += 1; col += 1; }
          else if (esc === "u") {
            if (text[i + 1] === "{") {
              const endBrace = text.indexOf("}", i + 2);
              const hex = endBrace > i + 2 ? text.slice(i + 2, endBrace) : "";
              if (!hex || !/^[0-9a-fA-F]{1,6}$/.test(hex)) {
                throw new VibecodeError(
                  "BRIDGE_FORMAT_ERROR",
                  `Invalid unicode escape in GraphQL string at line ${line}, column ${col}`
                );
              }
              const cp = parseInt(hex, 16);
              if (cp > 0x10ffff) {
                throw new VibecodeError(
                  "BRIDGE_FORMAT_ERROR",
                  `Unicode escape out of range at line ${line}, column ${col}`
                );
              }
              val += String.fromCodePoint(cp);
              const consumed = endBrace - i + 1;
              i = endBrace + 1;
              col += consumed;
            } else {
              const hex = text.slice(i + 1, i + 5);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                throw new VibecodeError(
                  "BRIDGE_FORMAT_ERROR",
                  `Invalid unicode escape in GraphQL string at line ${line}, column ${col}`
                );
              }
              val += String.fromCharCode(parseInt(hex, 16));
              i += 5;
              col += 5;
            }
          } else {
            throw new VibecodeError(
              "BRIDGE_FORMAT_ERROR",
              `Invalid escape sequence \\${esc} in GraphQL string at line ${line}, column ${col}`
            );
          }
          continue;
        }
        val += c;
        i += 1;
        col += 1;
      }
      if (!closed) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `Unterminated GraphQL string literal at line ${startLine}, column ${startCol}`
        );
      }
      tokens.push({ kind: "STRING", value: val, line: startLine, col: startCol });
      continue;
    }

    // Names
    if (isNameStart(code)) {
      const start = i;
      i += 1;
      col += 1;
      while (i < len && isNameContinue(text.charCodeAt(i))) {
        i += 1;
        col += 1;
      }
      tokens.push({ kind: "NAME", value: text.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    // Int or Float literal
    if (ch === "-" || isDigit(code)) {
      const start = i;
      let isFloat = false;
      if (ch === "-") {
        i += 1;
        col += 1;
        if (i >= len || !isDigit(text.charCodeAt(i))) {
          throw new VibecodeError(
            "BRIDGE_FORMAT_ERROR",
            `Invalid number token at line ${startLine}, column ${startCol}`
          );
        }
      }
      if (text[i] === "0") {
        i += 1;
        col += 1;
        if (i < len && isDigit(text.charCodeAt(i))) {
          throw new VibecodeError(
            "BRIDGE_FORMAT_ERROR",
            `Invalid leading zero in number at line ${startLine}, column ${startCol}`
          );
        }
      } else {
        while (i < len && isDigit(text.charCodeAt(i))) {
          i += 1;
          col += 1;
        }
      }
      if (i < len && text[i] === ".") {
        isFloat = true;
        i += 1;
        col += 1;
        if (i >= len || !isDigit(text.charCodeAt(i))) {
          throw new VibecodeError(
            "BRIDGE_FORMAT_ERROR",
            `Invalid fractional number at line ${startLine}, column ${startCol}`
          );
        }
        while (i < len && isDigit(text.charCodeAt(i))) {
          i += 1;
          col += 1;
        }
      }
      if (i < len && (text[i] === "e" || text[i] === "E")) {
        isFloat = true;
        i += 1;
        col += 1;
        if (i < len && (text[i] === "+" || text[i] === "-")) {
          i += 1;
          col += 1;
        }
        if (i >= len || !isDigit(text.charCodeAt(i))) {
          throw new VibecodeError(
            "BRIDGE_FORMAT_ERROR",
            `Invalid exponent in number at line ${startLine}, column ${startCol}`
          );
        }
        while (i < len && isDigit(text.charCodeAt(i))) {
          i += 1;
          col += 1;
        }
      }
      if (i < len && (isNameStart(text.charCodeAt(i)) || text[i] === ".")) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `Unexpected character '${text[i]}' after number at line ${line}, column ${col}`
        );
      }
      tokens.push({
        kind: isFloat ? "FLOAT" : "INT",
        value: text.slice(start, i),
        line: startLine,
        col: startCol
      });
      continue;
    }

    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `Unexpected character ${JSON.stringify(ch)} in GraphQL SDL at line ${startLine}, column ${startCol}`
    );
  }

  tokens.push({ kind: "EOF", value: "", line, col });
  return tokens;
}

interface SdlParseOutput {
  defsCount: number;
  hasStructuralDef: boolean;
  hasExplicitSchema: boolean;
  queryRoot: string | null;
  mutationRoot: string | null;
  subscriptionRoot: string | null;
  types: Record<string, GraphqlTypeDef>;
}

function mergeFields(existing: GraphqlFieldSpec[] | undefined, incoming: GraphqlFieldSpec[]): GraphqlFieldSpec[] {
  const result = existing ? existing.slice() : [];
  const indexByName = new Map<string, number>();
  for (let i = 0; i < result.length; i += 1) {
    indexByName.set(result[i].name, i);
  }
  for (const field of incoming) {
    const idx = indexByName.get(field.name);
    if (idx !== undefined) {
      result[idx] = field;
    } else {
      indexByName.set(field.name, result.length);
      result.push(field);
    }
  }
  return result;
}

function mergeInputFields(
  existing: GraphqlInputFieldSpec[] | undefined,
  incoming: GraphqlInputFieldSpec[]
): GraphqlInputFieldSpec[] {
  const result = existing ? existing.slice() : [];
  const indexByName = new Map<string, number>();
  for (let i = 0; i < result.length; i += 1) {
    indexByName.set(result[i].name, i);
  }
  for (const field of incoming) {
    const idx = indexByName.get(field.name);
    if (idx !== undefined) {
      result[idx] = field;
    } else {
      indexByName.set(field.name, result.length);
      result.push(field);
    }
  }
  return result;
}

function mergeUniqueStrings(existing: string[] | undefined, incoming: string[]): string[] {
  const out = existing ? existing.slice() : [];
  const seen = new Set(out);
  for (const item of incoming) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function parseSdlDefinitions(text: string): SdlParseOutput {
  const tokens = tokenizeGraphql(text);
  let pos = 0;

  const peek = (offset = 0): GraphqlToken => tokens[Math.min(pos + offset, tokens.length - 1)];
  const next = (): GraphqlToken => {
    const tok = peek();
    if (pos < tokens.length - 1) pos += 1;
    return tok;
  };

  const fail = (message: string, tok: GraphqlToken = peek()): never => {
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `GraphQL SDL syntax error at line ${tok.line}, column ${tok.col}: ${message}`
    );
  };

  const expectPunct = (val: string): void => {
    const tok = peek();
    if (tok.kind !== "PUNCT" || tok.value !== val) {
      fail(`expected '${val}', got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
    }
    next();
  };

  const expectName = (context = "identifier"): string => {
    const tok = peek();
    if (tok.kind !== "NAME") {
      fail(`expected ${context}, got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
    }
    next();
    return tok.value;
  };

  const expectKeyword = (kw: string): void => {
    const tok = peek();
    if (tok.kind !== "NAME" || tok.value !== kw) {
      fail(`expected '${kw}', got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
    }
    next();
  };

  const matchPunct = (val: string): boolean => {
    const tok = peek();
    if (tok.kind === "PUNCT" && tok.value === val) {
      next();
      return true;
    }
    return false;
  };

  const parseOptionalDescription = (): string | undefined => {
    if (peek().kind === "STRING") {
      return next().value;
    }
    return undefined;
  };

  const parseTypeRef = (depth = 0): GraphqlTypeRef => {
    if (depth > MAX_TYPE_REF_DEPTH) {
      fail("type nesting depth exceeded");
    }
    let ref: GraphqlTypeRef;
    if (matchPunct("[")) {
      const inner = parseTypeRef(depth + 1);
      expectPunct("]");
      ref = { kind: "LIST", ofType: inner };
    } else {
      const name = expectName("type name");
      ref = { kind: "NAMED", name };
    }
    if (matchPunct("!")) {
      ref = { kind: "NON_NULL", ofType: ref };
    }
    return ref;
  };

  const parseConstValue = (depth = 0): string => {
    if (depth > MAX_TYPE_REF_DEPTH) {
      fail("value nesting depth exceeded");
    }
    const tok = peek();
    if (tok.kind === "INT" || tok.kind === "FLOAT") {
      next();
      return tok.value;
    }
    if (tok.kind === "STRING") {
      next();
      return JSON.stringify(tok.value);
    }
    if (tok.kind === "NAME") {
      next();
      return tok.value;
    }
    if (tok.kind === "PUNCT" && tok.value === "[") {
      next();
      const parts: string[] = [];
      while (!(peek().kind === "PUNCT" && peek().value === "]")) {
        if (peek().kind === "EOF") fail("unterminated list value");
        parts.push(parseConstValue(depth + 1));
      }
      expectPunct("]");
      return `[${parts.join(", ")}]`;
    }
    if (tok.kind === "PUNCT" && tok.value === "{") {
      next();
      const parts: string[] = [];
      while (!(peek().kind === "PUNCT" && peek().value === "}")) {
        if (peek().kind === "EOF") fail("unterminated input object value");
        const fieldName = expectName("object field name");
        expectPunct(":");
        const fieldVal = parseConstValue(depth + 1);
        parts.push(`${fieldName}: ${fieldVal}`);
      }
      expectPunct("}");
      return `{ ${parts.join(", ")} }`;
    }
    return fail(`expected constant value, got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
  };

  const parseDirectives = (): number => {
    let count = 0;
    while (peek().kind === "PUNCT" && peek().value === "@") {
      count += 1;
      next();
      expectName("directive name");
      if (matchPunct("(")) {
        if (peek().kind === "PUNCT" && peek().value === ")") {
          fail("directive argument list cannot be empty");
        }
        while (!(peek().kind === "PUNCT" && peek().value === ")")) {
          if (peek().kind === "EOF") fail("unterminated directive arguments");
          expectName("directive argument name");
          expectPunct(":");
          parseConstValue();
        }
        expectPunct(")");
      }
    }
    return count;
  };

  const parseInputValueDef = (): GraphqlInputFieldSpec => {
    const description = parseOptionalDescription();
    const name = expectName("input value name");
    expectPunct(":");
    const type = parseTypeRef();
    let defaultValue: string | undefined;
    if (matchPunct("=")) {
      defaultValue = parseConstValue();
    }
    parseDirectives();
    return {
      name,
      type,
      required: type.kind === "NON_NULL" && defaultValue === undefined,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(description !== undefined ? { description } : {})
    };
  };

  const parseArgumentsDef = (): GraphqlArgSpec[] => {
    if (!matchPunct("(")) return [];
    const args: GraphqlArgSpec[] = [];
    while (!(peek().kind === "PUNCT" && peek().value === ")")) {
      if (peek().kind === "EOF") fail("unterminated argument list");
      args.push(parseInputValueDef());
    }
    expectPunct(")");
    return args;
  };

  const parseImplements = (): string[] => {
    const tok = peek();
    if (tok.kind !== "NAME" || tok.value !== "implements") return [];
    next();
    matchPunct("&");
    const list: string[] = [expectName("interface name")];
    while (true) {
      if (matchPunct("&")) {
        list.push(expectName("interface name"));
        continue;
      }
      // Legacy GraphQL 2016 comma-separated implements (`implements A, B {`)
      const upcoming = peek();
      if (upcoming.kind === "NAME" && !TOP_LEVEL_SDL_KEYWORDS.has(upcoming.value)) {
        list.push(expectName("interface name"));
        continue;
      }
      break;
    }
    return list;
  };

  const parseFieldsBlock = (): GraphqlFieldSpec[] => {
    expectPunct("{");
    const fields: GraphqlFieldSpec[] = [];
    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail("unterminated field block");
      const description = parseOptionalDescription();
      const name = expectName("field name");
      const args = parseArgumentsDef();
      expectPunct(":");
      const type = parseTypeRef();
      parseDirectives();
      fields.push({
        name,
        args,
        type,
        ...(description !== undefined ? { description } : {})
      });
    }
    expectPunct("}");
    return fields;
  };

  const parseInputFieldsBlock = (): GraphqlInputFieldSpec[] => {
    expectPunct("{");
    const fields: GraphqlInputFieldSpec[] = [];
    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail("unterminated input block");
      fields.push(parseInputValueDef());
    }
    expectPunct("}");
    return fields;
  };

  const parseEnumValuesBlock = (): string[] => {
    expectPunct("{");
    const values: string[] = [];
    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail("unterminated enum block");
      parseOptionalDescription();
      const valName = expectName("enum value");
      if (valName === "true" || valName === "false" || valName === "null") {
        fail(`invalid enum value '${valName}'`);
      }
      parseDirectives();
      values.push(valName);
    }
    expectPunct("}");
    return values;
  };

  const types: Record<string, GraphqlTypeDef> = {};
  let defsCount = 0;
  let hasStructuralDef = false;
  let hasExplicitSchema = false;
  let queryRoot: string | null = null;
  let mutationRoot: string | null = null;
  let subscriptionRoot: string | null = null;

  while (peek().kind !== "EOF") {
    const description = parseOptionalDescription();
    const isExtend = peek().kind === "NAME" && peek().value === "extend";
    if (isExtend) {
      next();
    }

    const kwTok = peek();
    if (kwTok.kind !== "NAME") {
      fail(`expected GraphQL definition keyword, got '${kwTok.value || "EOF"}'`, kwTok);
    }
    const kw = kwTok.value;
    next();
    defsCount += 1;

    if (kw === "schema") {
      if (!isExtend) hasExplicitSchema = true;
      const dirCount = parseDirectives();
      if (peek().kind === "PUNCT" && peek().value === "{") {
        hasStructuralDef = true;
        expectPunct("{");
        while (!(peek().kind === "PUNCT" && peek().value === "}")) {
          if (peek().kind === "EOF") fail("unterminated schema block");
          const opType = expectName("operation type");
          expectPunct(":");
          const rootName = expectName("root type name");
          if (opType === "query") queryRoot = rootName;
          else if (opType === "mutation") mutationRoot = rootName;
          else if (opType === "subscription") subscriptionRoot = rootName;
          else fail(`unknown schema operation type '${opType}'`);
        }
        expectPunct("}");
      } else if (!isExtend) {
        fail("schema definition must have a '{ ... }' block");
      } else if (dirCount > 0) {
        hasStructuralDef = true;
      }
      continue;
    }

    if (kw === "scalar") {
      const name = expectName("scalar name");
      const dirCount = parseDirectives();
      if (dirCount > 0 || /^[A-Z]/.test(name)) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (!existing) {
        types[name] = {
          kind: "SCALAR",
          name,
          ...(description !== undefined ? { description } : {})
        };
      }
      continue;
    }

    if (kw === "type") {
      const name = expectName("object type name");
      const interfaces = parseImplements();
      const dirCount = parseDirectives();
      const hasBrace = peek().kind === "PUNCT" && peek().value === "{";
      const fields = hasBrace ? parseFieldsBlock() : [];
      if (hasBrace || interfaces.length > 0 || dirCount > 0) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (existing && existing.kind !== "OBJECT") {
        fail(`cannot redefine ${existing.kind} '${name}' as OBJECT`);
      }
      types[name] = {
        kind: "OBJECT",
        name,
        ...(description !== undefined ? { description } : existing?.description ? { description: existing.description } : {}),
        fields: mergeFields(existing?.fields, fields),
        ...(interfaces.length > 0 || existing?.interfaces?.length
          ? { interfaces: mergeUniqueStrings(existing?.interfaces, interfaces) }
          : {})
      };
      continue;
    }

    if (kw === "interface") {
      const name = expectName("interface name");
      const interfaces = parseImplements();
      const dirCount = parseDirectives();
      const hasBrace = peek().kind === "PUNCT" && peek().value === "{";
      const fields = hasBrace ? parseFieldsBlock() : [];
      if (hasBrace || interfaces.length > 0 || dirCount > 0) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (existing && existing.kind !== "INTERFACE") {
        fail(`cannot redefine ${existing.kind} '${name}' as INTERFACE`);
      }
      types[name] = {
        kind: "INTERFACE",
        name,
        ...(description !== undefined ? { description } : existing?.description ? { description: existing.description } : {}),
        fields: mergeFields(existing?.fields, fields),
        ...(interfaces.length > 0 || existing?.interfaces?.length
          ? { interfaces: mergeUniqueStrings(existing?.interfaces, interfaces) }
          : {})
      };
      continue;
    }

    if (kw === "input") {
      const name = expectName("input type name");
      const dirCount = parseDirectives();
      const hasBrace = peek().kind === "PUNCT" && peek().value === "{";
      const inputFields = hasBrace ? parseInputFieldsBlock() : [];
      if (hasBrace || dirCount > 0) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (existing && existing.kind !== "INPUT_OBJECT") {
        fail(`cannot redefine ${existing.kind} '${name}' as INPUT_OBJECT`);
      }
      types[name] = {
        kind: "INPUT_OBJECT",
        name,
        ...(description !== undefined ? { description } : existing?.description ? { description: existing.description } : {}),
        inputFields: mergeInputFields(existing?.inputFields, inputFields)
      };
      continue;
    }

    if (kw === "enum") {
      const name = expectName("enum name");
      const dirCount = parseDirectives();
      const hasBrace = peek().kind === "PUNCT" && peek().value === "{";
      const enumValues = hasBrace ? parseEnumValuesBlock() : [];
      if (hasBrace || dirCount > 0) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (existing && existing.kind !== "ENUM") {
        fail(`cannot redefine ${existing.kind} '${name}' as ENUM`);
      }
      types[name] = {
        kind: "ENUM",
        name,
        ...(description !== undefined ? { description } : existing?.description ? { description: existing.description } : {}),
        enumValues: mergeUniqueStrings(existing?.enumValues, enumValues)
      };
      continue;
    }

    if (kw === "union") {
      const name = expectName("union name");
      const dirCount = parseDirectives();
      const members: string[] = [];
      const hasEq = matchPunct("=");
      if (hasEq) {
        matchPunct("|");
        members.push(expectName("union member type"));
        while (matchPunct("|")) {
          members.push(expectName("union member type"));
        }
      }
      if (hasEq || dirCount > 0) {
        hasStructuralDef = true;
      }
      const existing = types[name];
      if (existing && existing.kind !== "UNION") {
        fail(`cannot redefine ${existing.kind} '${name}' as UNION`);
      }
      types[name] = {
        kind: "UNION",
        name,
        ...(description !== undefined ? { description } : existing?.description ? { description: existing.description } : {}),
        possibleTypes: mergeUniqueStrings(existing?.possibleTypes, members)
      };
      continue;
    }

    if (kw === "directive" && !isExtend) {
      hasStructuralDef = true;
      expectPunct("@");
      expectName("directive name");
      parseArgumentsDef();
      if (peek().kind === "NAME" && peek().value === "repeatable") {
        next();
      }
      expectKeyword("on");
      matchPunct("|");
      expectName("directive location");
      while (matchPunct("|")) {
        expectName("directive location");
      }
      continue;
    }

    fail(`unexpected GraphQL top-level keyword '${kw}'`, kwTok);
  }

  return {
    defsCount,
    hasStructuralDef,
    hasExplicitSchema,
    queryRoot,
    mutationRoot,
    subscriptionRoot,
    types
  };
}

function extractIntrospectionSchemaObj(doc: unknown): Record<string, unknown> | null {
  if (!isObject(doc)) return null;
  if (isObject(doc.__schema)) return doc.__schema;
  if (isObject(doc.data) && isObject(doc.data.__schema)) return doc.data.__schema;
  return null;
}

export function isGraphqlIntrospectionDoc(doc: unknown): boolean {
  const schemaObj = extractIntrospectionSchemaObj(doc);
  if (!schemaObj || !Array.isArray(schemaObj.types)) return false;
  if (schemaObj.types.length === 0) return true;
  return schemaObj.types.every(
    (entry) => isObject(entry) && (typeof entry.name === "string" || typeof entry.kind === "string")
  );
}

export function isGraphqlSchemaText(text: string): boolean {
  if (typeof text !== "string") return false;
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const trimmed = cleaned.trim();
  if (!trimmed) return false;
  // Reject JSON objects/arrays and HTML/XML documents immediately
  const first = trimmed[0];
  if (first === "{" || first === "[" || first === "<") return false;
  try {
    const parsed = parseSdlDefinitions(trimmed);
    return parsed.defsCount > 0 && parsed.hasStructuralDef;
  } catch {
    return false;
  }
}

function convertIntrospectionTypeRef(raw: unknown, depth = 0): GraphqlTypeRef {
  if (depth > MAX_TYPE_REF_DEPTH || !isObject(raw)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "Malformed GraphQL introspection type reference");
  }
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (kind === "NON_NULL") {
    return { kind: "NON_NULL", ofType: convertIntrospectionTypeRef(raw.ofType, depth + 1) };
  }
  if (kind === "LIST") {
    return { kind: "LIST", ofType: convertIntrospectionTypeRef(raw.ofType, depth + 1) };
  }
  if (typeof raw.name !== "string" || !raw.name) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Malformed GraphQL introspection named type (kind=${kind || "unknown"})`);
  }
  return { kind: "NAMED", name: raw.name };
}

function parseIntrospectionInputValue(raw: unknown): GraphqlInputFieldSpec | null {
  if (!isObject(raw) || typeof raw.name !== "string" || !raw.name) return null;
  const type = convertIntrospectionTypeRef(raw.type);
  const defaultValue = typeof raw.defaultValue === "string" ? raw.defaultValue : undefined;
  const description = typeof raw.description === "string" ? raw.description : undefined;
  return {
    name: raw.name,
    type,
    required: type.kind === "NON_NULL" && defaultValue === undefined,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(description !== undefined ? { description } : {})
  };
}

function parseIntrospectionField(raw: unknown): GraphqlFieldSpec | null {
  if (!isObject(raw) || typeof raw.name !== "string" || !raw.name) return null;
  const type = convertIntrospectionTypeRef(raw.type);
  const rawArgs = Array.isArray(raw.args) ? raw.args : [];
  const args: GraphqlArgSpec[] = [];
  for (const rawArg of rawArgs) {
    const parsedArg = parseIntrospectionInputValue(rawArg);
    if (parsedArg) args.push(parsedArg);
  }
  const description = typeof raw.description === "string" ? raw.description : undefined;
  return {
    name: raw.name,
    args,
    type,
    ...(description !== undefined ? { description } : {})
  };
}

function finalizeParsedSchema(
  types: Record<string, GraphqlTypeDef>,
  roots: {
    hasExplicitSchema: boolean;
    queryRoot: string | null;
    mutationRoot: string | null;
    subscriptionRoot: string | null;
  }
): ParsedGraphqlSchema {
  const queryRootName = roots.queryRoot ?? (!roots.hasExplicitSchema ? "Query" : null);
  const mutationRootName =
    roots.mutationRoot ?? (!roots.hasExplicitSchema && types["Mutation"]?.kind === "OBJECT" ? "Mutation" : null);
  const subscriptionRootName =
    roots.subscriptionRoot ??
    (!roots.hasExplicitSchema && types["Subscription"]?.kind === "OBJECT" ? "Subscription" : null);

  if (!queryRootName) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "GraphQL schema does not define a Query root type");
  }
  const queryType = types[queryRootName];
  if (!queryType || queryType.kind !== "OBJECT") {
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `GraphQL Query root type '${queryRootName}' was not found as an OBJECT type`
    );
  }

  const queries = (queryType.fields || []).filter((f) => !f.name.startsWith("__"));
  if (queries.length === 0) {
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `GraphQL Query root '${queryRootName}' contains no queryable fields`
    );
  }

  const mutationType = mutationRootName ? types[mutationRootName] : undefined;
  const mutations =
    mutationType && mutationType.kind === "OBJECT"
      ? (mutationType.fields || []).filter((f) => !f.name.startsWith("__"))
      : [];

  const subscriptionType = subscriptionRootName ? types[subscriptionRootName] : undefined;
  const subscriptions =
    subscriptionType && subscriptionType.kind === "OBJECT"
      ? (subscriptionType.fields || []).filter((f) => !f.name.startsWith("__"))
      : [];

  const scalars: string[] = [];
  const enums: Record<string, string[]> = {};
  const inputs: Record<string, GraphqlInputFieldSpec[]> = {};
  const unions: Record<string, string[]> = {};
  const interfaces: Record<string, GraphqlFieldSpec[]> = {};

  for (const [name, def] of Object.entries(types)) {
    if (name.startsWith("__")) continue;
    if (def.kind === "SCALAR") {
      scalars.push(name);
    } else if (def.kind === "ENUM") {
      enums[name] = (def.enumValues || []).slice();
    } else if (def.kind === "INPUT_OBJECT") {
      inputs[name] = (def.inputFields || []).slice();
    } else if (def.kind === "UNION") {
      unions[name] = (def.possibleTypes || []).slice();
    } else if (def.kind === "INTERFACE") {
      interfaces[name] = (def.fields || []).filter((f) => !f.name.startsWith("__"));
    }
  }

  return {
    queryRoot: queryRootName,
    mutationRoot: mutationType && mutationType.kind === "OBJECT" ? mutationRootName : null,
    subscriptionRoot: subscriptionType && subscriptionType.kind === "OBJECT" ? subscriptionRootName : null,
    queries,
    mutations,
    subscriptions,
    skippedMutationCount: mutations.length,
    skippedSubscriptionCount: subscriptions.length,
    types,
    scalars,
    enums,
    inputs,
    unions,
    interfaces
  };
}

function parseIntrospectionSchema(doc: Record<string, unknown>): ParsedGraphqlSchema {
  if (!isGraphqlIntrospectionDoc(doc)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "Object is not a valid GraphQL introspection document");
  }
  const schemaObj = extractIntrospectionSchemaObj(doc)!;
  const rawTypes = schemaObj.types as unknown[];
  const types: Record<string, GraphqlTypeDef> = {};

  for (const rawType of rawTypes) {
    if (!isObject(rawType)) continue;
    const name = typeof rawType.name === "string" ? rawType.name : "";
    const kind = typeof rawType.kind === "string" ? rawType.kind : "";
    if (!name || name.startsWith("__")) continue;
    const description = typeof rawType.description === "string" ? rawType.description : undefined;

    if (kind === "OBJECT" || kind === "INTERFACE") {
      const rawFields = Array.isArray(rawType.fields) ? rawType.fields : [];
      const fields: GraphqlFieldSpec[] = [];
      for (const rf of rawFields) {
        const parsedField = parseIntrospectionField(rf);
        if (parsedField) fields.push(parsedField);
      }
      const rawIfaces = Array.isArray(rawType.interfaces) ? rawType.interfaces : [];
      const ifaceNames = rawIfaces
        .filter((x): x is Record<string, unknown> => isObject(x) && typeof x.name === "string" && x.name.length > 0)
        .map((x) => x.name as string);
      types[name] = {
        kind,
        name,
        ...(description !== undefined ? { description } : {}),
        fields,
        ...(ifaceNames.length > 0 ? { interfaces: ifaceNames } : {})
      };
    } else if (kind === "INPUT_OBJECT") {
      const rawInputFields = Array.isArray(rawType.inputFields) ? rawType.inputFields : [];
      const inputFields: GraphqlInputFieldSpec[] = [];
      for (const rif of rawInputFields) {
        const parsedField = parseIntrospectionInputValue(rif);
        if (parsedField) inputFields.push(parsedField);
      }
      types[name] = {
        kind: "INPUT_OBJECT",
        name,
        ...(description !== undefined ? { description } : {}),
        inputFields
      };
    } else if (kind === "ENUM") {
      const rawVals = Array.isArray(rawType.enumValues) ? rawType.enumValues : [];
      const enumValues = rawVals
        .filter((v): v is Record<string, unknown> => isObject(v) && typeof v.name === "string" && v.name.length > 0)
        .map((v) => v.name as string);
      types[name] = {
        kind: "ENUM",
        name,
        ...(description !== undefined ? { description } : {}),
        enumValues
      };
    } else if (kind === "UNION") {
      const rawPossible = Array.isArray(rawType.possibleTypes) ? rawType.possibleTypes : [];
      const possibleTypes = rawPossible
        .filter((v): v is Record<string, unknown> => isObject(v) && typeof v.name === "string" && v.name.length > 0)
        .map((v) => v.name as string);
      types[name] = {
        kind: "UNION",
        name,
        ...(description !== undefined ? { description } : {}),
        possibleTypes
      };
    } else if (kind === "SCALAR") {
      types[name] = {
        kind: "SCALAR",
        name,
        ...(description !== undefined ? { description } : {})
      };
    }
  }

  const hasQueryTypeKey = Object.prototype.hasOwnProperty.call(schemaObj, "queryType");
  const queryRoot =
    isObject(schemaObj.queryType) && typeof schemaObj.queryType.name === "string" && schemaObj.queryType.name
      ? schemaObj.queryType.name
      : hasQueryTypeKey
        ? null
        : "Query";
  const mutationRoot =
    isObject(schemaObj.mutationType) && typeof schemaObj.mutationType.name === "string" && schemaObj.mutationType.name
      ? schemaObj.mutationType.name
      : null;
  const subscriptionRoot =
    isObject(schemaObj.subscriptionType) &&
    typeof schemaObj.subscriptionType.name === "string" &&
    schemaObj.subscriptionType.name
      ? schemaObj.subscriptionType.name
      : null;

  return finalizeParsedSchema(types, {
    hasExplicitSchema: hasQueryTypeKey,
    queryRoot,
    mutationRoot,
    subscriptionRoot
  });
}

export function parseGraphqlSchema(input: string | Record<string, unknown>): ParsedGraphqlSchema {
  if (isObject(input)) {
    return parseIntrospectionSchema(input);
  }
  if (typeof input !== "string") {
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      "GraphQL schema input must be an SDL string or introspection JSON object"
    );
  }
  const cleaned = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const trimmed = cleaned.trim();
  if (!trimmed) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "GraphQL schema input is empty");
  }
  if (trimmed.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (err: unknown) {
      throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Malformed JSON in GraphQL input: ${errorMessage(err)}`);
    }
    if (!isObject(parsedJson) || !isGraphqlIntrospectionDoc(parsedJson)) {
      throw new VibecodeError("BRIDGE_FORMAT_ERROR", "JSON input is not a valid GraphQL introspection document");
    }
    return parseIntrospectionSchema(parsedJson);
  }
  const sdl = parseSdlDefinitions(trimmed);
  if (sdl.defsCount === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "No GraphQL SDL definitions found");
  }
  return finalizeParsedSchema(sdl.types, {
    hasExplicitSchema: sdl.hasExplicitSchema,
    queryRoot: sdl.queryRoot,
    mutationRoot: sdl.mutationRoot,
    subscriptionRoot: sdl.subscriptionRoot
  });
}

function unwrapNamedType(ref: GraphqlTypeRef): string {
  let cur: GraphqlTypeRef | undefined = ref;
  let guard = 0;
  while (cur && guard < MAX_TYPE_REF_DEPTH) {
    if (cur.kind === "NAMED") return cur.name || "String";
    cur = cur.ofType;
    guard += 1;
  }
  return "String";
}

function isLeafTypeName(typeName: string, schema: ParsedGraphqlSchema): boolean {
  if (BUILTIN_SCALARS.has(typeName)) return true;
  const def = schema.types[typeName];
  if (!def) return true;
  return def.kind === "SCALAR" || def.kind === "ENUM";
}

function synthesizeGraphqlValue(
  typeRef: GraphqlTypeRef,
  schema: ParsedGraphqlSchema,
  visitedInputs: ReadonlySet<string> = new Set()
): string {
  if (typeRef.kind === "NON_NULL" && typeRef.ofType) {
    return synthesizeGraphqlValue(typeRef.ofType, schema, visitedInputs);
  }
  if (typeRef.kind === "LIST" && typeRef.ofType) {
    return `[${synthesizeGraphqlValue(typeRef.ofType, schema, visitedInputs)}]`;
  }
  const name = typeRef.name || "String";
  if (name === "ID" || name === "String") return '"sample"';
  if (name === "Int") return "1";
  if (name === "Float") return "1.5";
  if (name === "Boolean") return "true";

  const def = schema.types[name];
  if (!def) return '"sample"';
  if (def.kind === "ENUM") {
    const firstVal = def.enumValues?.[0];
    return firstVal || "SAMPLE";
  }
  if (def.kind === "INPUT_OBJECT") {
    if (visitedInputs.has(name)) return "{}";
    const nextVisited = new Set(visitedInputs);
    nextVisited.add(name);
    const parts: string[] = [];
    for (const field of def.inputFields || []) {
      if (!field.required) continue;
      const val = synthesizeGraphqlValue(field.type, schema, nextVisited);
      parts.push(`${field.name}: ${val}`);
    }
    return parts.length > 0 ? `{ ${parts.join(", ")} }` : "{}";
  }
  return '"sample"';
}

function formatRequiredFieldArgs(args: readonly GraphqlArgSpec[], schema: ParsedGraphqlSchema): string {
  const requiredArgs = args.filter((a) => a.required);
  if (requiredArgs.length === 0) return "";
  const rendered = requiredArgs.map((arg) => `${arg.name}: ${synthesizeGraphqlValue(arg.type, schema)}`);
  return `(${rendered.join(", ")})`;
}

const TYPENAME_NODE: SelectedFieldNode = {
  name: "__typename",
  argsText: "",
  type: { kind: "NON_NULL", ofType: { kind: "NAMED", name: "String" } }
};

function buildSelectionNodes(
  typeRef: GraphqlTypeRef,
  schema: ParsedGraphqlSchema,
  depth: number,
  visitedTypes: ReadonlySet<string>
): SelectedFieldNode[] | undefined {
  const typeName = unwrapNamedType(typeRef);
  if (isLeafTypeName(typeName, schema)) {
    return undefined;
  }
  const def = schema.types[typeName];
  if (!def) return undefined;

  if (def.kind === "UNION") {
    return [TYPENAME_NODE];
  }

  if (def.kind !== "OBJECT" && def.kind !== "INTERFACE") {
    return undefined;
  }

  if (visitedTypes.has(typeName) || depth > MAX_SELECTION_DEPTH) {
    return [TYPENAME_NODE];
  }

  const nextVisited = new Set(visitedTypes);
  nextVisited.add(typeName);

  const fields = (def.fields || []).filter((f) => !f.name.startsWith("__"));
  const selected: SelectedFieldNode[] = [];

  // Pass 1: scalar and enum leaf fields
  for (const field of fields) {
    if (selected.length >= MAX_SELECTED_FIELDS_PER_TYPE) break;
    const targetName = unwrapNamedType(field.type);
    if (!isLeafTypeName(targetName, schema)) continue;
    selected.push({
      name: field.name,
      argsText: formatRequiredFieldArgs(field.args, schema),
      type: field.type
    });
  }

  // Pass 2: nested object / interface / union fields up to MAX_SELECTION_DEPTH
  if (depth < MAX_SELECTION_DEPTH) {
    for (const field of fields) {
      if (selected.length >= MAX_SELECTED_FIELDS_PER_TYPE) break;
      const targetName = unwrapNamedType(field.type);
      if (isLeafTypeName(targetName, schema)) continue;
      if (nextVisited.has(targetName)) continue;
      const subChildren = buildSelectionNodes(field.type, schema, depth + 1, nextVisited);
      if (!subChildren || subChildren.length === 0) continue;
      selected.push({
        name: field.name,
        argsText: formatRequiredFieldArgs(field.args, schema),
        type: field.type,
        children: subChildren
      });
    }
  }

  // Fallback for interfaces / pure-cycle objects / objects with no selectable scalar leaves
  if (selected.length === 0) {
    return [TYPENAME_NODE];
  }
  return selected;
}

function renderSelectionNode(node: SelectedFieldNode): string {
  if (!node.children || node.children.length === 0) {
    return `${node.name}${node.argsText}`;
  }
  return `${node.name}${node.argsText} { ${node.children.map(renderSelectionNode).join(" ")} }`;
}

function synthesizeOperationDocument(
  operationKind: "query" | "mutation",
  field: GraphqlFieldSpec,
  schema: ParsedGraphqlSchema
): { query: string; rootNode: SelectedFieldNode } {
  const children = buildSelectionNodes(field.type, schema, 1, new Set<string>());
  const rootNode: SelectedFieldNode = {
    name: field.name,
    argsText: formatRequiredFieldArgs(field.args, schema),
    type: field.type,
    ...(children ? { children } : {})
  };
  const query = `${operationKind} { ${renderSelectionNode(rootNode)} }`;
  return { query, rootNode };
}

function buildFieldJsonSchema(
  typeRef: GraphqlTypeRef,
  children: readonly SelectedFieldNode[] | undefined,
  schema: ParsedGraphqlSchema,
  depth = 0
): JsonSchema {
  if (depth >= MAX_TYPE_REF_DEPTH) return {};
  const isNonNull = typeRef.kind === "NON_NULL";
  const inner = isNonNull && typeRef.ofType ? typeRef.ofType : typeRef;

  if (inner.kind === "LIST" && inner.ofType) {
    return {
      type: isNonNull ? "array" : ["array", "null"],
      items: buildFieldJsonSchema(inner.ofType, children, schema, depth + 1)
    };
  }

  const name = inner.name || "String";
  if (name === "String" || name === "ID") {
    return { type: isNonNull ? "string" : ["string", "null"] };
  }
  if (name === "Int") {
    return { type: isNonNull ? "integer" : ["integer", "null"] };
  }
  if (name === "Float") {
    return { type: isNonNull ? "number" : ["number", "null"] };
  }
  if (name === "Boolean") {
    return { type: isNonNull ? "boolean" : ["boolean", "null"] };
  }

  const def = schema.types[name];
  if (def?.kind === "ENUM") {
    const vals = def.enumValues || [];
    if (vals.length > 0) {
      return isNonNull
        ? { type: "string", enum: [...vals] }
        : { type: ["string", "null"], enum: [...vals, null] };
    }
    return { type: isNonNull ? "string" : ["string", "null"] };
  }

  if (children && children.length > 0) {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const child of children) {
      properties[child.name] = buildFieldJsonSchema(child.type, child.children, schema, depth + 1);
      if (child.type.kind === "NON_NULL") {
        required.push(child.name);
      }
    }
    return {
      type: isNonNull ? "object" : ["object", "null"],
      ...(required.length > 0 ? { required } : {}),
      properties
    };
  }

  if (def?.kind === "OBJECT" || def?.kind === "INTERFACE" || def?.kind === "UNION") {
    return { type: isNonNull ? "object" : ["object", "null"] };
  }

  // Custom scalar
  return isNonNull ? { type: ["string", "number", "boolean", "object", "array"] } : {};
}

function buildResponseJsonSchema(rootNode: SelectedFieldNode, schema: ParsedGraphqlSchema): JsonSchema {
  return {
    type: "object",
    required: ["data"],
    properties: {
      data: {
        type: "object",
        required: [rootNode.name],
        properties: {
          [rootNode.name]: buildFieldJsonSchema(rootNode.type, rootNode.children, schema)
        }
      },
      // Reject non-null `errors` payloads via validateJsonSchema's property check when present
      errors: { type: "null" }
    }
  };
}

function observedJsonType(value: unknown): string | null {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (isObject(value)) return "object";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "string" || typeof value === "boolean") return typeof value;
  return null;
}

function refineJsonSchemaWithObserved(schema: JsonSchema, observed: unknown, depth = 0): JsonSchema {
  if (depth >= 16 || observed === undefined) return schema;
  // Tighten unconstrained custom scalar schemas using the observed non-null type
  const isCustomNonNullScalar =
    Array.isArray(schema.type) &&
    schema.type.length >= 4 &&
    !schema.properties &&
    !schema.items &&
    !schema.enum;
  const isUnconstrainedScalar =
    schema.type === undefined && !schema.properties && !schema.items && !schema.enum;

  if (isCustomNonNullScalar || isUnconstrainedScalar) {
    const obsType = observedJsonType(observed);
    if (obsType && obsType !== "null") {
      return isCustomNonNullScalar ? { type: obsType } : { type: [obsType, "null"] };
    }
    return schema;
  }

  if (Array.isArray(observed) && isObject(schema.items) && observed.length > 0) {
    const firstNonNull = observed.find((item) => item !== null && item !== undefined);
    if (firstNonNull !== undefined) {
      return {
        ...schema,
        items: refineJsonSchemaWithObserved(schema.items, firstNonNull, depth + 1)
      };
    }
    return schema;
  }

  if (isObject(observed) && isObject(schema.properties)) {
    const refinedProps: Record<string, JsonSchema> = {};
    for (const [k, propSchema] of Object.entries(schema.properties)) {
      if (k in observed) {
        refinedProps[k] = refineJsonSchemaWithObserved(propSchema, observed[k], depth + 1);
      } else {
        refinedProps[k] = propSchema;
      }
    }
    return { ...schema, properties: refinedProps };
  }

  return schema;
}

function parseAndSanitizeBaseUrl(rawBase: string): ParsedBaseUrl | null {
  const trimmed = rawBase.trim();
  if (!trimmed) return null;
  let u: URL;
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    u = new URL(normalized);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;

  let redactedSecrets = false;
  let ephemeralBasicAuth: string | null = null;
  const secretValues: string[] = [];
  if (u.username || u.password) {
    redactedSecrets = true;
    if (u.username) secretValues.push(u.username);
    if (u.password) secretValues.push(u.password);
    try {
      const decUser = decodeURIComponent(u.username);
      const decPass = decodeURIComponent(u.password);
      if (decUser) secretValues.push(decUser);
      if (decPass) secretValues.push(decPass);
      ephemeralBasicAuth = `${decUser}:${decPass}`;
    } catch {
      ephemeralBasicAuth = `${u.username}:${u.password}`;
    }
    u.username = "";
    u.password = "";
  }

  const safeParams = new URLSearchParams();
  for (const [k, v] of u.searchParams.entries()) {
    if (isSensitiveQueryParam(k)) {
      redactedSecrets = true;
      if (v) secretValues.push(v);
      continue;
    }
    safeParams.append(k, v);
  }

  const rawPathname = u.pathname || "/";
  const trimmedPath = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") : rawPathname;
  const endpointPath = trimmedPath && trimmedPath !== "/" ? trimmedPath : "/graphql";
  const safeQuery = safeParams.toString();
  const safeBaseUrl = `${u.origin}${trimmedPath === "/" ? "" : trimmedPath}${safeQuery ? `?${safeQuery}` : ""}`;
  const probeUrl = `${u.origin}${endpointPath}${safeQuery ? `?${safeQuery}` : ""}`;

  return {
    safeBaseUrl,
    endpointPath,
    probeUrl,
    ephemeralBasicAuth,
    redactedSecrets,
    secretValues
  };
}

function scrubSecretsFromText(
  text: string,
  rawBaseUrl: string,
  safeBaseUrl: string,
  secretValues: readonly string[] = []
): string {
  let out = text;
  if (rawBaseUrl && safeBaseUrl && rawBaseUrl !== safeBaseUrl) {
    out = out.split(rawBaseUrl).join(safeBaseUrl);
  }
  // Redact any `scheme://user:pass@host` credentials
  out = out.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@");
  // Redact sensitive URL query params (`?api_key=...`, `&token=...`)
  out = out.replace(/([?&])([^=&\s#]+)=([^&\s#]+)/g, (match, sep: string, key: string) =>
    isSensitiveQueryParam(key) ? `${sep}${key}=[REDACTED]` : match
  );
  // Redact any known secret values from baseUrl or sensitive headers
  for (const secret of secretValues) {
    if (secret && secret.length >= 3) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

async function fetchJson(
  url: string,
  { method = "POST", headers = {}, body, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const serializedBody =
    body === undefined || body === null
      ? undefined
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
  try {
    const res = await fetch(url, {
      method: method.toUpperCase(),
      headers,
      body: serializedBody,
      signal: ctrl.signal
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // ignore non-JSON body
    }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(t);
  }
}

function slugify(text: string, fallback = "op"): string {
  const s = String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = slugify(base, "inv");
  if (!id.startsWith("inv-")) id = `inv-${id}`;
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let n = 2;
  while (used.has(`${id}-${n}`)) n += 1;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function validateInvariantsOrThrow(invariants: Invariant[]): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: { name: "graphql", domains: ["api"], sources: [{ id: "src-1", kind: "graphql", ref: "inline", meta: {} }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  };
  const res = validateContract(contract);
  if (!res.ok) {
    const err = res.errors[0];
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `GraphQL ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

function looksLikeGraphqlFilePath(trimmed: string): boolean {
  if (/[\r\n{}]/.test(trimmed) || /\s/.test(trimmed)) return false;
  const ext = path.extname(trimmed).toLowerCase();
  return ext === ".graphql" || ext === ".gql" || ext === ".json";
}

export async function ingestGraphql(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError("TARGET_MISSING", "GraphQL ingestor requires --source <schema.graphql|introspection.json|sdl>");
  }

  const cwd = options.cwd || process.cwd();
  const rawSource = options.source;
  const trimmedSource = rawSource.trim();
  let rawText = "";
  let isFileSource = false;

  if (!/[\r\n]/.test(trimmedSource)) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    let exists = false;
    try {
      exists = fs.existsSync(candidatePath);
    } catch {
      exists = false;
    }
    if (exists) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(candidatePath);
      } catch (err: unknown) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Failed to stat GraphQL source ${trimmedSource}: ${errorMessage(err)}`);
      }
      if (!stat.isFile()) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `GraphQL source path is not a file: ${trimmedSource}`);
      }
      if (stat.size === 0) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `GraphQL source file is empty: ${trimmedSource}`);
      }
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `GraphQL source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes: ${trimmedSource}`
        );
      }
      try {
        rawText = fs.readFileSync(candidatePath, "utf8");
      } catch (err: unknown) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Failed to read GraphQL source ${trimmedSource}: ${errorMessage(err)}`);
      }
      isFileSource = true;
    } else if (looksLikeGraphqlFilePath(trimmedSource)) {
      throw new VibecodeError("TARGET_MISSING", `GraphQL schema file not found: ${trimmedSource}`);
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(rawSource, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        `Inline GraphQL schema exceeds maximum size of ${MAX_SOURCE_BYTES} bytes`
      );
    }
    rawText = rawSource;
  }

  const parsed = parseGraphqlSchema(rawText);
  const includeMutating = options.includeMutating === true;
  const offline = options.offline === true;
  const rawBaseUrl = typeof options.baseUrl === "string" ? options.baseUrl.trim() : "";
  const parsedBase = rawBaseUrl ? parseAndSanitizeBaseUrl(rawBaseUrl) : null;
  const warnings: Diagnostic[] = [];

  if (rawBaseUrl && !parsedBase) {
    warnings.push({
      code: "ADAPTER_DEGRADED",
      message: "Invalid GraphQL baseUrl provided; falling back to offline schema-derived expectations."
    });
  }

  const endpointPath = parsedBase?.endpointPath || "/graphql";
  const safeBaseUrl = parsedBase?.safeBaseUrl || "";
  let redactedSecrets = parsedBase?.redactedSecrets === true;

  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const { safe: safeOptionHeaders, redacted: headersRedacted, secretValues: headerSecrets } =
    stripSensitiveHeaders(globalHeaders);
  if (headersRedacted) redactedSecrets = true;
  const allSecretValues = [...(parsedBase?.secretValues || []), ...headerSecrets];

  const persistedHeaders: Record<string, string> = { ...safeOptionHeaders };
  if (!hasHeaderCaseInsensitive(persistedHeaders, "content-type")) {
    setHeaderCaseInsensitive(persistedHeaders, "content-type", "application/json");
  }

  // Ephemeral runtime probe headers (NEVER persisted in invariants, sources, or warnings)
  const probeHeaders = mergeHeaders({ "content-type": "application/json" }, globalHeaders);
  if (parsedBase?.ephemeralBasicAuth && !hasHeaderCaseInsensitive(probeHeaders, "authorization")) {
    const encoded = Buffer.from(parsedBase.ephemeralBasicAuth, "utf8").toString("base64");
    setHeaderCaseInsensitive(probeHeaders, "Authorization", `Basic ${encoded}`);
  }

  // Build operation list and emit a single summary BRIDGE_FORMAT_WARNING for skipped Mutation/Subscription operations
  const operations: Array<{ kind: "query" | "mutation"; field: GraphqlFieldSpec }> = parsed.queries.map((field) => ({
    kind: "query",
    field
  }));

  if (includeMutating) {
    for (const field of parsed.mutations) {
      operations.push({ kind: "mutation", field });
    }
    if (parsed.skippedSubscriptionCount > 0) {
      warnings.push({
        code: "BRIDGE_FORMAT_WARNING",
        message: `Skipped ${parsed.skippedSubscriptionCount} GraphQL Subscription operation(s) (HTTP POST ingest does not probe streaming subscriptions).`,
        details: {
          skippedMutationCount: 0,
          skippedSubscriptionCount: parsed.skippedSubscriptionCount
        }
      });
    }
  } else if (parsed.skippedMutationCount > 0 || parsed.skippedSubscriptionCount > 0) {
    const parts: string[] = [];
    if (parsed.skippedMutationCount > 0) parts.push(`${parsed.skippedMutationCount} Mutation`);
    if (parsed.skippedSubscriptionCount > 0) parts.push(`${parsed.skippedSubscriptionCount} Subscription`);
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Skipped ${parts.join(" and ")} GraphQL operation(s); pass includeMutating: true to include mutations.`,
      details: {
        skippedMutationCount: parsed.skippedMutationCount,
        skippedSubscriptionCount: parsed.skippedSubscriptionCount
      }
    });
  }

  let selectedOps = operations;
  if (operations.length > GRAPHQL_MAX_INVARIANTS) {
    selectedOps = operations.slice(0, GRAPHQL_MAX_INVARIANTS);
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `GraphQL schema exceeded maximum of ${GRAPHQL_MAX_INVARIANTS} emitted invariants; remaining operations were skipped.`
    });
  }

  const canProbe = !offline && parsedBase !== null;
  if (!canProbe && !(rawBaseUrl && !parsedBase)) {
    warnings.push({
      code: "ADAPTER_DEGRADED",
      message: offline
        ? "Offline mode: emitted schema-derived GraphQL invariants without live HTTP probing."
        : "No baseUrl provided: emitted schema-derived GraphQL invariants without live HTTP probing."
    });
  }

  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = deps.fetchJson || fetchJson;

  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];

  for (const op of selectedOps) {
    const { query, rootNode } = synthesizeOperationDocument(op.kind, op.field, parsed);
    const schemaDerivedJsonSchema = buildResponseJsonSchema(rootNode, parsed);

    let observedValid = false;
    let finalJsonSchema = schemaDerivedJsonSchema;
    let observedSubset: Record<string, unknown> | undefined;

    if (canProbe && parsedBase) {
      let observed: HttpResponseObservation | null = null;
      let probeErr: unknown = null;
      try {
        observed = await doFetch(parsedBase.probeUrl, {
          method: "POST",
          headers: probeHeaders,
          body: { query },
          timeoutMs
        });
      } catch (err: unknown) {
        probeErr = err;
      }

      if (probeErr !== null || !observed) {
        const safeErr = scrubSecretsFromText(
          probeErr ? errorMessage(probeErr) : "unknown error",
          rawBaseUrl,
          safeBaseUrl,
          allSecretValues
        );
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live GraphQL probe failed for ${op.kind} ${op.field.name}; fell back to schema-derived contract: ${safeErr}`
        });
      } else if (observed.status !== 200) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live GraphQL probe returned HTTP ${observed.status} for ${op.kind} ${op.field.name}; keeping schema-derived status 200 contract.`
        });
      } else if (!isObject(observed.json)) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live GraphQL probe returned non-JSON payload for ${op.kind} ${op.field.name}; keeping schema-derived contract.`
        });
      } else if (Array.isArray(observed.json.errors) && observed.json.errors.length > 0) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live GraphQL probe returned ${observed.json.errors.length} GraphQL error(s) for ${op.kind} ${op.field.name}; keeping strict schema-derived contract.`
        });
      } else if (isObject(observed.json.data) && op.field.name in observed.json.data) {
        const schemaErrors = validateJsonSchema(observed.json, schemaDerivedJsonSchema, "$");
        if (schemaErrors.length === 0) {
          observedValid = true;
          finalJsonSchema = refineJsonSchemaWithObserved(schemaDerivedJsonSchema, observed.json);
          if (observed.text.length <= MAX_SUBSET_BYTES) {
            observedSubset = { data: observed.json.data };
          }
        } else {
          warnings.push({
            code: "ADAPTER_DEGRADED",
            message: `Live GraphQL probe response for ${op.kind} ${op.field.name} violated schema (${schemaErrors[0].path}: ${schemaErrors[0].message}); keeping strict schema-derived contract.`
          });
        }
      } else {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live GraphQL probe response for ${op.kind} ${op.field.name} missing data.${op.field.name}; keeping schema-derived contract.`
        });
      }
    }

    const expected: InvariantExpected = {
      status: 200,
      jsonSchema: finalJsonSchema,
      ...(observedSubset !== undefined ? { jsonSubset: observedSubset } : {})
    };

    const input: InvariantInput = {
      method: "POST",
      path: endpointPath,
      headers: { ...persistedHeaders },
      body: { query }
    };

    const tags = ["api", "graphql", op.kind, observedValid ? "observed" : "schema-only"];
    invariants.push({
      id: uniqueId(`inv-graphql-${op.kind}-${slugify(op.field.name)}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description: `GraphQL ${op.kind} ${op.field.name} matches ${observedValid ? "observed" : "schema-derived"} contract`,
      tags,
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  validateInvariantsOrThrow(invariants);

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "graphql",
        ref: isFileSource ? trimmedSource : (safeBaseUrl || "inline"),
        meta: {
          ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
          endpointPath,
          queryRoot: parsed.queryRoot,
          queryCount: parsed.queries.length,
          ...(parsed.skippedMutationCount > 0 ? { skippedMutationCount: parsed.skippedMutationCount } : {}),
          ...(parsed.skippedSubscriptionCount > 0 ? { skippedSubscriptionCount: parsed.skippedSubscriptionCount } : {}),
          ...(redactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
