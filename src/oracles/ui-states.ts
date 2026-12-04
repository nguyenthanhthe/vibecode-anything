import { loadPlaywright, launchBrowser } from "../core/adapters.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { asciiLower, isForbiddenObjectKey, redactSensitiveText } from "../core/security.js";
import type { Invariant, OracleContext, OracleInvariantOutcome, PlaywrightLike, PlaywrightPageLike, VerifyDeps } from "../core/types.js";
import { filterRuntimeHeaders, mergeHeaders } from "../ingestors/trace.js";
import { gotoWithSpaFallback, openBrowserPage, stripTags } from "../ingestors/web.js";

const PLAYWRIGHT_INSTALL_HINT = "npm install -D playwright && npx playwright install chromium";
const MAX_HTML_BYTES = 512 * 1024;
const MAX_CHECKS = 100;
const MAX_TAB_STEPS = 50;
const MAX_STATIC_ELEMENTS = 4000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SELECTOR_CHARS = 2048;
// Total matchSimple() evaluations allowed per static evaluation; exceeding it fails closed instead of hanging.
const MAX_SELECTOR_WORK = 2_000_000;
const MAX_TEXT_NEEDLES = 32;
const MAX_ID_CHARS = 200;
const CLOSE_TIMEOUT_MS = 5_000;
const REDACTED_STORAGE_VALUE = "[REDACTED_STORAGE_VALUE]";
const VOID_TAGS: ReadonlySet<string> = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const VALID_CHECK_KINDS: ReadonlySet<UiStateCheckKind> = new Set(["hover", "focus", "keyboard_tab", "disabled", "empty_state", "error_state", "storage"]);
const SENSITIVE_STORAGE_KEY_RE = /token|auth|secret|session|password|passwd|cookie|jwt|key|credential|bearer|private/i;
const SIMPLE_ATTR_RE = /^\[\s*([A-Za-z0-9:_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*\]/;

export type UiStateCheckKind = "hover" | "focus" | "keyboard_tab" | "disabled" | "empty_state" | "error_state" | "storage";
export interface UiStateTrigger { action: "click" | "fill" | "press"; selector: string; value?: string; key?: string; }
export interface UiStateCheck {
  id?: string; kind: UiStateCheckKind; selector?: string; count?: number; expectedFocusOrder?: string[];
  expectVisible?: string; expectClass?: string; expectAttr?: Record<string, string>;
  expectFocused?: boolean; expectVisibleFocusRing?: boolean; expectDisabled?: boolean;
  expectTextContains?: string | string[]; trigger?: UiStateTrigger; expectRoleAlert?: boolean; expectAriaInvalid?: string;
  area?: "localStorage" | "sessionStorage"; key?: string; expectExists?: boolean; expectEquals?: string; expectContains?: string; expectAbsent?: boolean;
}
export interface UiStateCheckOutcome { id: string; kind: UiStateCheckKind; status: "pass" | "fail" | "skipped"; failures: string[]; reason?: string; }
export interface StaticUiStatesResult { outcomes: UiStateCheckOutcome[]; passed: number; failed: number; skipped: number; }

type UiStatesPage = Omit<PlaywrightPageLike, "fill" | "click" | "press" | "evaluate"> & {
  hover?(selector: string, options?: { timeout?: number }): Promise<void>;
  focus?(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, options?: { timeout?: number }): Promise<void>;
  keyboard?: { press(key: string): Promise<void> };
  evaluate<R, Arg = undefined>(pageFunction: (arg: Arg) => R, arg?: Arg): Promise<R>;
};
interface StaticElement { index: number; tag: string; attrs: Map<string, string>; classes: Set<string>; parent: StaticElement | null; textStart: number; textEnd: number; }
interface ParsedSimpleSelector { tag?: string; id?: string; classes: string[]; attrs: Array<{ name: string; value?: string }>; }
interface SelectorBudget { left: number; exhausted: boolean; cache: Map<string, StaticElement[]>; }
interface DomCheckSnapshot {
  found: boolean; classes: ReadonlySet<string>; getAttr: (k: string) => string | null;
  disabled: boolean; isFocused: boolean; hasFocusRing: boolean; visOk: boolean;
  hasRoleAlert: boolean; invFound: boolean; invTrue: boolean; text: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const isValidCheck = (v: unknown): v is UiStateCheck => isObject(v) && typeof v.kind === "string" && VALID_CHECK_KINDS.has(v.kind as UiStateCheckKind);
const requiresPlaywright = (c: UiStateCheck): boolean => c.kind === "hover" || c.kind === "focus" || c.kind === "storage" || (c.kind === "error_state" && isObject(c.trigger));
/** String() that never throws (null-prototype objects, hostile toString/Proxy traps). */
const safeString = (v: unknown): string => {
  try { return String(v); } catch {
    try { return Object.prototype.toString.call(v); } catch { return "[unprintable]"; }
  }
};
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}...` : s);
/** Check ids flow into failures, diff keys and metrics: redact BEFORE clipping so a secret is never half-cut past the redactor. */
const checkIdOf = (raw: unknown, idx: number): string => {
  const id = (isObject(raw) && typeof raw.id === "string" && raw.id.trim()) ||
    `${isObject(raw) && typeof raw.kind === "string" && raw.kind.trim() ? raw.kind.trim() : "check"}-${idx + 1}`;
  return clip(redactSensitiveText(id), MAX_ID_CHARS).trim() || `check-${idx + 1}`;
};
const unsupportedKindMessage = (raw: unknown): string =>
  redactSensitiveText(`unsupported UI state check kind: ${clip(isObject(raw) ? safeString(raw.kind) : safeString(raw), 120)}`);
const normalizeNeedles = (raw: unknown, failures: string[]): string[] => {
  const all = typeof raw === "string" ? (raw ? [raw] : []) : Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
  if (all.length > MAX_TEXT_NEEDLES) failures.push(`expectTextContains has ${all.length} entries; maximum is ${MAX_TEXT_NEEDLES}`);
  return all.slice(0, MAX_TEXT_NEEDLES);
};
/** expectedFocusOrder bounded to MAX_TAB_STEPS (entries past it can never be reached) with non-strings stringified safely. */
const focusOrderOf = (check: UiStateCheck, failures: string[]): string[] => {
  const raw: unknown[] = Array.isArray(check.expectedFocusOrder) ? check.expectedFocusOrder : [];
  if (raw.length > MAX_TAB_STEPS) failures.push(`expectedFocusOrder has ${raw.length} entries; maximum is ${MAX_TAB_STEPS}`);
  return raw.slice(0, MAX_TAB_STEPS).map((s) => (typeof s === "string" ? s : safeString(s)));
};
/** Await a teardown step without letting it throw or hang forever (crashed browsers can leave close() pending). */
async function settleQuietly(step: () => unknown): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(step),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); timer.unref?.(); })
    ]);
  } catch { /* ignore teardown errors */ } finally { clearTimeout(timer); }
}
const buildUrl = (base: string, routePath: string): string =>
  /^https?:\/\//i.test(routePath) ? routePath : new URL(routePath, /^https?:\/\//i.test(base) ? base : `http://${base}`).toString();

async function getPlaywright(deps: VerifyDeps, cwd?: string): Promise<PlaywrightLike | null> {
  const explicit = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  if (explicit === null) return null;
  const candidate = explicit !== undefined ? explicit : await loadPlaywright(cwd ? { ...deps, cwd } : deps);
  if (!candidate || typeof candidate !== "object") return null;
  const mod = candidate as Partial<PlaywrightLike> & { default?: Partial<PlaywrightLike> };
  if (mod.chromium && typeof mod.chromium.launch === "function") return mod as PlaywrightLike;
  if (mod.default?.chromium && typeof mod.default.chromium.launch === "function") return mod.default as PlaywrightLike;
  return null;
}

function safeStorageVal(key: string, rawIn: unknown, forMessage: boolean): string | null {
  if (rawIn === null || rawIn === undefined) return forMessage ? "<absent>" : null;
  const raw = typeof rawIn === "string" ? rawIn : safeString(rawIn);
  if (SENSITIVE_STORAGE_KEY_RE.test(key) || redactSensitiveText(raw) !== raw) return REDACTED_STORAGE_VALUE;
  const limit = forMessage ? 80 : 120;
  const clipped = raw.length > limit ? `${raw.slice(0, limit)}...` : raw;
  return forMessage ? JSON.stringify(clipped) : clipped;
}

function parseStaticHtml(html: string): { elements: StaticElement[]; fullText: string; bodyEl: StaticElement | null } {
  let src = typeof html === "string" ? (html.length > MAX_HTML_BYTES ? html.slice(0, MAX_HTML_BYTES) : html) : "";
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const lower = asciiLower(src), elements: StaticElement[] = [], stack: StaticElement[] = [], plainParts: string[] = [];
  let plainLen = 0, bodyEl: StaticElement | null = null;
  // Open-tag counts make unmatched closers O(1); phantom counts track tags opened past MAX_STATIC_ELEMENTS so their
  // closers do not prematurely close real ancestors (10k nested <div> stays correct). The open stack is bounded by
  // MAX_STATIC_ELEMENTS and needs no depth cap now that selector matching is a non-recursive DP.
  const openCount = new Map<string, number>(), phantom = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string, d: number): void => { const v = (m.get(k) ?? 0) + d; if (v > 0) m.set(k, v); else m.delete(k); };
  const pushText = (seg: string): void => {
    if (!seg) return;
    const dec = stripTags(seg.includes("<") ? seg.replaceAll("<", "&lt;") : seg).replaceAll("&quot;", '"').replaceAll("&#39;", "'");
    if (!dec) return;
    if (plainLen > 0) { plainParts.push(" "); plainLen += 1; }
    plainParts.push(dec); plainLen += dec.length;
  };
  for (let i = 0; i < src.length; ) {
    const lt = src.indexOf("<", i);
    if (lt === -1) { pushText(src.slice(i)); break; }
    if (lt > i) pushText(src.slice(i, lt));
    // Search from lt + 2 so the spec's abrupt empty comments `<!-->` and `<!--->` close immediately.
    if (src.startsWith("<!--", lt)) { const end = src.indexOf("-->", lt + 2); if (end === -1) break; i = end + 3; continue; }
    const ch1 = lower[lt + 1] ?? "";
    if (ch1 === "!" || ch1 === "?") { const gt = src.indexOf(">", lt + 2); if (gt === -1) break; i = gt + 1; continue; }
    if (ch1 === "/") {
      let end = lt + 2;
      while (end < src.length && /[a-z0-9:_-]/.test(lower[end])) end++;
      const closeTag = lower.slice(lt + 2, end);
      if (phantom.has(closeTag)) bump(phantom, closeTag, -1);
      else if (openCount.has(closeTag)) {
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].tag === closeTag) {
            for (let k = stack.length - 1; k >= s; k--) { stack[k].textEnd = plainLen; bump(openCount, stack[k].tag, -1); }
            stack.length = s; break;
          }
        }
      }
      const gt = src.indexOf(">", end);
      if (gt === -1) break;
      i = gt + 1; continue;
    }
    if (ch1 < "a" || ch1 > "z") { pushText("<"); i = lt + 1; continue; }
    let pos = lt + 1;
    while (pos < src.length && /[a-z0-9:_-]/.test(lower[pos])) pos++;
    const tag = lower.slice(lt + 1, pos), attrs = new Map<string, string>();
    let selfClosing = false;
    while (pos < src.length) {
      while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
      const ch = src.charCodeAt(pos);
      if (pos >= src.length || ch === 62) { if (ch === 62) pos++; break; }
      if (ch === 47) { if (src.charCodeAt(pos + 1) === 62) selfClosing = true; pos++; continue; }
      const kStart = pos;
      while (pos < src.length && !isSpace(src.charCodeAt(pos)) && src.charCodeAt(pos) !== 61 && src.charCodeAt(pos) !== 62 && src.charCodeAt(pos) !== 47) pos++;
      const key = lower.slice(kStart, pos);
      while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
      let val = "";
      if (src.charCodeAt(pos) === 61) {
        pos++; while (pos < src.length && isSpace(src.charCodeAt(pos))) pos++;
        const q = src.charCodeAt(pos);
        if (q === 34 || q === 39) {
          const close = src.indexOf(src[pos], pos + 1);
          val = close === -1 ? src.slice(pos + 1) : src.slice(pos + 1, close);
          pos = close === -1 ? src.length : close + 1;
        } else {
          const vStart = pos;
          while (pos < src.length && !isSpace(src.charCodeAt(pos)) && src.charCodeAt(pos) !== 62) pos++;
          val = src.slice(vStart, pos);
        }
      }
      if (key && !attrs.has(key)) attrs.set(key, val);
    }
    if (tag === "script" || tag === "style") {
      // HTML ignores the self-closing flag on non-void elements: `<script/>` still opens a raw-text block,
      // so its body must never leak into visible text (spoofing empty/error-state text checks).
      const needle = `</${tag}`;
      let cStart = -1;
      for (let scan = pos; scan < lower.length; ) {
        const idx = lower.indexOf(needle, scan);
        if (idx === -1) break;
        const after = idx + needle.length;
        if (after >= lower.length || lower.charCodeAt(after) === 62 || lower.charCodeAt(after) === 47 || isSpace(lower.charCodeAt(after))) { cStart = idx; break; }
        scan = after;
      }
      const cGt = cStart === -1 ? -1 : src.indexOf(">", cStart + needle.length);
      if (cGt === -1) break;
      i = cGt + 1; continue;
    }
    const opens = !selfClosing && !VOID_TAGS.has(tag);
    if (elements.length < MAX_STATIC_ELEMENTS) {
      const clsRaw = attrs.get("class") ?? "";
      const el: StaticElement = {
        index: elements.length, tag, attrs, classes: new Set(clsRaw ? clsRaw.trim().split(/\s+/).filter(Boolean) : []),
        parent: stack.length > 0 ? stack[stack.length - 1] : null, textStart: plainLen, textEnd: plainLen
      };
      elements.push(el);
      if (tag === "body" && !bodyEl) bodyEl = el;
      if (opens) { stack.push(el); bump(openCount, tag, 1); }
    } else if (opens) bump(phantom, tag, 1);
    i = pos;
  }
  for (const open of stack) open.textEnd = plainLen;
  return { elements, fullText: plainParts.join(""), bodyEl };
}

function splitOutsideBrackets(raw: string, onComma: boolean): string[] {
  const out: string[] = [];
  let start = 0, bracket = 0, quote = "";
  for (let i = 0; i <= raw.length; i++) {
    const ch = i < raw.length ? raw[i] : "";
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "[") { bracket++; continue; }
    if (ch === "]" && bracket > 0) { bracket--; continue; }
    if (i === raw.length || (bracket === 0 && (onComma ? ch === "," : isSpace(raw.charCodeAt(i))))) {
      const seg = raw.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  return out;
}

function parseSimpleSelector(raw: string): ParsedSimpleSelector | null {
  const s = raw.trim();
  if (!s || s.length > 512) return null;
  const out: ParsedSimpleSelector = { classes: [], attrs: [] };
  let i = 0;
  if (s[0] === "*") { out.tag = "*"; i = 1; }
  else if (/[A-Za-z]/.test(s[0])) { while (i < s.length && /[A-Za-z0-9:_-]/.test(s[i])) i++; out.tag = asciiLower(s.slice(0, i)); }
  while (i < s.length) {
    const ch = s[i];
    if (ch === "#" || ch === ".") {
      let end = i + 1;
      while (end < s.length && !/[#.\[\]:\s>]/.test(s[end])) end++;
      const tok = s.slice(i + 1, end);
      if (!tok) return null;
      if (ch === "#") out.id = tok; else out.classes.push(tok);
      i = end;
    } else if (ch === "[") {
      const m = SIMPLE_ATTR_RE.exec(s.slice(i));
      if (!m) return null;
      out.attrs.push({ name: asciiLower(m[1]), value: m[2] ?? m[3] ?? m[4] });
      i += m[0].length;
    } else return null;
  }
  return out;
}

/**
 * Descendant-combinator matcher in O(elements) per comma-chain via a top-down greedy prefix DP
 * (the old ancestor recursion was O(depth^chainLength): `.nope div div ... div` on 256-deep HTML never returned).
 * Results are cached per selector and all work is charged to a per-evaluation budget that fails closed.
 */
function queryStatic(elements: readonly StaticElement[], selector: unknown, budget: SelectorBudget): StaticElement[] {
  if (typeof selector !== "string" || selector.length > MAX_SELECTOR_CHARS || !selector.trim()) return [];
  const cached = budget.cache.get(selector);
  if (cached) return cached;
  if (budget.exhausted) return [];
  const chains: ParsedSimpleSelector[][] = [];
  for (const part of splitOutsideBrackets(selector, true)) {
    const chain = splitOutsideBrackets(part, false).map(parseSimpleSelector);
    if (chain.length > 0 && chain.every((c): c is ParsedSimpleSelector => c !== null)) chains.push(chain);
  }
  const matchSimple = (el: StaticElement, sel: ParsedSimpleSelector): boolean => {
    if ((sel.tag && sel.tag !== "*" && el.tag !== sel.tag) || (sel.id !== undefined && el.attrs.get("id") !== sel.id)) return false;
    for (const cls of sel.classes) if (!el.classes.has(cls)) return false;
    for (const a of sel.attrs) if (!el.attrs.has(a.name) || (a.value !== undefined && el.attrs.get(a.name) !== a.value)) return false;
    return true;
  };
  const hit = new Uint8Array(elements.length), prefix = new Int32Array(elements.length);
  for (const chain of chains) {
    const cost = elements.length * 2;
    if (budget.left < cost) { budget.exhausted = true; return []; }
    budget.left -= cost;
    const last = chain.length - 1;
    // prefix[i] = how many leading compounds match greedily on the root..element path (parents precede children).
    for (const el of elements) {
      const p = el.parent ? prefix[el.parent.index] : 0;
      if (p >= last && matchSimple(el, chain[last])) hit[el.index] = 1;
      prefix[el.index] = p < last && matchSimple(el, chain[p]) ? p + 1 : p;
    }
  }
  const result = elements.filter((el) => hit[el.index] === 1);
  budget.cache.set(selector, result);
  return result;
}

const parseTabindex = (el: StaticElement): number | null => {
  if (!el.attrs.has("tabindex")) return null;
  const raw = (el.attrs.get("tabindex") ?? "").trim();
  const n = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};

const isStaticHidden = (el: StaticElement): boolean => {
  if (el.attrs.has("hidden") || (el.attrs.get("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
  const style = asciiLower(el.attrs.get("style") ?? "").replace(/\s+/g, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
};

function evaluateDomSnapshot(check: UiStateCheck, snap: DomCheckSnapshot, failures: string[]): void {
  if (check.selector && !snap.found) { failures.push(`selector ${check.selector} not found`); return; }
  if (check.selector) {
    for (const cls of typeof check.expectClass === "string" ? check.expectClass.trim().split(/\s+/).filter(Boolean) : []) {
      if (!snap.classes.has(cls)) failures.push(`expected ${check.selector} to have class ${JSON.stringify(redactSensitiveText(cls))}`);
    }
    if (isObject(check.expectAttr)) {
      for (const [k, v] of Object.entries(check.expectAttr)) {
        if (isForbiddenObjectKey(k)) continue;
        const actual = snap.getAttr(k);
        if (actual !== safeString(v)) {
          failures.push(
            `attribute ${redactSensitiveText(k)} on ${check.selector}: expected ${JSON.stringify(redactSensitiveText(safeString(v)))}, got ${actual === null ? "null" : JSON.stringify(redactSensitiveText(actual))}`
          );
        }
      }
    }
  }
  if (check.expectVisible && !snap.visOk) failures.push(`expected ${check.expectVisible} to be visible`);
  const needles = normalizeNeedles(check.expectTextContains, failures);
  if (check.kind === "focus") {
    const wantFocused = check.expectFocused !== false;
    if (snap.isFocused !== wantFocused) failures.push(`expected ${check.selector} to ${wantFocused ? "be focused" : "not be focused"}`);
    if (check.expectVisibleFocusRing === true && !snap.hasFocusRing) failures.push(`expected visible focus ring on ${check.selector} (outline and box-shadow are none)`);
  } else if (check.kind === "disabled") {
    const want = check.expectDisabled !== false;
    if (snap.disabled !== want) failures.push(`expected ${check.selector} to be ${want ? "disabled" : "enabled"}, got ${snap.disabled ? "disabled" : "enabled"}`);
  } else if (check.kind === "error_state") {
    const wantAlert = check.expectRoleAlert ?? (!check.expectAriaInvalid && needles.length === 0 && !check.selector);
    if (wantAlert && !snap.hasRoleAlert) failures.push('missing [role="alert"] element');
    if (check.expectAriaInvalid) {
      if (!snap.invFound) failures.push(`aria-invalid target ${check.expectAriaInvalid} not found`);
      else if (!snap.invTrue) failures.push(`expected ${check.expectAriaInvalid} to have aria-invalid="true"`);
    }
  }
  for (const needle of needles) if (!snap.text.includes(needle)) failures.push(`${check.kind} text missing ${JSON.stringify(redactSensitiveText(needle))}`);
}

/** O(N) ReDoS-free static HTML fallback evaluator for web_ui_states checks without Playwright. */
export function evaluateStaticUiStates(html: string, checks: readonly UiStateCheck[]): StaticUiStatesResult {
  const parsed = parseStaticHtml(html);
  const bodyText = parsed.bodyEl ? parsed.fullText.slice(parsed.bodyEl.textStart, parsed.bodyEl.textEnd).trim() : parsed.fullText;
  const focusableEntries: Array<{ el: StaticElement; order: number }> = [];
  for (const el of parsed.elements) {
    if (el.attrs.has("disabled") || isStaticHidden(el)) continue;
    const ti = parseTabindex(el);
    if (ti !== null && ti < 0) continue;
    const nativeFocus = (el.tag === "a" && el.attrs.has("href")) || el.tag === "button" || el.tag === "select" || el.tag === "textarea" ||
      (el.tag === "input" && (el.attrs.get("type") ?? "").trim().toLowerCase() !== "hidden");
    if (nativeFocus || ti !== null) focusableEntries.push({ el, order: ti !== null && ti > 0 ? ti : Number.MAX_SAFE_INTEGER });
  }
  focusableEntries.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.el.index - b.el.index));
  const focusPos = new Map<StaticElement, number>(focusableEntries.map((f, i) => [f.el, i]));
  const outcomes: UiStateCheckOutcome[] = [];
  const budget: SelectorBudget = { left: MAX_SELECTOR_WORK, exhausted: false, cache: new Map() };
  const query = (sel: unknown): StaticElement[] => queryStatic(parsed.elements, sel, budget);

  for (let idx = 0; idx < (Array.isArray(checks) ? Math.min(checks.length, MAX_CHECKS) : 0); idx++) {
    const rawCheck: unknown = checks[idx], id = checkIdOf(rawCheck, idx);
    if (!isValidCheck(rawCheck)) {
      outcomes.push({ id, kind: "disabled", status: "fail", failures: [unsupportedKindMessage(rawCheck)] });
      continue;
    }
    const check = rawCheck;
    if (requiresPlaywright(check)) {
      outcomes.push({ id, kind: check.kind, status: "skipped", failures: [], reason: "Requires Playwright browser runtime" });
      continue;
    }
    const failures: string[] = [];
    const wasExhausted = budget.exhausted;
    try {
      evaluateStaticCheck(check, failures);
    } catch (err: unknown) {
      failures.push(`${check.kind} check error: ${errorMessage(err)}`);
    }
    if (budget.exhausted && !wasExhausted) failures.push(`static selector evaluation budget of ${MAX_SELECTOR_WORK} steps exceeded; selectors were not fully evaluated`);
    else if (budget.exhausted) failures.push("static selector evaluation budget exhausted by earlier checks");
    outcomes.push({ id, kind: check.kind, status: failures.length === 0 ? "pass" : "fail", failures: failures.map(redactSensitiveText) });
  }
  return { outcomes, passed: outcomes.filter((o) => o.status === "pass").length, failed: outcomes.filter((o) => o.status === "fail").length, skipped: outcomes.filter((o) => o.status === "skipped").length };

  function evaluateStaticCheck(check: UiStateCheck, failures: string[]): void {
    if (check.kind === "keyboard_tab") {
      const expectedOrder = focusOrderOf(check, failures);
      if (expectedOrder.length === 0) { if (focusableEntries.length === 0) failures.push("no keyboard-focusable elements found"); }
      else {
        let prevPos = -1, prevSel = "";
        for (const targetSel of expectedOrder) {
          const allMatches = query(targetSel);
          if (allMatches.length === 0) { failures.push(`expected focus target ${targetSel} not found`); continue; }
          const trapEl = allMatches.find((el) => { const ti = parseTabindex(el); return ti !== null && ti < 0; });
          const focusMatches = allMatches.map((el) => focusPos.get(el)).filter((p): p is number => p !== undefined).sort((a, b) => a - b);
          if (focusMatches.length === 0) {
            failures.push(trapEl ? `focus trap: ${targetSel} has negative tabindex (${trapEl.attrs.get("tabindex")}) and is unreachable via Tab`
              : allMatches.some((el) => el.attrs.has("disabled")) ? `expected focus target ${targetSel} is disabled and not keyboard-focusable`
              : `expected focus target ${targetSel} is not keyboard-focusable`);
            continue;
          }
          const nextPos = focusMatches.find((p) => p > prevPos);
          if (nextPos === undefined) failures.push(`focus order mismatch: ${targetSel} appears before ${prevSel} in Tab order`);
          else { prevPos = nextPos; prevSel = targetSel; }
        }
      }
    } else if (check.kind === "disabled" && !check.selector) {
      failures.push("disabled check requires selector");
    } else {
      const matched = check.selector ? query(check.selector) : [], el = matched[0] ?? null;
      const vis = check.expectVisible ? query(check.expectVisible) : [];
      const inv = check.expectAriaInvalid ? query(check.expectAriaInvalid) : [];
      // Matches are in document order and spans nest, so keeping only non-overlapping spans bounds the joined
      // text by the page text (`*` on 256-deep nesting previously built hundreds of MB of duplicate text).
      const textParts: string[] = [];
      let keptEnd = -1;
      for (const m of matched) if (m.textStart >= keptEnd) { textParts.push(parsed.fullText.slice(m.textStart, m.textEnd)); keptEnd = Math.max(m.textEnd, m.textStart + 1); }
      evaluateDomSnapshot(check, {
        found: !check.selector || Boolean(el), classes: el ? el.classes : new Set(), getAttr: (k) => el?.attrs.get(asciiLower(k)) ?? null,
        disabled: Boolean(el && (el.attrs.has("disabled") || (el.attrs.get("aria-disabled") ?? "").trim().toLowerCase() === "true")),
        isFocused: false, hasFocusRing: false, visOk: !check.expectVisible || (vis.length > 0 && !vis.every(isStaticHidden)),
        hasRoleAlert: check.kind === "error_state" && query('[role="alert"]').length > 0,
        invFound: !check.expectAriaInvalid || inv.length > 0, invTrue: Boolean(inv[0] && (inv[0].attrs.get("aria-invalid") ?? "").trim().toLowerCase() === "true"),
        text: check.selector ? textParts.join(" ").trim() : bodyText
      }, failures);
    }
  }
}

async function runPlaywrightCheck(
  page: UiStatesPage, check: UiStateCheck, id: string, timeoutMs: number
): Promise<{ outcome: UiStateCheckOutcome; diffEntry?: Record<string, unknown> }> {
  const failures: string[] = [];
  let diffEntry: Record<string, unknown> | undefined;
  const attrKeys = isObject(check.expectAttr) ? Object.keys(check.expectAttr).filter((k) => !isForbiddenObjectKey(k)) : [];
  try {
    if (check.kind === "keyboard_tab") {
      const expectedOrder = focusOrderOf(check, failures);
      // Non-numeric counts (NaN, "abc") previously produced NaN steps -> zero Tab presses -> vacuous pass.
      const rawCount = typeof check.count === "number" && !Number.isNaN(check.count) ? check.count : expectedOrder.length;
      const steps = Math.min(MAX_TAB_STEPS, Math.max(0, Math.floor(rawCount)));
      if (steps <= 0) failures.push("keyboard_tab check requires count > 0 or non-empty expectedFocusOrder");
      else {
        if (check.selector && typeof page.focus === "function") await page.focus(check.selector, { timeout: timeoutMs });
        const observed: Array<{ descriptor: string; elKey: string; matched: number[]; reset?: boolean }> = [];
        for (let step = 0; step < steps; step++) {
          if (page.keyboard && typeof page.keyboard.press === "function") await page.keyboard.press("Tab");
          else await page.press("body", "Tab", { timeout: timeoutMs });
          observed.push(await page.evaluate((selectors) => {
            const el = document.activeElement;
            if (!el) return { descriptor: "none", elKey: "none", matched: [] as number[], reset: true };
            const tag = String(el.tagName || "").toLowerCase(), idAttr = String(el.getAttribute?.("id") || (el as HTMLElement).id || "").trim();
            const testId = String(el.getAttribute?.("data-testid") || "").trim(), name = String(el.getAttribute?.("name") || "").trim();
            const cls = String(el.getAttribute?.("class") || (el as HTMLElement).className || "").trim();
            const descriptor = idAttr ? `#${idAttr}` : testId ? `[data-testid="${testId}"]` : name ? `${tag}[name="${name}"]` : cls ? `${tag}.${cls.split(/\s+/)[0]}` : tag || "unknown";
            let sibIdx = 0;
            for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) sibIdx++;
            const elKey = idAttr ? `${tag}#${idAttr}` : `${descriptor}@${sibIdx}:${String(el.textContent || "").trim().slice(0, 24)}`;
            const matched: number[] = [];
            for (let i = 0; i < selectors.length; i++) {
              const sel = selectors[i];
              let ok = false;
              if (typeof el.matches === "function") { try { ok = el.matches(sel); } catch { ok = false; } }
              else ok = sel === descriptor || sel === tag || (sel.startsWith("#") && idAttr === sel.slice(1)) || (sel.startsWith(".") && cls.split(/\s+/).includes(sel.slice(1)));
              if (ok) matched.push(i);
            }
            return { descriptor, elKey, matched, reset: tag === "body" || tag === "html" };
          }, expectedOrder));
        }
        const descriptors = observed.map((o) => o.descriptor);
        let trapReported = false;
        for (let i = 1; i < observed.length; i++) {
          const sameExp = expectedOrder[i] !== undefined && expectedOrder[i] === expectedOrder[i - 1];
          if (!trapReported && !sameExp && observed[i].elKey !== "none" && observed[i].elKey === observed[i - 1].elKey) {
            failures.push(`focus trap detected: keyboard Tab stuck on ${observed[i].descriptor} (observed: ${descriptors.join(" -> ")})`);
            trapReported = true;
          }
        }
        // Cycle trap (A -> B -> A) without focus ever leaving to <body>/none, unless the expected order itself revisits.
        if (!trapReported && new Set(expectedOrder).size === expectedOrder.length) {
          const seen = new Set<string>();
          for (const o of observed) {
            if (o.reset || o.elKey === "none") { seen.clear(); continue; }
            if (seen.has(o.elKey)) {
              failures.push(`focus trap detected: keyboard Tab cycles back to ${o.descriptor} without leaving the focus loop (observed: ${descriptors.join(" -> ")})`);
              break;
            }
            seen.add(o.elKey);
          }
        }
        let cursor = -1;
        for (let expIdx = 0; expIdx < expectedOrder.length; expIdx++) {
          const next = observed.findIndex((o, pos) => pos > cursor && o.matched.includes(expIdx));
          if (next === -1) {
            failures.push(observed.some((o) => o.matched.includes(expIdx))
              ? `focus order mismatch: ${expectedOrder[expIdx]} appeared out of order (observed: ${descriptors.join(" -> ")})`
              : `expected focus target ${expectedOrder[expIdx]} was not reached in ${steps} Tab presses (observed: ${descriptors.join(" -> ")})`);
          } else cursor = next;
        }
        if (failures.length > 0) diffEntry = { observedFocusOrder: descriptors.map(redactSensitiveText), expectedFocusOrder: expectedOrder.map(redactSensitiveText) };
      }
    } else if (check.kind === "storage") {
      const area = check.area ?? "localStorage", key = typeof check.key === "string" ? check.key : "";
      if (area !== "localStorage" && area !== "sessionStorage") failures.push(`invalid storage area: ${clip(safeString(area), 80)}`);
      else if (!key) failures.push("storage check requires key");
      else {
        const rawActual: unknown = await page.evaluate((arg) => {
          const store = arg.area === "sessionStorage" ? window.sessionStorage : window.localStorage;
          const val = store ? store.getItem(arg.key) : null;
          return val === null || val === undefined ? null : String(val);
        }, { area, key });
        const actual = rawActual === null || rawActual === undefined ? null : safeString(rawActual);
        // Expectations from JSON may be numbers/booleans; storage values are always strings.
        const expEquals = check.expectEquals === undefined ? undefined : safeString(check.expectEquals);
        const expContains = check.expectContains === undefined ? undefined : safeString(check.expectContains);
        const safeKey = redactSensitiveText(key);
        const dispActual = safeStorageVal(key, actual, true);
        const hasAnyExp = check.expectAbsent === true || check.expectExists !== undefined || expEquals !== undefined || expContains !== undefined;
        if ((check.expectAbsent === true || check.expectExists === false) && actual !== null) failures.push(`expected ${area}[${JSON.stringify(safeKey)}] to be absent, got ${dispActual}`);
        if ((check.expectExists === true || !hasAnyExp) && actual === null) failures.push(`expected ${area}[${JSON.stringify(safeKey)}] to exist`);
        if (expEquals !== undefined && actual !== expEquals) failures.push(`storage ${area}[${JSON.stringify(safeKey)}] expected ${safeStorageVal(key, expEquals, true)}, got ${dispActual}`);
        if (expContains !== undefined && (actual === null || !actual.includes(expContains))) failures.push(`storage ${area}[${JSON.stringify(safeKey)}] missing substring ${safeStorageVal(key, expContains, true)} (got ${dispActual})`);
        if (failures.length > 0) {
          diffEntry = {
            area, key: safeKey, actual: safeStorageVal(key, actual, false),
            ...(expEquals !== undefined ? { expected: safeStorageVal(key, expEquals, false) } : {}),
            ...(expContains !== undefined ? { expectContains: safeStorageVal(key, expContains, false) } : {})
          };
        }
      }
    } else if ((check.kind === "hover" || check.kind === "focus" || check.kind === "disabled") && !check.selector) {
      failures.push(`${check.kind} check requires selector`);
    } else {
      if (check.kind === "hover") {
        if (typeof page.hover !== "function") throw new Error("Playwright page.hover is not available");
        await page.hover(check.selector!, { timeout: timeoutMs });
      } else if (check.kind === "focus") {
        if (typeof page.focus === "function") await page.focus(check.selector!, { timeout: timeoutMs });
        else await page.evaluate((sel) => { (document.querySelector(sel) as HTMLElement | null)?.focus?.(); }, check.selector!);
      } else if (check.kind === "error_state" && isObject(check.trigger)) {
        const { action, selector, value, key } = check.trigger;
        if (action === "click") await page.click(selector, { timeout: timeoutMs });
        else if (action === "fill") await page.fill(selector, safeString(value ?? ""), { timeout: timeoutMs });
        else if (action === "press") await page.press(selector, key || "Enter", { timeout: timeoutMs });
        else failures.push(`unsupported trigger action: ${clip(safeString(action), 80)}`);
      }
      const rawSnap = await page.evaluate((arg) => {
        const isVis = (el: Element | null): boolean => {
          if (!el || el.getAttribute?.("hidden") !== null || String(el.getAttribute?.("aria-hidden") || "").trim().toLowerCase() === "true") return false;
          if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
            const st = window.getComputedStyle(el);
            if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
          }
          if (typeof el.getBoundingClientRect === "function") { const r = el.getBoundingClientRect(); if (r && r.width <= 0 && r.height <= 0) return false; }
          return true;
        };
        const el = arg.selector ? document.querySelector(arg.selector) : null;
        const visEl = arg.expectVisible ? document.querySelector(arg.expectVisible) : null;
        const invEl = arg.expectAriaInvalid ? document.querySelector(arg.expectAriaInvalid) : null;
        const attrs: Record<string, string | null> = {};
        for (const k of arg.attrKeys) attrs[k] = el?.getAttribute?.(k) ?? null;
        const clsStr = el ? String(el.getAttribute?.("class") || (el as HTMLElement).className || "") : "";
        let hasFocusRing = false;
        if (arg.checkFocusRing && el && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          const st = window.getComputedStyle(el), outline = String(st?.outlineStyle || st?.outline || "").trim();
          const ow = String(st?.outlineWidth || "").trim(), bs = String(st?.boxShadow || "").trim();
          const hasOutline = Boolean(outline) && !/^(?:0(?:px)?\s+)?none$/i.test(outline) && !outline.toLowerCase().startsWith("none ") && outline !== "0" && outline !== "0px" && ow !== "0px" && ow !== "0";
          hasFocusRing = hasOutline || (Boolean(bs) && bs.toLowerCase() !== "none");
        }
        const textNode = arg.preferVisibleText ? (visEl ?? el ?? document.body) : (el ?? document.body);
        return {
          found: !arg.selector || Boolean(el), classes: clsStr.trim() ? clsStr.trim().split(/\s+/) : [], attrs,
          disabled: Boolean(el && ((el as HTMLButtonElement).disabled === true || el.getAttribute?.("disabled") !== null || String(el.getAttribute?.("aria-disabled") || "").trim().toLowerCase() === "true")),
          isFocused: Boolean(el && document.activeElement && document.activeElement === el), hasFocusRing,
          visOk: !arg.expectVisible || isVis(visEl), hasRoleAlert: arg.checkAlert ? Boolean(document.querySelector('[role="alert"]')) : false,
          invFound: !arg.expectAriaInvalid || Boolean(invEl), invTrue: String(invEl?.getAttribute?.("aria-invalid") || "").trim().toLowerCase() === "true",
          text: textNode ? String((textNode as HTMLElement).innerText || textNode.textContent || "") : ""
        };
      }, {
        selector: check.selector ?? "", expectVisible: check.expectVisible ?? "", expectAriaInvalid: check.expectAriaInvalid ?? "",
        attrKeys, checkFocusRing: check.kind === "focus" && check.expectVisibleFocusRing === true,
        checkAlert: check.kind === "error_state", preferVisibleText: check.kind === "hover"
      });
      evaluateDomSnapshot(check, { ...rawSnap, classes: new Set(rawSnap.classes), getAttr: (k) => (Object.prototype.hasOwnProperty.call(rawSnap.attrs, k) ? rawSnap.attrs[k] : null) }, failures);
    }
  } catch (err: unknown) {
    failures.push(`${check.kind} check error: ${errorMessage(err)}`);
  }
  return { outcome: { id, kind: check.kind, status: failures.length === 0 ? "pass" : "fail", failures: failures.map(redactSensitiveText) }, ...(diffEntry ? { diffEntry } : {}) };
}

function assembleOutcome(
  backend: "static" | "playwright", safeUrl: string, outcomes: UiStateCheckOutcome[],
  extraDiffs: Map<string, Record<string, unknown>>, extraMetrics: Record<string, unknown> = {}
): OracleInvariantOutcome {
  const failures: string[] = [], diffChecks: Record<string, unknown> = {};
  for (const o of outcomes) {
    if (o.status !== "fail") continue;
    for (const f of o.failures) failures.push(redactSensitiveText(`[${o.id}] ${f}`));
    const safeKey = redactSensitiveText(o.id);
    if (!isForbiddenObjectKey(safeKey)) {
      const extra = extraDiffs.get(o.id);
      Object.defineProperty(diffChecks, safeKey, { value: extra ? { kind: o.kind, ...extra, failures: o.failures } : { kind: o.kind, failures: o.failures }, enumerable: true, writable: true, configurable: true });
    }
  }
  return {
    status: failures.length === 0 ? "pass" : "fail", score: failures.length === 0 ? 1 : 0, failures,
    ...(Object.keys(diffChecks).length > 0 ? { diff: { url: safeUrl, checks: diffChecks } } : {}),
    metrics: {
      backend, url: safeUrl, ...extraMetrics, totalChecks: outcomes.length,
      passed: outcomes.filter((o) => o.status === "pass").length,
      failed: outcomes.filter((o) => o.status === "fail").length,
      skipped: outcomes.filter((o) => o.status === "skipped").length, checks: outcomes
    }
  };
}

async function fetchStaticHtml(url: string, timeoutMs: number, headers: Record<string, string>, deps: VerifyDeps): Promise<{ status: number; html: string }> {
  if (typeof deps.fetchRoute === "function") {
    const obs = await deps.fetchRoute(url, timeoutMs, headers);
    return { status: obs.status, html: String(obs.html ?? "").slice(0, MAX_HTML_BYTES) };
  }
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const cleanHeaders = filterRuntimeHeaders(headers);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow", ...(Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {}) });
    if (!res.body) return { status: res.status, html: (await res.text()).slice(0, MAX_HTML_BYTES) };
    const reader = res.body.getReader(), chunks: Uint8Array[] = [];
    let total = 0;
    while (total < MAX_HTML_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, MAX_HTML_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
    await reader.cancel().catch(() => {});
    return { status: res.status, html: Buffer.concat(chunks).toString("utf8") };
  } finally { clearTimeout(timer); }
}

/** Verifies interactive UI states, keyboard Tab order, disabled/empty/error states, and browser storage. */
export async function verifyUiStates(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <url> for web_ui_states verification.");
  const input = invariant.input || {}, rawChecks = input["checks"];
  if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
    return { status: "fail", score: 0, failures: ["web_ui_states requires a non-empty input.checks array"], metrics: { backend: "none", totalChecks: 0, passed: 0, failed: 0, skipped: 0 } };
  }
  const checks = rawChecks.slice(0, MAX_CHECKS);
  const timeoutMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : DEFAULT_TIMEOUT_MS;
  let url: string;
  try {
    url = buildUrl(safeString(ctx.target), typeof input.path === "string" && input.path.trim() ? input.path : "/");
    // Block file:, data:, javascript: etc. (input.path "file:///etc/passwd" resolved to a local-file URL for Playwright).
    const protocol = new URL(url).protocol;
    if (protocol !== "http:" && protocol !== "https:") throw new Error(`unsupported URL scheme "${protocol}" (only http: and https: are allowed)`);
  } catch (err: unknown) {
    return { status: "fail", score: 0, failures: [redactSensitiveText(`invalid web_ui_states URL: ${errorMessage(err)}`)], metrics: { backend: "none", totalChecks: checks.length, passed: 0, failed: checks.length, skipped: 0 } };
  }
  const safeUrl = redactSensitiveText(url);
  const mergedHeaders = mergeHeaders(isObject(input.headers) ? (input.headers as Record<string, string>) : undefined, ctx.headers);
  const pw = await getPlaywright(deps, ctx.cwd);

  if (!pw) {
    if (checks.every((c) => isValidCheck(c) && requiresPlaywright(c))) {
      throw new VibecodeError("ADAPTER_MISSING", "web_ui_states checks require Playwright browser runtime (hover, focus, storage, or triggered error_state)", { adapter: "playwright", installHint: PLAYWRIGHT_INSTALL_HINT });
    }
    let fetched: { status: number; html: string };
    try { fetched = await fetchStaticHtml(url, timeoutMs, mergedHeaders, deps); } catch (err: unknown) {
      return { status: "fail", score: 0, failures: [redactSensitiveText(`fetch failed for ${safeUrl}: ${errorMessage(err)}`)], metrics: { backend: "static", url: safeUrl, totalChecks: checks.length, passed: 0, failed: checks.length, skipped: 0 } };
    }
    return assembleOutcome("static", safeUrl, evaluateStaticUiStates(fetched.html, checks as UiStateCheck[]).outcomes, new Map(), { httpStatus: fetched.status });
  }

  const browser = await launchBrowser(pw, { headless: true, featureName: "web_ui_states verification" });
  try {
    const pageHandle = await openBrowserPage(browser, { viewport: input.viewport || ctx.viewport || { width: 1280, height: 720 }, headers: mergedHeaders, storageState: ctx.storageState || input.storageState });
    const page = pageHandle.page as unknown as UiStatesPage;
    try {
      try { await gotoWithSpaFallback(pageHandle.page, url, input.waitUntil || "networkidle", timeoutMs); } catch (err: unknown) {
        return { status: "fail", score: 0, failures: [redactSensitiveText(`navigation failed for ${safeUrl}: ${errorMessage(err)}`)], metrics: { backend: "playwright", url: safeUrl, totalChecks: checks.length, passed: 0, failed: checks.length, skipped: 0 } };
      }
      const outcomes: UiStateCheckOutcome[] = [], extraDiffs = new Map<string, Record<string, unknown>>();
      for (let i = 0; i < checks.length; i++) {
        const rawCheck: unknown = checks[i], id = checkIdOf(rawCheck, i);
        if (!isValidCheck(rawCheck)) {
          outcomes.push({ id, kind: "disabled", status: "fail", failures: [unsupportedKindMessage(rawCheck)] });
          continue;
        }
        const { outcome, diffEntry } = await runPlaywrightCheck(page, rawCheck, id, timeoutMs);
        outcomes.push(outcome);
        if (diffEntry) extraDiffs.set(outcome.id, diffEntry);
      }
      return assembleOutcome("playwright", safeUrl, outcomes, extraDiffs);
    } finally { await settleQuietly(() => pageHandle.close()); }
  } finally { await settleQuietly(() => browser.close()); }
}

export const verifyInvariant = verifyUiStates;
