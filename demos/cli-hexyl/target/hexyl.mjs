#!/usr/bin/env node
// Clean zero-dependency Node.js rewrite of sharkdp/hexyl CLI (0.17.0).
import fs from "node:fs";

const VERSION = "0.17.0";
const PROG = process.platform === "win32" ? "hexyl.exe" : "hexyl";

const HELP_LONG = `A command-line hex viewer

Usage: ${PROG} [OPTIONS] [FILE]

Arguments:
  [FILE]
          The file to display. If no FILE argument is given, read from STDIN

Options:
  -n, --length <N>             Only read N bytes from the input [aliases: bytes] [short aliases: c, l]
  -s, --skip <N>               Skip the first N bytes of the input
      --block-size <SIZE>      Sets the size of the block unit to SIZE [default: 512]
  -v, --no-squeezing           Displays all input data without squeezing repeated lines
      --color <WHEN>           When to use colors [default: always] [possible values: always, auto, never, force]
      --border <STYLE>         Whether to draw a border [default: unicode] [possible values: unicode, ascii, none]
  -p, --plain                  Display with --no-characters --no-position --border=none --color=never
      --no-characters          Do not show the character panel on the right
  -C, --characters             Show the character panel on the right
      --character-table <FMT>  Defines how bytes are mapped to characters [default: default]
      --color-scheme <FMT>     Defines the color scheme [default: default]
  -P, --no-position            Do not display the position panel on the left
  -o, --display-offset <N>     Add N bytes to the displayed file position [default: 0]
      --panels <N>             Sets the number of hex data panels to be displayed
  -g, --group-size <N>         Number of bytes grouped together [default: 1] [possible values: 1, 2, 4, 8]
      --endianness <FORMAT>    big or little [default: big]
  -e                           Alias for --endianness=little
  -b, --base <B>               binary, octal, decimal, hexadecimal [default: hexadecimal]
      --terminal-width <N>     Sets the number of terminal columns
  -i, --include                Output in C include file style
  -h, --help                   Print help (see a summary with '-h')
  -V, --version                Print version
`;

const HELP_SHORT = HELP_LONG
  .replace("  [FILE]\n          The file to display.", "  [FILE]  The file to display.")
  .replace("Print help (see a summary with '-h')", "Print help (see more with '--help')");

const BORDERS = {
  unicode: {
    tl: "┌", tm: "┬", tr: "┐", h: "─",
    vl: "│", vm: "┊", vr: "│", vSep: "│",
    bl: "└", bm: "┴", br: "┘",
    hasTopBottom: true,
    emptyDiv: "│"
  },
  ascii: {
    tl: "+", tm: "+", tr: "+", h: "-",
    vl: "|", vm: "|", vr: "|", vSep: "|",
    bl: "+", bm: "+", br: "+",
    hasTopBottom: true,
    emptyDiv: "|"
  },
  none: {
    tl: "", tm: "", tr: "", h: "",
    vl: " ", vm: " ", vr: " ", vSep: " ",
    bl: "", bm: "", br: "",
    hasTopBottom: false,
    emptyDiv: " "
  }
};

const BASE_INFO = {
  hexadecimal: { radix: 16, width: 2, defaultPanels: 2 },
  octal: { radix: 8, width: 3, defaultPanels: 1 },
  decimal: { radix: 10, width: 3, defaultPanels: 1 },
  binary: { radix: 2, width: 8, defaultPanels: 1 }
};

const VALID_COLORS = new Set(["always", "auto", "never", "force"]);
const VALID_BORDERS = new Set(["unicode", "ascii", "none"]);
const VALID_CHAR_TABLES = new Set(["default", "ascii", "codepage-1047", "codepage-437", "braille"]);
const VALID_COLOR_SCHEMES = new Set(["default", "gradient"]);
const VALID_GROUP_SIZES = new Set([1, 2, 4, 8]);
const VALID_ENDIAN = new Set(["big", "little"]);

const UNITS = [
  ["kib", 1024],
  ["mib", 1024 ** 2],
  ["gib", 1024 ** 3],
  ["tib", 1024 ** 4],
  ["kb", 1000],
  ["mb", 1000 ** 2],
  ["gb", 1000 ** 3],
  ["tb", 1000 ** 4],
  ["blocks", "block"],
  ["block", "block"]
];

function parseByteCount(raw, blockSize, allowNegative = false) {
  const s = String(raw).trim();
  if (!s) throw new Error(`invalid byte count '${raw}'`);
  let sign = 1;
  let rest = s;
  if (rest.startsWith("-")) {
    if (!allowNegative) throw new Error(`negative count not allowed: '${raw}'`);
    sign = -1;
    rest = rest.slice(1);
  } else if (rest.startsWith("+")) {
    rest = rest.slice(1);
  }
  if (/^0x[0-9a-fA-F]+$/.test(rest)) return sign * parseInt(rest.slice(2), 16);
  if (/^0o[0-7]+$/.test(rest)) return sign * parseInt(rest.slice(2), 8);
  if (/^0b[01]+$/.test(rest)) return sign * parseInt(rest.slice(2), 2);
  const m = rest.match(/^(\d+)\s*([a-zA-Z]*)$/);
  if (!m) throw new Error(`failed to parse '${raw}'`);
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!unit) return sign * n;
  for (const [suffix, mult] of UNITS) {
    if (unit === suffix) {
      return sign * n * (mult === "block" ? blockSize : mult);
    }
  }
  throw new Error(`unknown unit '${m[2]}'`);
}

function clapErr(msg) {
  process.stderr.write(`error: ${msg}\n\nUsage: ${PROG} [OPTIONS] [FILE]\n\nFor more information, try '--help'.\n`);
  process.exit(2);
}

const LONG_VALUE_META = {
  length: "<N>",
  bytes: "<N>",
  skip: "<N>",
  "block-size": "<SIZE>",
  color: "<WHEN>",
  border: "<STYLE>",
  "character-table": "<FORMAT>",
  "color-scheme": "<FORMAT>",
  "display-offset": "<N>",
  panels: "<N>",
  "group-size": "<N>",
  groupsize: "<N>",
  endianness: "<FORMAT>",
  base: "<B>",
  "terminal-width": "<N>",
  completion: "<SHELL>"
};

const SHORT_VALUE_CANON = {
  n: "length",
  l: "length",
  c: "length",
  s: "skip",
  o: "display-offset",
  g: "group-size",
  b: "base"
};

function parseArgs(argv) {
  const opts = {
    length: null,
    skip: null,
    blockSize: 512,
    noSqueezing: false,
    color: "always",
    border: "unicode",
    showCharacters: true,
    showPosition: true,
    characterTable: "default",
    colorScheme: "default",
    displayOffset: 0,
    panels: null,
    groupSize: 1,
    endianness: "big",
    base: "hexadecimal",
    terminalWidth: null,
    include: false,
    file: null
  };

  const pendingBytes = [];
  let i = 0;
  let afterDoubleDash = false;

  const setOpt = (name, val) => {
    switch (name) {
      case "length":
      case "bytes":
        pendingBytes.push(["length", val]);
        break;
      case "skip":
        pendingBytes.push(["skip", val]);
        break;
      case "block-size":
        opts.blockSize = parseByteCount(val, 512, false);
        break;
      case "color":
        if (!VALID_COLORS.has(val)) clapErr(`invalid value '${val}' for '--color <WHEN>'`);
        opts.color = val;
        break;
      case "border":
        if (!VALID_BORDERS.has(val)) clapErr(`invalid value '${val}' for '--border <STYLE>'`);
        opts.border = val;
        break;
      case "character-table":
        if (!VALID_CHAR_TABLES.has(val)) clapErr(`invalid value '${val}' for '--character-table <FORMAT>'`);
        opts.characterTable = val;
        break;
      case "color-scheme":
        if (!VALID_COLOR_SCHEMES.has(val)) clapErr(`invalid value '${val}' for '--color-scheme <FORMAT>'`);
        opts.colorScheme = val;
        break;
      case "display-offset":
        pendingBytes.push(["displayOffset", val]);
        break;
      case "panels":
        if (val === "auto") {
          opts.panels = "auto";
        } else if (/^\d+$/.test(val) && Number(val) >= 1) {
          opts.panels = Number(val);
        } else {
          clapErr(`invalid value '${val}' for '--panels <N>'`);
        }
        break;
      case "group-size":
      case "groupsize": {
        const n = /^\d+$/.test(val) ? Number(val) : NaN;
        if (!VALID_GROUP_SIZES.has(n)) clapErr(`invalid value '${val}' for '--group-size <N>'`);
        opts.groupSize = n;
        break;
      }
      case "endianness":
        if (!VALID_ENDIAN.has(val)) clapErr(`invalid value '${val}' for '--endianness <FORMAT>'`);
        opts.endianness = val;
        break;
      case "base": {
        const baseAliases = { b: "binary", o: "octal", d: "decimal", x: "hexadecimal" };
        const resolved = baseAliases[val] ?? val;
        if (!Object.prototype.hasOwnProperty.call(BASE_INFO, resolved)) {
          process.stderr.write('Error: The base provided is not valid. Valid bases are "b", "o", "d", and "x".\n');
          process.exit(1);
        }
        opts.base = resolved;
        break;
      }
      case "terminal-width":
        if (!/^\d+$/.test(val) || Number(val) < 1) {
          clapErr(`invalid value '${val}' for '--terminal-width <N>'`);
        }
        opts.terminalWidth = Number(val);
        break;
      default:
        clapErr(`unexpected argument '--${name}' found`);
    }
  };

  while (i < argv.length) {
    const tok = argv[i];
    if (afterDoubleDash) {
      if (opts.file !== null) clapErr(`unexpected argument '${tok}' found`);
      opts.file = tok;
      i++;
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      i++;
      continue;
    }
    if (tok === "--help") {
      process.stdout.write(HELP_LONG);
      process.exit(0);
    }
    if (tok === "--version") {
      process.stdout.write(`hexyl ${VERSION}\n`);
      process.exit(0);
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : null;
      if (name === "no-squeezing") { opts.noSqueezing = true; i++; continue; }
      if (name === "plain") {
        opts.showCharacters = false;
        opts.showPosition = false;
        opts.border = "none";
        opts.color = "never";
        i++;
        continue;
      }
      if (name === "no-characters") { opts.showCharacters = false; i++; continue; }
      if (name === "characters") { opts.showCharacters = true; i++; continue; }
      if (name === "no-position") { opts.showPosition = false; i++; continue; }
      if (name === "include") { opts.include = true; i++; continue; }
      if (Object.prototype.hasOwnProperty.call(LONG_VALUE_META, name)) {
        let val = inlineVal;
        if (val === null) {
          if (i + 1 >= argv.length) {
            clapErr(`a value is required for '--${name} ${LONG_VALUE_META[name]}' but none was supplied`);
          }
          val = argv[++i];
        }
        try {
          setOpt(name, val);
        } catch (err) {
          clapErr(err.message);
        }
        i++;
        continue;
      }
      clapErr(`unexpected argument '${tok}' found`);
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j++) {
        const ch = tok[j];
        if (ch === "h") { process.stdout.write(HELP_SHORT); process.exit(0); }
        if (ch === "V") { process.stdout.write(`hexyl ${VERSION}\n`); process.exit(0); }
        if (ch === "v") { opts.noSqueezing = true; continue; }
        if (ch === "p") {
          opts.showCharacters = false;
          opts.showPosition = false;
          opts.border = "none";
          opts.color = "never";
          continue;
        }
        if (ch === "C") { opts.showCharacters = true; continue; }
        if (ch === "P") { opts.showPosition = false; continue; }
        if (ch === "e") { opts.endianness = "little"; continue; }
        if (ch === "i") { opts.include = true; continue; }
        if (Object.prototype.hasOwnProperty.call(SHORT_VALUE_CANON, ch)) {
          const canon = SHORT_VALUE_CANON[ch];
          let val;
          if (j + 1 < tok.length) {
            val = tok.slice(j + 1);
          } else if (i + 1 < argv.length) {
            val = argv[++i];
          } else {
            clapErr(`a value is required for '--${canon} ${LONG_VALUE_META[canon]}' but none was supplied`);
          }
          try {
            setOpt(canon, val);
          } catch (err) {
            clapErr(err.message);
          }
          break;
        }
        clapErr(`unexpected argument '-${ch}' found`);
      }
      i++;
      continue;
    }
    if (opts.file !== null) clapErr(`unexpected argument '${tok}' found`);
    opts.file = tok;
    i++;
  }

  for (const [field, raw] of pendingBytes) {
    try {
      opts[field] = parseByteCount(raw, opts.blockSize, field !== "length");
    } catch {
      const flagName = field === "displayOffset" ? "--display-offset" : `--${field}`;
      process.stderr.write(`Error: failed to parse \`${flagName}\` arg "${raw}" as byte count\n`);
      process.exit(1);
    }
  }
  return opts;
}

function mapChar(byte, table) {
  if (table === "ascii") {
    return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
  }
  if (table === "braille") {
    if (byte === 0x20) return " ";
    if (byte >= 0x21 && byte <= 0x7e) return String.fromCharCode(byte);
    return String.fromCodePoint(0x2800 + byte);
  }
  // default table
  if (byte === 0x00) return "⋄";
  if (byte === 0x20) return " ";
  if (byte === 0x09 || byte === 0x0a || byte === 0x0b || byte === 0x0c || byte === 0x0d) return "_";
  if (byte >= 0x21 && byte <= 0x7e) return String.fromCharCode(byte);
  if (byte < 0x80) return "•";
  return "×";
}

function panelByteWidth(groupSize, digitWidth) {
  const bytesPerPanel = 8;
  const groupsPerPanel = bytesPerPanel / groupSize;
  return 1 + groupsPerPanel * (groupSize * digitWidth + 1);
}

function formatByte(b, radix, width) {
  return b.toString(radix).padStart(width, "0");
}

function formatPanelHex(slice, panelIdx, groupSize, endianness, radix, digitWidth) {
  const start = panelIdx * 8;
  const groupsPerPanel = 8 / groupSize;
  let out = " ";
  for (let g = 0; g < groupsPerPanel; g++) {
    const gStart = start + g * groupSize;
    const indices = [];
    for (let k = 0; k < groupSize; k++) indices.push(gStart + k);
    if (endianness === "little") indices.reverse();
    for (const idx of indices) {
      if (idx < slice.length) {
        out += formatByte(slice[idx], radix, digitWidth);
      } else {
        out += " ".repeat(digitWidth);
      }
    }
    out += " ";
  }
  return out;
}

function formatPanelChars(slice, panelIdx, charTable) {
  const start = panelIdx * 8;
  let out = "";
  for (let k = 0; k < 8; k++) {
    const idx = start + k;
    out += idx < slice.length ? mapChar(slice[idx], charTable) : " ";
  }
  return out;
}

function renderInclude(buf) {
  if (buf.length === 0) return "";
  const lines = [];
  for (let i = 0; i < buf.length; i += 12) {
    const chunk = [];
    for (let j = i; j < Math.min(i + 12, buf.length); j++) {
      chunk.push("0x" + buf[j].toString(16).padStart(2, "0"));
    }
    const suffix = i + 12 < buf.length ? "," : "";
    lines.push("  " + chunk.join(", ") + suffix);
  }
  return lines.join("\n") + "\n";
}

function renderHex(buf, startOffset, opts) {
  const base = BASE_INFO[opts.base];
  const border = BORDERS[opts.border];
  const pWidth = panelByteWidth(opts.groupSize, base.width);
  const panels = opts.panels === null || opts.panels === "auto" ? base.defaultPanels : opts.panels;
  const rowBytes = panels * 8;

  const topLine = () => {
    const segs = [];
    if (opts.showPosition) segs.push(border.h.repeat(8));
    for (let p = 0; p < panels; p++) segs.push(border.h.repeat(pWidth));
    if (opts.showCharacters) {
      for (let p = 0; p < panels; p++) segs.push(border.h.repeat(8));
    }
    return border.tl + segs.join(border.tm) + border.tr;
  };

  const botLine = () => {
    const segs = [];
    if (opts.showPosition) segs.push(border.h.repeat(8));
    for (let p = 0; p < panels; p++) segs.push(border.h.repeat(pWidth));
    if (opts.showCharacters) {
      for (let p = 0; p < panels; p++) segs.push(border.h.repeat(8));
    }
    return border.bl + segs.join(border.bm) + border.br;
  };

  const lines = [];
  if (border.hasTopBottom) lines.push(topLine());

  if (buf.length === 0) {
    // sharkdp/hexyl 0.17.0 always draws Unicode vertical bars on the "No content" row regardless of --border.
    const label = " No content".padEnd(pWidth, " ");
    let line = "│";
    if (opts.showPosition) line += "        │";
    for (let p = 0; p < panels; p++) {
      if (p > 0) line += "│";
      line += p === 0 ? label : " ".repeat(pWidth);
    }
    if (opts.showCharacters) {
      line += "│";
      for (let p = 0; p < panels; p++) {
        if (p > 0) line += "│";
        line += "        ";
      }
    }
    line += "│";
    lines.push(line);
    if (border.hasTopBottom) lines.push(botLine());
    return lines.join("\n") + "\n";
  }

  let prevRow = null;
  let squeezing = false;

  for (let off = 0; off < buf.length; off += rowBytes) {
    const slice = buf.subarray(off, Math.min(off + rowBytes, buf.length));
    const isSame =
      !opts.noSqueezing &&
      prevRow !== null &&
      slice.length === prevRow.length &&
      slice.equals(prevRow);

    if (isSame) {
      if (!squeezing) {
        squeezing = true;
        let star = border.vl;
        if (opts.showPosition) star += "*       " + border.vSep;
        for (let p = 0; p < panels; p++) {
          if (p > 0) star += border.vm;
          star += " ".repeat(pWidth);
        }
        if (opts.showCharacters) {
          star += border.vSep;
          for (let p = 0; p < panels; p++) {
            if (p > 0) star += border.vm;
            star += "        ";
          }
        }
        star += border.vr;
        lines.push(star);
      }
      continue;
    }

    squeezing = false;
    prevRow = slice;

    let row = border.vl;
    if (opts.showPosition) {
      const posHex = ((startOffset + off) >>> 0).toString(16).padStart(8, "0");
      row += posHex + border.vSep;
    }
    for (let p = 0; p < panels; p++) {
      if (p > 0) row += border.vm;
      row += formatPanelHex(slice, p, opts.groupSize, opts.endianness, base.radix, base.width);
    }
    if (opts.showCharacters) {
      row += border.vSep;
      for (let p = 0; p < panels; p++) {
        if (p > 0) row += border.vm;
        row += formatPanelChars(slice, p, opts.characterTable);
      }
    }
    row += border.vr;
    lines.push(row);
  }

  if (squeezing) {
    let endRow = border.vl;
    if (opts.showPosition) {
      endRow += ((startOffset + buf.length) >>> 0).toString(16).padStart(8, "0") + border.vSep;
    }
    for (let p = 0; p < panels; p++) {
      if (p > 0) endRow += border.vm;
      endRow += " ".repeat(pWidth);
    }
    if (opts.showCharacters) {
      endRow += border.vSep;
      for (let p = 0; p < panels; p++) {
        if (p > 0) endRow += border.vm;
        endRow += "        ";
      }
    }
    endRow += border.vr;
    lines.push(endRow);
  }

  if (border.hasTopBottom) lines.push(botLine());
  return lines.join("\n") + "\n";
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rawBuf;
  if (opts.file !== null && opts.file !== "-") {
    try {
      rawBuf = fs.readFileSync(opts.file);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const msg =
          process.platform === "win32"
            ? "The system cannot find the file specified. (os error 2)"
            : "No such file or directory (os error 2)";
        process.stderr.write(`Error: ${msg}\n`);
      } else {
        process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      }
      process.exit(1);
    }
  } else {
    rawBuf = fs.readFileSync(0);
  }

  let skip = opts.skip ?? 0;
  if (skip < 0) {
    skip = Math.max(0, rawBuf.length + skip);
  }
  const sliced = skip > 0 ? rawBuf.subarray(Math.min(skip, rawBuf.length)) : rawBuf;
  const limited = opts.length !== null ? sliced.subarray(0, Math.min(opts.length, sliced.length)) : sliced;

  let displayBase = opts.displayOffset;
  if (displayBase < 0) {
    displayBase = Math.max(0, rawBuf.length + displayBase);
  }
  const startOffset = displayBase + skip;

  if (opts.include) {
    process.stdout.write(renderInclude(limited));
  } else {
    process.stdout.write(renderHex(limited, startOffset, opts));
  }
}

main();
