#!/usr/bin/env node
// Clean zero-dependency Node.js rewrite of astanin/python-tabulate CLI.
import fs from "node:fs";
import os from "node:os";

const USAGE = `Usage: tabulate [options] [FILE ...]

Pretty-print tabular data. Use Python module for more features.

FILE                      a filename of the file with tabular data;
                          if "-" or missing, read data from stdin.

Options:

-h, --help                show this message

INPUT:
-r, --read FILEFORMAT     parse input FILEs as:
                          rsv (REGEXP-separated values, default),
                          csv (comma-separated valued, Excel dialect),
                          jsonl (one JSON object per line)
-s REGEXP, --sep REGEXP   column separator for rsv data (default: whitespace)

FORMAT:
--headers HEADERS         HEADERS can be one of:
                          "firstrow" (for csv and rsv data),
                          "keys" (for jsonl data),
                          "HEADER1,HEADER2,..." (for csv and rsv data),
                          "KEY1:HEADER1,KEY2:HEADER2,..." (for jsonl data)
-1                        use the first row of input data as a table header
                          (the same as --headers firstrow)
-F FPFMT, --float FPFMT   floating point number format (default: g)
-I INTFMT, --int INTFMT   integer point number format (default: "")
-f FMT, --format FMT      set output table format (default: simple)

Supported output formats: asciidoc, colon_grid, double_grid, double_outline,
fancy_grid, fancy_outline, github, grid, heavy_grid, heavy_outline, html, jira,
latex, latex_booktabs, latex_longtable, latex_raw, mediawiki, mixed_grid, mixed_outline,
moinmoin, orgtbl, outline, pipe, plain, presto, pretty, psql, rounded_grid,
rounded_outline, rst, simple, simple_grid, simple_outline, textile, tsv, unsafehtml.

OUTPUT:
-o FILE, --output FILE    print table to FILE (default: stdout)

`;

const SUPPORTED_FORMATS = new Set([
  "asciidoc", "colon_grid", "double_grid", "double_outline",
  "fancy_grid", "fancy_outline", "github", "grid", "heavy_grid", "heavy_outline",
  "html", "jira", "latex", "latex_booktabs", "latex_longtable", "latex_raw",
  "mediawiki", "mixed_grid", "mixed_outline", "moinmoin", "orgtbl", "outline",
  "pipe", "plain", "presto", "pretty", "psql", "rounded_grid", "rounded_outline",
  "rst", "simple", "simple_grid", "simple_outline", "textile", "tsv", "unsafehtml"
]);

const SHORT_OPTS_WITH_ARG = new Set(["H", "r", "o", "s", "F", "I", "f"]);
const SHORT_OPTS_NO_ARG = new Set(["h", "1"]);
const LONG_OPTS = new Map([
  ["help", false],
  ["header", false],
  ["headers", true],
  ["read", true],
  ["output", true],
  ["sep", true],
  ["float", true],
  ["int", true],
  ["colalign", true],
  ["format", true]
]);

function parseGetopt(argv) {
  const opts = [];
  const args = [];
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : null;
      const matches = [...LONG_OPTS.keys()].filter((k) => k.startsWith(name));
      let resolved = null;
      if (LONG_OPTS.has(name)) {
        resolved = name;
      } else if (matches.length === 1) {
        resolved = matches[0];
      } else if (matches.length > 1) {
        throw new Error(`option --${name} not a unique prefix`);
      } else {
        throw new Error(`option --${name} not recognized`);
      }
      const needsArg = LONG_OPTS.get(resolved);
      if (needsArg) {
        if (inlineVal !== null) {
          opts.push([`--${resolved}`, inlineVal]);
        } else if (i + 1 < argv.length) {
          opts.push([`--${resolved}`, argv[++i]]);
        } else {
          throw new Error(`option --${resolved} requires argument`);
        }
      } else {
        if (inlineVal !== null) {
          throw new Error(`option --${resolved} must not have an argument`);
        }
        opts.push([`--${resolved}`, ""]);
      }
      i++;
    } else if (tok.startsWith("-") && tok.length > 1) {
      let j = 1;
      while (j < tok.length) {
        const ch = tok[j];
        if (SHORT_OPTS_NO_ARG.has(ch)) {
          opts.push([`-${ch}`, ""]);
          j++;
        } else if (SHORT_OPTS_WITH_ARG.has(ch)) {
          if (j + 1 < tok.length) {
            opts.push([`-${ch}`, tok.slice(j + 1)]);
          } else if (i + 1 < argv.length) {
            opts.push([`-${ch}`, argv[++i]]);
          } else {
            throw new Error(`option -${ch} requires argument`);
          }
          break;
        } else {
          throw new Error(`option -${ch} not recognized`);
        }
      }
      i++;
    } else {
      args.push(...argv.slice(i));
      break;
    }
  }
  return { opts, args };
}

// --- Input readers ---
function readRsv(text, sep) {
  const re = new RegExp(sep);
  const lines = text.split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    rows.push(line.replace(/\s+$/, "").split(re));
  }
  return rows;
}

function readCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i++;
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 2;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else {
      field += ch;
      i++;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function readJsonl(text) {
  if (!text) return [];
  const rawLines = text.match(/[^\r\n]*(?:\r?\n|$)/g) || [];
  const rows = [];
  for (const line of rawLines) {
    if (line === "") continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

// --- Type detection & formatting ---
const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function classifyCell(val) {
  if (val === null || val === undefined) return "none";
  if (typeof val === "boolean") return "bool";
  if (typeof val === "number") return Number.isInteger(val) ? "int" : "float";
  const s = String(val).trim();
  if (s === "") return "str";
  if (INT_RE.test(s) && !(s.replace(/^[+-]/, "").length > 1 && s.replace(/^[+-]/, "").startsWith("0"))) {
    return "int";
  }
  if (FLOAT_RE.test(s) && s !== "." && Number.isFinite(Number(s))) {
    return "float";
  }
  return "str";
}

function mergeColType(a, b) {
  if (a === "none") return b;
  if (b === "none") return a;
  if (a === b) return a;
  if ((a === "int" && b === "float") || (a === "float" && b === "int")) return "float";
  return "str";
}

function addGrouping(intPart, sep) {
  const neg = intPart.startsWith("-") || intPart.startsWith("+");
  const sign = neg ? intPart[0] : "";
  const digits = neg ? intPart.slice(1) : intPart;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  return sign + grouped;
}

function formatInt(n, intfmt) {
  const num = typeof n === "number" ? Math.trunc(n) : BigInt(String(n).trim());
  const raw = String(num);
  if (!intfmt || intfmt === "d") return raw;
  const m = intfmt.match(/^([+-])?(0)?(\d+)?([,_])?([dxXob])?$/);
  if (!m) return raw;
  const [, signOpt, zeroPad, widthStr, groupSep, kind] = m;
  let s = raw;
  if (kind === "x") s = num.toString(16);
  else if (kind === "X") s = num.toString(16).toUpperCase();
  else if (kind === "o") s = num.toString(8);
  else if (kind === "b") s = num.toString(2);
  if (groupSep) s = addGrouping(s, groupSep);
  if (signOpt === "+" && !s.startsWith("-")) s = "+" + s;
  if (widthStr) {
    const w = Number(widthStr);
    if (s.length < w) {
      if (zeroPad) {
        const hasSign = s.startsWith("-") || s.startsWith("+");
        s = (hasSign ? s[0] : "") + "0".repeat(w - s.length) + (hasSign ? s.slice(1) : s);
      } else {
        s = " ".repeat(w - s.length) + s;
      }
    }
  }
  return s;
}

function formatFloatGeneral(num, precision, upper) {
  if (Object.is(num, -0)) num = 0;
  const p = Math.max(1, precision);
  const exp = num === 0 ? 0 : Math.floor(Math.log10(Math.abs(num)));
  if (num !== 0 && (exp < -4 || exp >= p)) {
    const raw = num.toExponential(p - 1);
    const [mant, ePart] = raw.split("e");
    const trimmedMant = mant.includes(".") ? mant.replace(/\.?0+$/, "") : mant;
    const eSign = ePart[0];
    const eDigits = ePart.slice(1).padStart(2, "0");
    return `${trimmedMant}${upper ? "E" : "e"}${eSign}${eDigits}`;
  }
  const fixedDigits = Math.max(0, p - 1 - exp);
  let s = num.toFixed(fixedDigits);
  if (s.includes(".")) s = s.replace(/\.?0+$/, "");
  return s;
}

function roundHalfToEven(num, decimals) {
  if (!Number.isFinite(num)) return String(num);
  if (Object.is(num, -0)) num = 0;
  const neg = num < 0;
  const abs = Math.abs(num);
  const factor = Math.pow(10, decimals);
  const scaled = abs * factor;
  const fl = Math.floor(scaled);
  const diff = scaled - fl;
  let rounded;
  if (Math.abs(diff - 0.5) <= 1e-12 * Math.max(1, scaled)) {
    rounded = fl % 2 === 0 ? fl : fl + 1;
  } else {
    rounded = Math.round(scaled);
  }
  const s = (rounded / factor).toFixed(decimals);
  return neg && rounded !== 0 ? "-" + s : s;
}

function formatFloat(val, floatfmt) {
  const num = Number(String(val).trim());
  if (!Number.isFinite(num)) return String(val);
  if (!floatfmt || floatfmt === "g") return formatFloatGeneral(num, 6, false);
  const m = floatfmt.match(/^([+-])?(0)?(\d+)?([,_])?(?:\.(\d+))?([fFgGeE%])$/);
  if (!m) return formatFloatGeneral(num, 6, false);
  const [, signOpt, zeroPad, widthStr, groupSep, precStr, kind] = m;
  const prec = precStr !== undefined ? Number(precStr) : 6;
  let s;
  if (kind === "f" || kind === "F") {
    s = roundHalfToEven(num, prec);
  } else if (kind === "g" || kind === "G") {
    s = formatFloatGeneral(num, prec, kind === "G");
  } else if (kind === "e" || kind === "E") {
    const [mant, ePart] = num.toExponential(prec).split("e");
    s = `${mant}${kind}${ePart[0]}${ePart.slice(1).padStart(2, "0")}`;
  } else if (kind === "%") {
    s = `${roundHalfToEven(num * 100, prec)}%`;
  } else {
    s = String(num);
  }
  if (groupSep) {
    const [ip, fp] = s.split(".");
    s = fp !== undefined ? `${addGrouping(ip, groupSep)}.${fp}` : addGrouping(ip, groupSep);
  }
  if (signOpt === "+" && !s.startsWith("-")) s = "+" + s;
  if (widthStr) {
    const w = Number(widthStr);
    if (s.length < w) s = (zeroPad ? "0" : " ").repeat(w - s.length) + s;
  }
  return s;
}

function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

const LATEX_ESCAPES = new Map([
  ["&", "\\&"], ["%", "\\%"], ["$", "\\$"], ["#", "\\#"],
  ["_", "\\_"], ["^", "\\^{}"], ["{", "\\{"], ["}", "\\}"],
  ["~", "\\textasciitilde{}"], ["\\", "\\textbackslash{}"],
  ["<", "$<$"], [">", "$>$"]
]);

function escapeLatex(s) {
  let out = "";
  for (const ch of s) out += LATEX_ESCAPES.get(ch) ?? ch;
  return out;
}

// --- Alignment ---
function alignStr(s, width, align) {
  const pad = Math.max(0, width - s.length);
  if (align === "right") return " ".repeat(pad) + s;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + s + " ".repeat(pad - left);
  }
  return s + " ".repeat(pad);
}

function alignColumn(strings, align, minWidth = 0) {
  if (align === "decimal") {
    const parts = strings.map((s) => {
      const stripped = s.replace(/\s+$/, "");
      const m = stripped.match(/^(.*?)(\.\d+(?:[eE][+-]?\d+)?)$/);
      if (m) return [m[1], m[2]];
      const mInt = stripped.match(/^(.*\d)([^\d]*)$/);
      if (mInt) return [mInt[1], mInt[2]];
      return [stripped, ""];
    });
    const maxAfter = Math.max(0, ...parts.map((p) => p[1].length));
    const paddedRight = parts.map(([before, after]) => before + after + " ".repeat(maxAfter - after.length));
    const width = Math.max(minWidth, ...paddedRight.map((s) => s.length));
    return { cells: paddedRight.map((s) => " ".repeat(width - s.length) + s), width };
  }
  const width = Math.max(minWidth, ...strings.map((s) => s.length));
  return { cells: strings.map((s) => alignStr(s, width, align)), width };
}

// --- Line/Row builders ---
function makeLine(spec, widths, pad) {
  if (!spec) return null;
  if (!spec.hline && !spec.sep) return spec.begin + spec.end;
  const segs = widths.map((w) => spec.hline.repeat(w + 2 * pad));
  return spec.begin + segs.join(spec.sep) + spec.end;
}

function makeRow(spec, cells, pad) {
  const p = " ".repeat(pad);
  const padded = cells.map((c) => p + c + p);
  const line = spec.begin + padded.join(spec.sep) + spec.end;
  return spec.end === "" ? line.replace(/ +$/, "") : line;
}

function pipeLineWithColons(widths, aligns) {
  const segs = widths.map((w, i) => {
    const a = aligns[i];
    const total = w + 2;
    if (a === "right" || a === "decimal") return "-".repeat(Math.max(1, total - 1)) + ":";
    if (a === "center") return ":" + "-".repeat(Math.max(1, total - 2)) + ":";
    return ":" + "-".repeat(Math.max(1, total - 1));
  });
  return "|" + segs.join("|") + "|";
}

function gridLineWithColons(widths, aligns) {
  const segs = widths.map((w, i) => {
    const a = aligns[i];
    const total = w + 2;
    if (a === "right" || a === "decimal") return "=".repeat(Math.max(1, total - 1)) + ":";
    if (a === "center") return ":" + "=".repeat(Math.max(1, total - 2)) + ":";
    return "=".repeat(total);
  });
  return "+" + segs.join("+") + "+";
}

function boxFmt(la, lbh, lbr, lb, hr, dr, pad = 1, hide = []) {
  return { la, lbh, lbr, lb, hr, dr, pad, hide };
}
const L = (begin, hline, sep, end) => ({ begin, hline, sep, end });
const R = (begin, sep, end) => ({ begin, sep, end });

const FORMATS = {
  simple: boxFmt(L("", "-", "  ", ""), L("", "-", "  ", ""), null, L("", "-", "  ", ""), R("", "  ", ""), R("", "  ", ""), 0, ["lineabove", "linebelow"]),
  plain: boxFmt(null, null, null, null, R("", "  ", ""), R("", "  ", ""), 0),
  tsv: boxFmt(null, null, null, null, R("", "\t", ""), R("", "\t", ""), 0),
  rst: boxFmt(L("", "=", "  ", ""), L("", "=", "  ", ""), null, L("", "=", "  ", ""), R("", "  ", ""), R("", "  ", ""), 0),
  grid: boxFmt(L("+", "-", "+", "+"), L("+", "=", "+", "+"), L("+", "-", "+", "+"), L("+", "-", "+", "+"), R("|", "|", "|"), R("|", "|", "|"), 1),
  outline: boxFmt(L("+", "-", "+", "+"), L("+", "=", "+", "+"), null, L("+", "-", "+", "+"), R("|", "|", "|"), R("|", "|", "|"), 1),
  orgtbl: boxFmt(null, L("|", "-", "+", "|"), null, null, R("|", "|", "|"), R("|", "|", "|"), 1),
  psql: boxFmt(L("+", "-", "+", "+"), L("|", "-", "+", "|"), null, L("+", "-", "+", "+"), R("|", "|", "|"), R("|", "|", "|"), 1),
  presto: boxFmt(null, L("", "-", "+", ""), null, null, R("", "|", ""), R("", "|", ""), 1),
  pretty: boxFmt(L("+", "-", "+", "+"), L("+", "-", "+", "+"), null, L("+", "-", "+", "+"), R("|", "|", "|"), R("|", "|", "|"), 1),
  jira: boxFmt(null, null, null, null, R("||", "||", "||"), R("|", "|", "|"), 1),
  simple_grid: boxFmt(L("┌", "─", "┬", "┐"), L("├", "─", "┼", "┤"), L("├", "─", "┼", "┤"), L("└", "─", "┴", "┘"), R("│", "│", "│"), R("│", "│", "│"), 1),
  simple_outline: boxFmt(L("┌", "─", "┬", "┐"), L("├", "─", "┼", "┤"), null, L("└", "─", "┴", "┘"), R("│", "│", "│"), R("│", "│", "│"), 1),
  rounded_grid: boxFmt(L("╭", "─", "┬", "╮"), L("├", "─", "┼", "┤"), L("├", "─", "┼", "┤"), L("╰", "─", "┴", "╯"), R("│", "│", "│"), R("│", "│", "│"), 1),
  rounded_outline: boxFmt(L("╭", "─", "┬", "╮"), L("├", "─", "┼", "┤"), null, L("╰", "─", "┴", "╯"), R("│", "│", "│"), R("│", "│", "│"), 1),
  fancy_grid: boxFmt(L("╒", "═", "╤", "╕"), L("╞", "═", "╪", "╡"), L("├", "─", "┼", "┤"), L("╘", "═", "╧", "╛"), R("│", "│", "│"), R("│", "│", "│"), 1),
  fancy_outline: boxFmt(L("╒", "═", "╤", "╕"), L("╞", "═", "╪", "╡"), null, L("╘", "═", "╧", "╛"), R("│", "│", "│"), R("│", "│", "│"), 1),
  double_grid: boxFmt(L("╔", "═", "╦", "╗"), L("╠", "═", "╬", "╣"), L("╠", "═", "╬", "╣"), L("╚", "═", "╩", "╝"), R("║", "║", "║"), R("║", "║", "║"), 1),
  double_outline: boxFmt(L("╔", "═", "╦", "╗"), L("╠", "═", "╬", "╣"), null, L("╚", "═", "╩", "╝"), R("║", "║", "║"), R("║", "║", "║"), 1),
  heavy_grid: boxFmt(L("┏", "━", "┳", "┓"), L("┣", "━", "╋", "┫"), L("┣", "━", "╋", "┫"), L("┗", "━", "┻", "┛"), R("┃", "┃", "┃"), R("┃", "┃", "┃"), 1),
  heavy_outline: boxFmt(L("┏", "━", "┳", "┓"), L("┣", "━", "╋", "┫"), null, L("┗", "━", "┻", "┛"), R("┃", "┃", "┃"), R("┃", "┃", "┃"), 1),
  mixed_grid: boxFmt(L("┍", "━", "┯", "┑"), L("┝", "━", "┿", "┥"), L("├", "─", "┼", "┤"), L("┕", "━", "┷", "┙"), R("│", "│", "│"), R("│", "│", "│"), 1),
  mixed_outline: boxFmt(L("┍", "━", "┯", "┑"), L("┝", "━", "┿", "┥"), null, L("┕", "━", "┷", "┙"), R("│", "│", "│"), R("│", "│", "│"), 1)
};

function normalizeData(rawRows, headersOpt, isJsonl) {
  if (!rawRows || rawRows.length === 0) return { headers: [], rows: [] };

  if (isJsonl) {
    const keys = [];
    const seen = new Set();
    for (const obj of rawRows) {
      if (obj && typeof obj === "object") {
        for (const k of Object.keys(obj)) {
          if (!seen.has(k)) {
            seen.add(k);
            keys.push(k);
          }
        }
      }
    }
    let headerLabels = [];
    if (headersOpt && typeof headersOpt === "object" && !Array.isArray(headersOpt)) {
      headerLabels = keys.map((k) => (Object.prototype.hasOwnProperty.call(headersOpt, k) ? headersOpt[k] : k));
    } else if (headersOpt === "keys") {
      headerLabels = [...keys];
    }
    const rows = rawRows.map((obj) => keys.map((k) => (obj && Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null)));
    return { headers: headerLabels, rows };
  }

  let headers = [];
  let rows = rawRows.map((r) => [...r]);
  if (headersOpt === "firstrow") {
    if (rows.length > 0) {
      headers = rows.shift().map((c) => String(c ?? ""));
    }
  } else if (Array.isArray(headersOpt) && headersOpt.length > 0) {
    headers = headersOpt.map((c) => String(c ?? ""));
  }
  const numCols = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  if (headers.length > 0 && headers.length < numCols) {
    headers = [...Array(numCols - headers.length).fill(""), ...headers];
  }
  rows = rows.map((r) => (r.length < numCols ? [...r, ...Array(numCols - r.length).fill("")] : r));
  return { headers, rows };
}

function renderTabulate(rawRows, { headers: headersOpt, tablefmt, floatfmt, intfmt, colalign, isJsonl }) {
  const { headers, rows } = normalizeData(rawRows, headersOpt, isJsonl);
  const numCols = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  if (numCols === 0) return "";

  const isHtml = tablefmt === "html" || tablefmt === "unsafehtml";
  const isLatex = tablefmt.startsWith("latex");
  const isPretty = tablefmt === "pretty";
  const isPipe = tablefmt === "pipe" || tablefmt === "github";

  const colTypes = Array(numCols).fill("none");
  for (const row of rows) {
    for (let c = 0; c < numCols; c++) {
      colTypes[c] = mergeColType(colTypes[c], classifyCell(row[c]));
    }
  }

  const formattedCols = Array.from({ length: numCols }, (_, c) => {
    const t = colTypes[c];
    return rows.map((row) => {
      const v = row[c];
      if (v === null || v === undefined || v === "") return "";
      let s;
      if (t === "int") s = typeof v === "number" ? formatInt(v, intfmt) : String(v);
      else if (t === "float") s = formatFloat(v, floatfmt);
      else s = typeof v === "boolean" ? (v ? "True" : "False") : String(v);
      return s;
    });
  });

  const formattedHeaders = headers.map((h) => String(h));

  const aligns = Array.from({ length: numCols }, (_, c) => {
    if (colalign && colalign[c]) return colalign[c];
    if (isPretty) return "center";
    const t = colTypes[c];
    if (t === "int") return "right";
    if (t === "float") return "decimal";
    return "left";
  });

  const headerAligns = Array.from({ length: numCols }, (_, c) => {
    if (colalign && colalign[c]) return colalign[c];
    if (isPretty) return "left";
    const a = aligns[c];
    if (a === "decimal" || a === "right") return "right";
    return a;
  });

  const alignedCols = [];
  const alignedHeaders = [];
  const widths = [];
  const headerMinPad = isPretty ? 0 : 2;
  const minW = isPipe ? 1 : 0;

  for (let c = 0; c < numCols; c++) {
    const hLen = formattedHeaders.length > 0 ? formattedHeaders[c].length + headerMinPad : 0;
    const { cells, width } = alignColumn(formattedCols[c], aligns[c], Math.max(minW, hLen));
    alignedCols.push(cells);
    widths.push(width);
    if (formattedHeaders.length > 0) {
      alignedHeaders.push(alignStr(formattedHeaders[c], width, headerAligns[c]));
    }
  }

  const hasHeader = alignedHeaders.length > 0;

  if (isHtml) {
    const out = ["<table>"];
    const tagAttr = (a) => {
      const css = a === "right" || a === "decimal" ? "right" : a === "center" ? "center" : "left";
      return ` style="text-align: ${css};"`;
    };
    const esc = tablefmt === "html" ? escapeHtml : (s) => s;
    if (hasHeader) {
      out.push("<thead>");
      out.push("<tr>" + alignedHeaders.map((h, c) => `<th${tagAttr(headerAligns[c])}>${esc(h)}</th>`).join("") + "</tr>");
      out.push("</thead>");
    }
    out.push("<tbody>");
    for (let r = 0; r < rows.length; r++) {
      out.push("<tr>" + alignedCols.map((col, c) => `<td${tagAttr(aligns[c])}>${esc(col[r])}</td>`).join("") + "</tr>");
    }
    out.push("</tbody>");
    out.push("</table>");
    return out.join("\n");
  }

  if (isLatex) {
    const colSpec = aligns.map((a) => (a === "right" || a === "decimal" ? "r" : a === "center" ? "c" : "l")).join("");
    const envName = tablefmt === "latex_longtable" ? "longtable" : "tabular";
    const topRule = tablefmt === "latex_booktabs" ? "\\toprule" : "\\hline";
    const midRule = tablefmt === "latex_booktabs" ? "\\midrule" : tablefmt === "latex_longtable" ? "\\hline\n\\endhead" : "\\hline";
    const botRule = tablefmt === "latex_booktabs" ? "\\bottomrule" : "\\hline";
    const lines = [`\\begin{${envName}}{${colSpec}}`, topRule];
    const rowSpec = R("", "&", "\\\\");
    const escTex = tablefmt === "latex_raw" ? (s) => s : escapeLatex;
    if (hasHeader) {
      lines.push(makeRow(rowSpec, alignedHeaders.map(escTex), 1));
      lines.push(midRule);
    }
    for (let r = 0; r < rows.length; r++) {
      lines.push(makeRow(rowSpec, alignedCols.map((col) => escTex(col[r])), 1));
    }
    lines.push(botRule);
    lines.push(`\\end{${envName}}`);
    return lines.join("\n");
  }

  if (tablefmt === "tsv") {
    const lines = [];
    if (hasHeader) lines.push(alignedHeaders.join("\t"));
    for (let r = 0; r < rows.length; r++) lines.push(alignedCols.map((col) => col[r]).join("\t"));
    return lines.join("\n");
  }

  if (isPipe) {
    const rowSpec = R("|", "|", "|");
    const lines = [];
    if (!hasHeader) {
      lines.push(pipeLineWithColons(widths, aligns));
    } else {
      lines.push(makeRow(rowSpec, alignedHeaders, 1));
      lines.push(pipeLineWithColons(widths, aligns));
    }
    for (let r = 0; r < rows.length; r++) {
      lines.push(makeRow(rowSpec, alignedCols.map((col) => col[r]), 1));
    }
    return lines.join("\n");
  }

  if (tablefmt === "colon_grid") {
    const rowSpec = R("|", "|", "|");
    const hline = makeLine(L("+", "-", "+", "+"), widths, 1);
    const lines = [hline];
    if (hasHeader) {
      lines.push(makeRow(rowSpec, alignedHeaders, 1));
      lines.push(gridLineWithColons(widths, aligns));
    }
    for (let r = 0; r < rows.length; r++) {
      if (r > 0) lines.push(hline);
      lines.push(makeRow(rowSpec, alignedCols.map((col) => col[r]), 1));
    }
    lines.push(hline);
    return lines.join("\n");
  }

  const fmt = FORMATS[tablefmt] ?? FORMATS.simple;
  const hide = new Set(hasHeader ? fmt.hide : []);
  const lines = [];
  if (fmt.la && !hide.has("lineabove")) lines.push(makeLine(fmt.la, widths, fmt.pad));
  if (hasHeader) {
    lines.push(makeRow(fmt.hr, alignedHeaders, fmt.pad));
    if (fmt.lbh && !hide.has("linebelowheader")) lines.push(makeLine(fmt.lbh, widths, fmt.pad));
  }
  for (let r = 0; r < rows.length; r++) {
    if (r > 0 && fmt.lbr) lines.push(makeLine(fmt.lbr, widths, fmt.pad));
    lines.push(makeRow(fmt.dr, alignedCols.map((col) => col[r]), fmt.pad));
  }
  if (fmt.lb && !hide.has("linebelow")) lines.push(makeLine(fmt.lb, widths, fmt.pad));
  return lines.join("\n");
}

function main() {
  let parsed;
  try {
    parsed = parseGetopt(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.stdout.write(`${USAGE}\n`);
    process.exit(2);
  }

  let headers = [];
  let floatfmt = "g";
  let intfmt = "";
  let colalign = null;
  let tablefmt = "simple";
  let fileformat = "rsv";
  let sep = "\\s+";
  let outfile = "-";
  const specialHeaders = new Set(["firstrow", "keys"]);

  for (const [opt, value] of parsed.opts) {
    if (opt === "-1" || opt === "--header") {
      headers = "firstrow";
    }
    if (opt === "-H" || opt === "--headers") {
      headers = value;
    } else if (opt === "-o" || opt === "--output") {
      outfile = value;
    } else if (opt === "-F" || opt === "--float") {
      floatfmt = value;
    } else if (opt === "-I" || opt === "--int") {
      intfmt = value;
    } else if (opt === "--colalign") {
      colalign = value.trim().split(/\s+/).filter(Boolean);
    } else if (opt === "-r" || opt === "--read") {
      fileformat = value.toLowerCase();
    } else if (opt === "-f" || opt === "--format") {
      if (!SUPPORTED_FORMATS.has(value)) {
        process.stderr.write(`${value} is not a supported output format\n`);
        process.stdout.write(`${USAGE}\n`);
        process.exit(3);
      }
      tablefmt = value;
    } else if (opt === "-s" || opt === "--sep") {
      sep = value;
    } else if (opt === "-h" || opt === "--help") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
  }

  let reader;
  const isJsonl = fileformat === "jsonl";
  if (fileformat === "rsv") {
    reader = (text) => readRsv(text, sep);
    if (typeof headers === "string" && !specialHeaders.has(headers)) {
      headers = headers.split(",");
    }
  } else if (fileformat === "csv") {
    reader = readCsv;
    if (typeof headers === "string" && !specialHeaders.has(headers)) {
      headers = headers.split(",");
    }
  } else if (fileformat === "jsonl") {
    reader = readJsonl;
    if (!headers || (Array.isArray(headers) && headers.length === 0)) {
      headers = "keys";
    }
    if (typeof headers === "string" && !specialHeaders.has(headers)) {
      try {
        const mapped = {};
        for (const hh of headers.split(",")) {
          const idx = hh.indexOf(":");
          if (idx < 0) throw new Error("missing colon");
          mapped[hh.slice(0, idx)] = hh.slice(idx + 1);
        }
        headers = mapped;
      } catch {
        process.stderr.write(`cannot parse headers parameter: ${headers}\n`);
        headers = [];
      }
    }
  } else {
    process.stdout.write(`${fileformat} is not a supported file format\n`);
    process.exit(3);
  }

  const files = parsed.args.length === 0 ? ["-"] : parsed.args;
  const chunks = [];
  for (const f of files) {
    let text;
    if (f === "-") {
      text = fs.readFileSync(0, "utf8");
    } else {
      if (!fs.existsSync(f)) {
        // Upstream astanin/python-tabulate (tabulate/cli.py:207) does not catch open(f),
        // so Python writes an uncaught traceback header before FileNotFoundError.
        // See demos/telemetry-cli.md P0-2 (src/ingestors/cli.ts:303).
        process.stderr.write(
          `Traceback (most recent call last):\n  File "tabulate/cli.py", line 207, in _open_and_pprint_file\nFileNotFoundError: [Errno 2] No such file or directory: '${f}'\n`
        );
        process.exit(1);
      }
      text = fs.readFileSync(f, "utf8");
    }
    const rows = reader(text);
    chunks.push(renderTabulate(rows, { headers, tablefmt, floatfmt, intfmt, colalign, isJsonl }));
  }

  const output = chunks.join("\n") + "\n";
  if (outfile === "-") {
    process.stdout.write(output);
  } else {
    fs.writeFileSync(outfile, output.replace(/\n/g, os.EOL), "utf8");
  }
}

main();
