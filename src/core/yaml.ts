import { VibecodeError } from "./errors.js";

const MAX_YAML_BYTES = 4 * 1024 * 1024;
const MAX_YAML_DEPTH = 32;

const INT_DEC_RE = /^[+-]?(?:0|[1-9][0-9]*)$/;
const INT_HEX_RE = /^0x[0-9a-fA-F]+$/;
const INT_OCT_RE = /^0o[0-7]+$/;
const FLOAT_RE = /^[+-]?(?:\.[0-9]+|[0-9]+\.[0-9]+(?:[eE][+-]?[0-9]+)?|[0-9]+[eE][+-]?[0-9]+)$/;
const POS_INF_RE = /^[+]?\.(?:inf|Inf|INF)$/;
const NEG_INF_RE = /^-\.(?:inf|Inf|INF)$/;
const NAN_RE = /^\.(?:nan|NaN|NAN)$/;
const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/;

interface ParserState {
  lines: string[];
  index: number;
}

interface InlineLine {
  indent: number;
  rest: string;
  lineNo: number;
}

interface MappingSplit {
  key: string;
  rawValue: string;
  keyQuoted: boolean;
}

type BlockStyle = "|" | ">";
type ChompMode = "clip" | "strip" | "keep";

function fail(lineNo: number, message: string): never {
  throw new VibecodeError("CONTRACT_INVALID", `YAML parse error at line ${lineNo}: ${message}`);
}

function setSafeProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true
    });
  } else {
    obj[key] = value;
  }
}

function countIndent(line: string, lineNo: number): number {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " ") {
      i++;
    } else if (ch === "\t") {
      fail(lineNo, "Tabs are not allowed in YAML indentation");
    } else {
      break;
    }
  }
  return i;
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== " " && line[i] !== "\t") return false;
  }
  return true;
}

function isDocStart(trimmed: string): boolean {
  return trimmed === "---" || trimmed.startsWith("--- ") || trimmed.startsWith("---\t");
}

function isDocEnd(trimmed: string): boolean {
  return trimmed === "..." || trimmed.startsWith("... ") || trimmed.startsWith("...\t");
}

function isSequenceText(text: string): boolean {
  return text === "-" || text.startsWith("- ") || text.startsWith("-\t");
}

function stripInlineComment(segment: string): { text: string; hadComment: boolean } {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (inSingle) {
      if (ch === "'") {
        if (segment[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i++;
      } else if (ch === "\"") {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === "\"") {
      inDouble = true;
    } else if (ch === "#" && (i === 0 || segment[i - 1] === " " || segment[i - 1] === "\t")) {
      return { text: segment.slice(0, i).trimEnd(), hadComment: true };
    }
  }
  return { text: segment.trimEnd(), hadComment: false };
}

function parseHexEscape(text: string, start: number, digits: number, lineNo: number): { value: string; nextPos: number } {
  const hex = text.slice(start, start + digits);
  if (hex.length !== digits || !/^[0-9a-fA-F]+$/.test(hex)) {
    fail(lineNo, `Invalid hex escape sequence in double-quoted string`);
  }
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff) {
    fail(lineNo, `Unicode code point out of range in double-quoted string`);
  }
  return { value: String.fromCodePoint(code), nextPos: start + digits };
}

function scanDoubleQuoted(text: string, start: number, lineNo: number): { value: string; endIndex: number } {
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\"") {
      return { value: out, endIndex: i + 1 };
    }
    if (ch === "\\") {
      i++;
      if (i >= text.length) {
        fail(lineNo, "Unterminated escape sequence in double-quoted string");
      }
      const esc = text[i];
      switch (esc) {
        case "\"": out += "\""; i++; break;
        case "\\": out += "\\"; i++; break;
        case "/": out += "/"; i++; break;
        case "n": out += "\n"; i++; break;
        case "r": out += "\r"; i++; break;
        case "t": out += "\t"; i++; break;
        case "b": out += "\b"; i++; break;
        case "f": out += "\f"; i++; break;
        case "0": out += "\0"; i++; break;
        case "a": out += "\x07"; i++; break;
        case "v": out += "\x0b"; i++; break;
        case "e": out += "\x1b"; i++; break;
        case " ": out += " "; i++; break;
        case "N": out += "\u0085"; i++; break;
        case "_": out += "\u00a0"; i++; break;
        case "L": out += "\u2028"; i++; break;
        case "P": out += "\u2029"; i++; break;
        case "x": {
          const parsed = parseHexEscape(text, i + 1, 2, lineNo);
          out += parsed.value;
          i = parsed.nextPos;
          break;
        }
        case "u": {
          const parsed = parseHexEscape(text, i + 1, 4, lineNo);
          out += parsed.value;
          i = parsed.nextPos;
          break;
        }
        case "U": {
          const parsed = parseHexEscape(text, i + 1, 8, lineNo);
          out += parsed.value;
          i = parsed.nextPos;
          break;
        }
        default:
          fail(lineNo, `Invalid escape sequence "\\${esc}" in double-quoted string`);
      }
      continue;
    }
    out += ch;
    i++;
  }
  fail(lineNo, "Unterminated double-quoted string");
}

function scanSingleQuoted(text: string, start: number, lineNo: number): { value: string; endIndex: number } {
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      if (text[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, endIndex: i + 1 };
    }
    out += ch;
    i++;
  }
  fail(lineNo, "Unterminated single-quoted string");
}

function parsePlainScalar(raw: string, lineNo: number, allowFlowColon = false): unknown {
  const s = raw.trim();
  if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null;
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;

  if (!allowFlowColon && /:[ \t]/.test(s)) {
    fail(lineNo, `Unexpected ": " in unquoted scalar "${s}"`);
  }

  if (INT_DEC_RE.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n === 0 ? 0 : n;
  }
  if (INT_HEX_RE.test(s)) return Number.parseInt(s, 16);
  if (INT_OCT_RE.test(s)) return Number.parseInt(s.slice(2), 8);
  if (FLOAT_RE.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  if (POS_INF_RE.test(s)) return Infinity;
  if (NEG_INF_RE.test(s)) return -Infinity;
  if (NAN_RE.test(s)) return Number.NaN;

  return s;
}

function splitBlockMappingLine(content: string, lineNo: number): MappingSplit | null {
  if (content.length === 0) return null;
  if (content[0] === "[" || content[0] === "{") return null;
  if (isSequenceText(content)) return null;

  if (content[0] === "\"") {
    const quoted = scanDoubleQuoted(content, 0, lineNo);
    let pos = quoted.endIndex;
    while (pos < content.length && content[pos] === " ") pos++;
    if (content[pos] === ":" && (pos + 1 === content.length || content[pos + 1] === " " || content[pos + 1] === "\t")) {
      return { key: quoted.value, rawValue: content.slice(pos + 1).trimStart(), keyQuoted: true };
    }
    return null;
  }

  if (content[0] === "'") {
    const quoted = scanSingleQuoted(content, 0, lineNo);
    let pos = quoted.endIndex;
    while (pos < content.length && content[pos] === " ") pos++;
    if (content[pos] === ":" && (pos + 1 === content.length || content[pos + 1] === " " || content[pos + 1] === "\t")) {
      return { key: quoted.value, rawValue: content.slice(pos + 1).trimStart(), keyQuoted: true };
    }
    return null;
  }

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === "#" && (i === 0 || content[i - 1] === " " || content[i - 1] === "\t")) {
      return null;
    }
    if (ch === ":" && (i + 1 === content.length || content[i + 1] === " " || content[i + 1] === "\t")) {
      const rawKey = content.slice(0, i).trim();
      if (rawKey.length === 0) {
        fail(lineNo, "Empty mapping key");
      }
      return { key: rawKey, rawValue: content.slice(i + 1).trimStart(), keyQuoted: false };
    }
  }
  return null;
}

function skipIgnorable(state: ParserState): void {
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    if (isBlankLine(line)) {
      state.index++;
      continue;
    }
    const lineNo = state.index + 1;
    const indent = countIndent(line, lineNo);
    const trimmed = line.slice(indent);
    if (trimmed.startsWith("#")) {
      state.index++;
      continue;
    }
    break;
  }
}

interface FlowCursor {
  lines: string[];
  lineIdx: number;
  col: number;
}

function flowSkipWsAndComments(cur: FlowCursor): void {
  while (cur.lineIdx < cur.lines.length) {
    const line = cur.lines[cur.lineIdx];
    while (cur.col < line.length && (line[cur.col] === " " || line[cur.col] === "\t")) {
      cur.col++;
    }
    if (cur.col < line.length && line[cur.col] === "#") {
      cur.col = line.length;
    }
    if (cur.col >= line.length) {
      cur.lineIdx++;
      cur.col = 0;
      if (cur.lineIdx < cur.lines.length) {
        const nextLine = cur.lines[cur.lineIdx];
        if (!isBlankLine(nextLine)) {
          cur.col = countIndent(nextLine, cur.lineIdx + 1);
        }
      }
      continue;
    }
    break;
  }
}

function flowPeek(cur: FlowCursor): string | null {
  flowSkipWsAndComments(cur);
  if (cur.lineIdx >= cur.lines.length) return null;
  return cur.lines[cur.lineIdx][cur.col] ?? null;
}

function parseFlowDoubleQuoted(cur: FlowCursor): string {
  const startLine = cur.lineIdx + 1;
  const line = cur.lines[cur.lineIdx];
  const parsed = scanDoubleQuoted(line, cur.col, startLine);
  cur.col = parsed.endIndex;
  return parsed.value;
}

function parseFlowSingleQuoted(cur: FlowCursor): string {
  const startLine = cur.lineIdx + 1;
  const line = cur.lines[cur.lineIdx];
  const parsed = scanSingleQuoted(line, cur.col, startLine);
  cur.col = parsed.endIndex;
  return parsed.value;
}

function parseFlowPlainScalar(cur: FlowCursor, inMapping: boolean): string {
  const line = cur.lines[cur.lineIdx];
  const start = cur.col;
  while (cur.col < line.length) {
    const ch = line[cur.col];
    if (ch === "," || ch === "[" || ch === "]" || ch === "{" || ch === "}") {
      break;
    }
    if (ch === "#" && (cur.col === start || line[cur.col - 1] === " " || line[cur.col - 1] === "\t")) {
      break;
    }
    if (inMapping && ch === ":") {
      const next = line[cur.col + 1];
      if (
        next === undefined ||
        next === " " ||
        next === "\t" ||
        next === "," ||
        next === "]" ||
        next === "}" ||
        next === "[" ||
        next === "{"
      ) {
        break;
      }
    }
    cur.col++;
  }
  return line.slice(start, cur.col).trim();
}

function parseFlowValue(cur: FlowCursor, depth: number, inMapping: boolean): unknown {
  if (depth > MAX_YAML_DEPTH) {
    fail(cur.lineIdx + 1, `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }
  const ch = flowPeek(cur);
  if (ch === null) {
    fail(Math.min(cur.lineIdx + 1, cur.lines.length), "Unexpected end of input inside flow collection");
  }
  if (ch === "[") return parseFlowArray(cur, depth + 1);
  if (ch === "{") return parseFlowObject(cur, depth + 1);
  if (ch === "\"") return parseFlowDoubleQuoted(cur);
  if (ch === "'") return parseFlowSingleQuoted(cur);
  if (ch === "]" || ch === "}" || ch === ",") {
    fail(cur.lineIdx + 1, `Unexpected "${ch}" in flow collection`);
  }
  const raw = parseFlowPlainScalar(cur, inMapping);
  return parsePlainScalar(raw, cur.lineIdx + 1, false);
}

function parseFlowArray(cur: FlowCursor, depth: number): unknown[] {
  if (depth > MAX_YAML_DEPTH) {
    fail(cur.lineIdx + 1, `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }
  const startLine = cur.lineIdx + 1;
  cur.col++; // consume '['
  const items: unknown[] = [];

  while (true) {
    const ch = flowPeek(cur);
    if (ch === null) {
      fail(startLine, "Unterminated flow array '['");
    }
    if (ch === "]") {
      cur.col++;
      return items;
    }
    if (ch === ",") {
      fail(cur.lineIdx + 1, "Unexpected ',' in flow array");
    }
    items.push(parseFlowValue(cur, depth, false));
    const sep = flowPeek(cur);
    if (sep === ",") {
      cur.col++;
      // allow optional trailing comma before ']'
      if (flowPeek(cur) === "]") {
        cur.col++;
        return items;
      }
    } else if (sep === "]") {
      cur.col++;
      return items;
    } else {
      fail(cur.lineIdx + 1, `Expected ',' or ']' in flow array, found '${sep ?? "EOF"}'`);
    }
  }
}

function parseFlowObject(cur: FlowCursor, depth: number): Record<string, unknown> {
  if (depth > MAX_YAML_DEPTH) {
    fail(cur.lineIdx + 1, `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }
  const startLine = cur.lineIdx + 1;
  cur.col++; // consume '{'
  const obj: Record<string, unknown> = {};

  while (true) {
    const ch = flowPeek(cur);
    if (ch === null) {
      fail(startLine, "Unterminated flow object '{'");
    }
    if (ch === "}") {
      cur.col++;
      return obj;
    }
    if (ch === "," || ch === "]") {
      fail(cur.lineIdx + 1, `Unexpected '${ch}' in flow object`);
    }

    let key: string;
    if (ch === "\"") {
      key = parseFlowDoubleQuoted(cur);
    } else if (ch === "'") {
      key = parseFlowSingleQuoted(cur);
    } else {
      const rawKey = parseFlowPlainScalar(cur, true);
      if (rawKey.length === 0) {
        fail(cur.lineIdx + 1, "Empty key in flow object");
      }
      key = rawKey;
    }

    const colon = flowPeek(cur);
    if (colon !== ":") {
      fail(cur.lineIdx + 1, `Expected ':' after key "${key}" in flow object`);
    }
    cur.col++; // consume ':'

    const nextCh = flowPeek(cur);
    let value: unknown;
    if (nextCh === "," || nextCh === "}") {
      value = null;
    } else {
      value = parseFlowValue(cur, depth, true);
    }
    setSafeProp(obj, key, value);

    const sep = flowPeek(cur);
    if (sep === ",") {
      cur.col++;
      if (flowPeek(cur) === "}") {
        cur.col++;
        return obj;
      }
    } else if (sep === "}") {
      cur.col++;
      return obj;
    } else {
      fail(cur.lineIdx + 1, `Expected ',' or '}' in flow object, found '${sep ?? "EOF"}'`);
    }
  }
}

function parseFlowFromBlock(state: ParserState, lineIdx: number, startCol: number, depth: number): unknown {
  const cur: FlowCursor = { lines: state.lines, lineIdx, col: startCol };
  const value = parseFlowValue(cur, depth, false);
  const trailingLine = cur.lines[cur.lineIdx] ?? "";
  const trailing = stripInlineComment(trailingLine.slice(cur.col)).text.trim();
  if (trailing.length > 0) {
    fail(cur.lineIdx + 1, `Unexpected trailing content "${trailing}" after flow collection`);
  }
  state.index = cur.lineIdx + 1;
  return value;
}

function parseBlockScalarHeader(rawHeader: string, lineNo: number): { style: BlockStyle; chomp: ChompMode; explicitIndent: number | null } {
  const { text } = stripInlineComment(rawHeader);
  const trimmed = text.trim();
  const match = BLOCK_SCALAR_HEADER_RE.exec(trimmed);
  if (!match) {
    fail(lineNo, `Invalid block scalar header "${trimmed}"`);
  }
  const style = match[1] as BlockStyle;
  const chompChar = match[2] || match[5] || "";
  const indentChar = match[3] || match[4] || "";
  const chomp: ChompMode = chompChar === "-" ? "strip" : chompChar === "+" ? "keep" : "clip";
  const explicitIndent = indentChar ? Number.parseInt(indentChar, 10) : null;
  return { style, chomp, explicitIndent };
}

function parseBlockScalar(
  state: ParserState,
  rawHeader: string,
  parentIndent: number,
  headerLineNo: number
): string {
  const { style, chomp, explicitIndent } = parseBlockScalarHeader(rawHeader, headerLineNo);
  let contentIndent: number | null = explicitIndent !== null ? Math.max(0, parentIndent) + explicitIndent : null;
  const rawCollected: Array<{ line: string; empty: boolean; spaces: number }> = [];
  let maxLeadingBlankSpaces = 0;
  let seenNonEmpty = false;

  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    const lineNo = state.index + 1;

    if (isBlankLine(line)) {
      let sp = 0;
      while (sp < line.length && line[sp] === " ") sp++;
      if (!seenNonEmpty) {
        if (sp > maxLeadingBlankSpaces) maxLeadingBlankSpaces = sp;
      }
      rawCollected.push({ line, empty: true, spaces: sp });
      state.index++;
      continue;
    }

    // Count leading spaces, rejecting tabs in structural indentation before contentIndent.
    let spaces = 0;
    while (spaces < line.length) {
      const ch = line[spaces];
      if (ch === " ") {
        spaces++;
      } else if (ch === "\t") {
        if (contentIndent === null || spaces < contentIndent) {
          fail(lineNo, "Tabs are not allowed in YAML indentation");
        }
        break;
      } else {
        break;
      }
    }

    if (spaces === 0) {
      const trimmed = line.trim();
      if (isDocStart(trimmed) || isDocEnd(trimmed)) {
        break;
      }
    }

    if (contentIndent === null) {
      if (spaces <= parentIndent) {
        break;
      }
      if (maxLeadingBlankSpaces > spaces) {
        fail(lineNo, "Leading empty line in block scalar is more indented than content");
      }
      contentIndent = spaces;
    } else if (spaces < contentIndent) {
      break;
    }

    seenNonEmpty = true;
    rawCollected.push({ line, empty: false, spaces });
    state.index++;
  }

  // Separate trailing blank lines.
  let trailingEmptyCount = 0;
  while (rawCollected.length > 0 && rawCollected[rawCollected.length - 1].empty) {
    rawCollected.pop();
    trailingEmptyCount++;
  }

  if (rawCollected.length === 0) {
    if (chomp === "keep") return "\n".repeat(trailingEmptyCount);
    return "";
  }

  const effectiveIndent = contentIndent ?? 0;
  const lines = rawCollected.map((entry) =>
    entry.empty
      ? entry.line.length > effectiveIndent ? entry.line.slice(effectiveIndent) : ""
      : entry.line.slice(effectiveIndent)
  );

  let body: string;
  if (style === "|") {
    body = lines.join("\n");
  } else {
    body = foldBlockLines(lines);
  }

  if (chomp === "strip") return body;
  if (chomp === "clip") return `${body}\n`;
  return `${body}\n${"\n".repeat(trailingEmptyCount)}`;
}

function isMoreIndented(line: string): boolean {
  return line.length > 0 && (line[0] === " " || line[0] === "\t");
}

function foldBlockLines(lines: string[]): string {
  // Preserve any leading empty lines verbatim.
  let idx = 0;
  let out = "";
  while (idx < lines.length && lines[idx] === "") {
    out += "\n";
    idx++;
  }
  if (idx >= lines.length) return out;

  out += lines[idx];
  let prev = lines[idx];
  idx++;

  while (idx < lines.length) {
    let emptyCount = 0;
    while (idx < lines.length && lines[idx] === "") {
      emptyCount++;
      idx++;
    }
    if (idx >= lines.length) break;
    const curr = lines[idx];
    const prevNormal = !isMoreIndented(prev);
    const currNormal = !isMoreIndented(curr);
    if (prevNormal && currNormal) {
      out += emptyCount === 0 ? " " : "\n".repeat(emptyCount);
    } else {
      out += "\n".repeat(emptyCount + 1);
    }
    out += curr;
    prev = curr;
    idx++;
  }

  return out;
}

function parseQuotedScalarLine(rawValue: string, lineNo: number): string {
  const quote = rawValue[0];
  const parsed = quote === "\""
    ? scanDoubleQuoted(rawValue, 0, lineNo)
    : scanSingleQuoted(rawValue, 0, lineNo);
  const trailing = stripInlineComment(rawValue.slice(parsed.endIndex)).text.trim();
  if (trailing.length > 0) {
    fail(lineNo, `Unexpected trailing content "${trailing}" after quoted scalar`);
  }
  return parsed.value;
}

function parseInlineValue(
  state: ParserState,
  rawValue: string,
  lineIdx: number,
  parentIndent: number,
  depth: number
): unknown {
  const lineNo = lineIdx + 1;
  const trimmedStart = rawValue.trimStart();
  if (trimmedStart.length === 0) {
    state.index = lineIdx + 1;
    return parseNestedAfterEmpty(state, parentIndent, depth);
  }

  // Comment-only value on the key line means the value is nested on subsequent lines (or null).
  if (trimmedStart[0] === "#") {
    state.index = lineIdx + 1;
    return parseNestedAfterEmpty(state, parentIndent, depth);
  }

  // Block scalar header.
  if (trimmedStart[0] === "|" || trimmedStart[0] === ">") {
    state.index = lineIdx + 1;
    return parseBlockScalar(state, trimmedStart, parentIndent, lineNo);
  }

  // Flow array or flow object (possibly multiline).
  if (trimmedStart[0] === "[" || trimmedStart[0] === "{") {
    const line = state.lines[lineIdx];
    const startCol = line.length - rawValue.length + (rawValue.length - trimmedStart.length);
    return parseFlowFromBlock(state, lineIdx, startCol, depth);
  }

  // Quoted string scalar.
  if (trimmedStart[0] === "\"" || trimmedStart[0] === "'") {
    state.index = lineIdx + 1;
    return parseQuotedScalarLine(trimmedStart, lineNo);
  }

  // Unexpected stray flow closing delimiter.
  if (trimmedStart[0] === "]" || trimmedStart[0] === "}" || trimmedStart[0] === ",") {
    fail(lineNo, `Unexpected "${trimmedStart[0]}" at start of value`);
  }

  // Plain scalar (possibly continuing onto more-indented plain lines).
  const stripped = stripInlineComment(trimmedStart);
  let combined = stripped.text.trim();
  state.index = lineIdx + 1;

  if (!stripped.hadComment && !/:[ \t]/.test(combined)) {
    while (state.index < state.lines.length) {
      // Count blank lines ahead before deciding whether a continuation line follows.
      let lookahead = state.index;
      let blankLines = 0;
      while (lookahead < state.lines.length && isBlankLine(state.lines[lookahead])) {
        blankLines++;
        lookahead++;
      }
      if (lookahead >= state.lines.length) break;
      const nextLine = state.lines[lookahead];
      const nextLineNo = lookahead + 1;
      const nextIndent = countIndent(nextLine, nextLineNo);
      const nextText = nextLine.slice(nextIndent);
      if (nextText.startsWith("#")) break;
      if (nextIndent === 0 && (isDocStart(nextText) || isDocEnd(nextText))) break;
      if (nextIndent <= parentIndent) break;
      if (isSequenceText(nextText)) break;
      if (splitBlockMappingLine(nextText, nextLineNo) !== null) break;

      const cont = stripInlineComment(nextText);
      const contText = cont.text.trim();
      if (/:[ \t]/.test(contText)) break;
      combined += blankLines > 0 ? `${"\n".repeat(blankLines)}${contText}` : ` ${contText}`;
      state.index = lookahead + 1;
      if (cont.hadComment) break;
    }
  }

  return parsePlainScalar(combined, lineNo, false);
}

function parseNestedAfterEmpty(state: ParserState, parentIndent: number, depth: number): unknown {
  skipIgnorable(state);
  if (state.index >= state.lines.length) return null;

  const line = state.lines[state.index];
  const lineNo = state.index + 1;
  const nextIndent = countIndent(line, lineNo);
  const nextText = line.slice(nextIndent);

  if (nextIndent === 0 && (isDocStart(nextText) || isDocEnd(nextText))) return null;

  // YAML 1.2 allows indent-less block sequences directly under a mapping key at the same indent.
  if (nextIndent === parentIndent && isSequenceText(nextText)) {
    return parseBlockSequence(state, nextIndent, depth + 1);
  }
  if (nextIndent <= parentIndent) {
    return null;
  }
  return parseBlockNode(state, nextIndent, depth + 1);
}

function parseBlockMapping(
  state: ParserState,
  mapIndent: number,
  depth: number,
  inlineFirst?: InlineLine
): Record<string, unknown> {
  if (depth > MAX_YAML_DEPTH) {
    fail((inlineFirst?.lineNo ?? state.index + 1), `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }

  const obj: Record<string, unknown> = {};

  if (inlineFirst) {
    const split = splitBlockMappingLine(inlineFirst.rest, inlineFirst.lineNo);
    if (!split) {
      fail(inlineFirst.lineNo, `Expected mapping entry`);
    }
    const val = parseInlineValue(state, split.rawValue, inlineFirst.lineNo - 1, mapIndent, depth);
    setSafeProp(obj, split.key, val);
  }

  while (true) {
    skipIgnorable(state);
    if (state.index >= state.lines.length) break;

    const lineIdx = state.index;
    const lineNo = lineIdx + 1;
    const line = state.lines[lineIdx];
    const indent = countIndent(line, lineNo);
    const content = line.slice(indent);

    if (indent === 0 && (isDocStart(content) || isDocEnd(content))) {
      break;
    }
    if (indent < mapIndent) {
      break;
    }
    if (indent > mapIndent) {
      fail(lineNo, `Unexpected indentation (expected ${mapIndent}, found ${indent})`);
    }

    const split = splitBlockMappingLine(content, lineNo);
    if (!split) {
      break;
    }

    const val = parseInlineValue(state, split.rawValue, lineIdx, mapIndent, depth);
    setSafeProp(obj, split.key, val);
  }

  return obj;
}

function parseBlockSequence(
  state: ParserState,
  seqIndent: number,
  depth: number,
  inlineFirst?: InlineLine
): unknown[] {
  if (depth > MAX_YAML_DEPTH) {
    fail((inlineFirst?.lineNo ?? state.index + 1), `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }

  const items: unknown[] = [];
  let pendingInline: InlineLine | undefined = inlineFirst;

  while (true) {
    let lineIdx: number;
    let lineNo: number;
    let content: string;
    let dashIndent: number;

    if (pendingInline) {
      lineIdx = pendingInline.lineNo - 1;
      lineNo = pendingInline.lineNo;
      content = pendingInline.rest;
      dashIndent = pendingInline.indent;
      pendingInline = undefined;
    } else {
      skipIgnorable(state);
      if (state.index >= state.lines.length) break;

      lineIdx = state.index;
      lineNo = lineIdx + 1;
      const line = state.lines[lineIdx];
      dashIndent = countIndent(line, lineNo);
      content = line.slice(dashIndent);

      if (dashIndent === 0 && (isDocStart(content) || isDocEnd(content))) {
        break;
      }
      if (dashIndent < seqIndent) {
        break;
      }
      if (dashIndent > seqIndent) {
        fail(lineNo, `Unexpected indentation in sequence (expected ${seqIndent}, found ${dashIndent})`);
      }
      if (!isSequenceText(content)) {
        break;
      }
    }

    // Consume '-' and measure spacing after '-'.
    let afterDashPos = 1;
    while (afterDashPos < content.length && content[afterDashPos] === " ") {
      afterDashPos++;
    }
    if (afterDashPos < content.length && content[afterDashPos] === "\t") {
      fail(lineNo, "Tabs are not allowed in YAML indentation");
    }

    const rest = content.slice(afterDashPos);
    const contentCol = dashIndent + afterDashPos;

    if (rest.length === 0 || rest.startsWith("#")) {
      state.index = lineIdx + 1;
      skipIgnorable(state);
      if (state.index >= state.lines.length) {
        items.push(null);
        break;
      }
      const nextLine = state.lines[state.index];
      const nextLineNo = state.index + 1;
      const nextIndent = countIndent(nextLine, nextLineNo);
      const nextText = nextLine.slice(nextIndent);
      if (nextIndent === 0 && (isDocStart(nextText) || isDocEnd(nextText))) {
        items.push(null);
        break;
      }
      if (nextIndent <= seqIndent) {
        items.push(null);
      } else {
        items.push(parseBlockNode(state, nextIndent, depth + 1));
      }
      continue;
    }

    if (isSequenceText(rest)) {
      items.push(parseBlockSequence(state, contentCol, depth + 1, { indent: contentCol, rest, lineNo }));
      continue;
    }

    if (rest[0] === "|" || rest[0] === ">") {
      state.index = lineIdx + 1;
      items.push(parseBlockScalar(state, rest, seqIndent, lineNo));
      continue;
    }

    if (rest[0] === "[" || rest[0] === "{") {
      items.push(parseFlowFromBlock(state, lineIdx, contentCol, depth));
      continue;
    }

    if (splitBlockMappingLine(rest, lineNo) !== null) {
      items.push(parseBlockMapping(state, contentCol, depth + 1, { indent: contentCol, rest, lineNo }));
      continue;
    }

    items.push(parseInlineValue(state, rest, lineIdx, seqIndent, depth));
  }

  return items;
}

function parseBlockNode(state: ParserState, indent: number, depth: number): unknown {
  if (depth > MAX_YAML_DEPTH) {
    fail(state.index + 1, `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`);
  }
  const lineIdx = state.index;
  const lineNo = lineIdx + 1;
  const line = state.lines[lineIdx];
  const content = line.slice(indent);

  if (isSequenceText(content)) {
    return parseBlockSequence(state, indent, depth);
  }
  if (content[0] === "[" || content[0] === "{") {
    return parseFlowFromBlock(state, lineIdx, indent, depth);
  }
  if (content[0] === "|" || content[0] === ">") {
    state.index = lineIdx + 1;
    return parseBlockScalar(state, content, indent - 1, lineNo);
  }
  if (splitBlockMappingLine(content, lineNo) !== null) {
    return parseBlockMapping(state, indent, depth);
  }
  return parseInlineValue(state, content, lineIdx, indent - 1, depth);
}

/**
 * Parse a YAML 1.2 document (OpenAPI 3.x / Swagger 2.0 subset) with zero runtime dependencies.
 * Enforces 4 MB input size limit, max nesting depth of 32, and strict indentation/syntax checks.
 */
export function parseYaml(text: string): unknown {
  if (typeof text !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "YAML input must be a string");
  }
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (normalized.length > MAX_YAML_BYTES || Buffer.byteLength(normalized, "utf8") > MAX_YAML_BYTES) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `YAML input exceeds maximum allowed size of ${MAX_YAML_BYTES} bytes`
    );
  }

  const unified = normalized.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = (unified.endsWith("\n") ? unified.slice(0, -1) : unified).split("\n");
  const state: ParserState = { lines, index: 0 };

  // Skip leading comments, blank lines, and optional YAML directives before document start.
  skipIgnorable(state);
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    const lineNo = state.index + 1;
    const indent = countIndent(line, lineNo);
    const content = line.slice(indent);
    if (indent === 0 && content.startsWith("%")) {
      state.index++;
      skipIgnorable(state);
      continue;
    }
    break;
  }

  if (state.index >= state.lines.length) return null;

  let root: unknown = null;
  const firstIdx = state.index;
  const firstLineNo = firstIdx + 1;
  const firstLine = state.lines[firstIdx];
  const firstIndent = countIndent(firstLine, firstLineNo);
  const firstContent = firstLine.slice(firstIndent);

  if (firstIndent === 0 && isDocEnd(firstContent)) {
    return null;
  }

  if (firstIndent === 0 && isDocStart(firstContent)) {
    const afterMarker = firstContent.slice(3).trimStart();
    if (afterMarker.length === 0 || afterMarker.startsWith("#")) {
      state.index = firstIdx + 1;
      skipIgnorable(state);
      if (state.index >= state.lines.length) return null;
      const nextLine = state.lines[state.index];
      const nextLineNo = state.index + 1;
      const nextIndent = countIndent(nextLine, nextLineNo);
      const nextContent = nextLine.slice(nextIndent);
      if (nextIndent === 0 && isDocEnd(nextContent)) return null;
      root = parseBlockNode(state, nextIndent, 1);
    } else {
      root = parseInlineValue(state, afterMarker, firstIdx, -1, 1);
    }
  } else {
    root = parseBlockNode(state, firstIndent, 1);
  }

  skipIgnorable(state);
  if (state.index < state.lines.length) {
    const remLine = state.lines[state.index];
    const remLineNo = state.index + 1;
    const remIndent = countIndent(remLine, remLineNo);
    const remContent = remLine.slice(remIndent);
    if (!(remIndent === 0 && isDocEnd(remContent))) {
      fail(remLineNo, `Unexpected content "${remContent.slice(0, 40)}"`);
    }
  }

  return root;
}
