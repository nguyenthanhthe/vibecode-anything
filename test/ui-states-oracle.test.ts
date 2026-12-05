import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { VibecodeError } from "../dist/core/errors.js";
import type { Invariant, PlaywrightLike } from "../dist/core/types.js";
import {
  evaluateStaticUiStates,
  verifyInvariant,
  verifyUiStates,
  type UiStateCheck
} from "../dist/oracles/ui-states.js";

function makeInvariant(input: Record<string, unknown>, id = "inv-ui-states"): Invariant {
  return {
    id,
    domain: "web",
    type: "web_ui_states" as Invariant["type"],
    severity: "hard",
    description: "UI state verification",
    tags: ["web", "ui-states"],
    input,
    expected: {},
    tolerance: {}
  };
}

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(handler);
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface MockElSpec {
  tag: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  disabled?: boolean;
  innerText?: string;
  style?: Record<string, string>;
  rect?: { width: number; height: number };
}

interface MockDomElement {
  tagName: string;
  id: string;
  className: string;
  disabled: boolean;
  innerText: string;
  textContent: string;
  previousElementSibling: MockDomElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, val: string): void;
  matches(sel: string): boolean;
  getBoundingClientRect(): { width: number; height: number };
  focus(): void;
  __classes: Set<string>;
  __attrs: Map<string, string>;
  __style: Record<string, string>;
  __rect: { width: number; height: number };
}

interface MockBrowserHarness {
  playwright: PlaywrightLike;
  counts: { browserClosed: number; contextClosed: number; pageClosed: number; tabMethod: string[] };
  localStorage: Map<string, string>;
  sessionStorage: Map<string, string>;
  elements: Map<string, MockDomElement>;
}

function createMockPlaywrightHarness(options: {
  elements?: MockElSpec[];
  tabOrder?: string[];
  useKeyboard?: boolean;
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
  bodyText?: string;
  failGoto?: boolean;
  onHover?: (sel: string, els: Map<string, MockDomElement>) => void;
  onClick?: (sel: string, els: Map<string, MockDomElement>, setBodyText: (t: string) => void) => void;
  onFill?: (sel: string, val: string, els: Map<string, MockDomElement>) => void;
  onPress?: (sel: string, key: string, els: Map<string, MockDomElement>) => void;
} = {}): MockBrowserHarness {
  const counts = { browserClosed: 0, contextClosed: 0, pageClosed: 0, tabMethod: [] as string[] };
  const localStore = new Map<string, string>(Object.entries(options.localStorage ?? {}));
  const sessionStore = new Map<string, string>(Object.entries(options.sessionStorage ?? {}));
  let bodyText = options.bodyText ?? "";
  let activeElement: MockDomElement | null = null;
  let tabCursor = -1;

  const list: MockDomElement[] = [];
  const bySelector = new Map<string, MockDomElement>();

  function matchesSimple(el: MockDomElement, sel: string): boolean {
    const s = sel.trim();
    if (s.startsWith("#")) return el.id === s.slice(1);
    if (s.startsWith(".")) return el.__classes.has(s.slice(1));
    if (s.startsWith("[") && s.endsWith("]")) {
      const inner = s.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) return el.__attrs.has(inner.trim().toLowerCase());
      const k = inner.slice(0, eq).trim().toLowerCase();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      return el.__attrs.get(k) === v;
    }
    const hashIdx = s.indexOf("#");
    if (hashIdx > 0) return el.tagName.toLowerCase() === s.slice(0, hashIdx).toLowerCase() && el.id === s.slice(hashIdx + 1);
    const dotIdx = s.indexOf(".");
    if (dotIdx > 0) return el.tagName.toLowerCase() === s.slice(0, dotIdx).toLowerCase() && el.__classes.has(s.slice(dotIdx + 1));
    return el.tagName.toLowerCase() === s.toLowerCase();
  }

  for (const spec of options.elements ?? []) {
    const attrs = new Map<string, string>();
    for (const [k, v] of Object.entries(spec.attrs ?? {})) attrs.set(k.toLowerCase(), v);
    if (spec.id) attrs.set("id", spec.id);
    if (spec.classes && spec.classes.length > 0) attrs.set("class", spec.classes.join(" "));
    if (spec.disabled) attrs.set("disabled", "");
    const classes = new Set<string>(spec.classes ?? []);
    const el: MockDomElement = {
      tagName: spec.tag.toUpperCase(),
      id: spec.id ?? "",
      get className() { return [...classes].join(" "); },
      set className(v: string) { classes.clear(); for (const t of v.split(/\s+/).filter(Boolean)) classes.add(t); attrs.set("class", [...classes].join(" ")); },
      disabled: Boolean(spec.disabled),
      innerText: spec.innerText ?? "",
      get textContent() { return this.innerText; },
      set textContent(v: string) { this.innerText = v; },
      previousElementSibling: list.length > 0 ? list[list.length - 1] : null,
      getAttribute(name: string) {
        const k = name.toLowerCase();
        if (k === "class") return classes.size > 0 ? [...classes].join(" ") : null;
        return attrs.has(k) ? (attrs.get(k) ?? "") : null;
      },
      setAttribute(name: string, val: string) {
        const k = name.toLowerCase();
        attrs.set(k, val);
        if (k === "class") { classes.clear(); for (const t of val.split(/\s+/).filter(Boolean)) classes.add(t); }
      },
      matches(sel: string) { return matchesSimple(this, sel); },
      getBoundingClientRect() { return el.__rect; },
      focus() { activeElement = el; },
      __classes: classes,
      __attrs: attrs,
      __style: { display: "block", visibility: "visible", opacity: "1", outlineStyle: "solid", outlineWidth: "2px", boxShadow: "none", ...(spec.style ?? {}) },
      __rect: spec.rect ?? { width: 120, height: 36 }
    };
    list.push(el);
    if (spec.id) bySelector.set(`#${spec.id}`, el);
  }

  const querySelector = (sel: string): MockDomElement | null => list.find((el) => el.matches(sel)) ?? null;

  const advanceTab = (): void => {
    const order = options.tabOrder ?? [];
    if (order.length === 0) { activeElement = null; return; }
    tabCursor = Math.min(tabCursor + 1, order.length - 1);
    activeElement = querySelector(order[tabCursor]);
  };

  const makePage = () => {
    const pageObj: Record<string, unknown> = {
      async goto(_url: string) {
        if (options.failGoto) throw new Error("net::ERR_CONNECTION_REFUSED");
        return { status: () => 200 };
      },
      async title() { return "Mock App"; },
      async $$eval() { return []; },
      async $eval() { return null; },
      async screenshot() { return Buffer.alloc(0); },
      async hover(sel: string) {
        const el = querySelector(sel);
        if (!el) throw new Error(`hover selector not found: ${sel}`);
        options.onHover?.(sel, bySelector);
      },
      async focus(sel: string) {
        const el = querySelector(sel);
        if (!el) throw new Error(`focus selector not found: ${sel}`);
        activeElement = el;
      },
      async click(sel: string) {
        options.onClick?.(sel, bySelector, (t) => { bodyText = t; });
      },
      async fill(sel: string, val: string) {
        options.onFill?.(sel, val, bySelector);
      },
      async press(sel: string, key: string) {
        if (key === "Tab") { counts.tabMethod.push("page.press"); advanceTab(); }
        else options.onPress?.(sel, key, bySelector);
      },
      async selectOption() {},
      async waitForSelector() {},
      async evaluate<R, Arg>(fn: (arg: Arg) => R, arg: Arg): Promise<R> {
        const origWin = globalThis.window;
        const origDoc = globalThis.document;
        const makeStorage = (map: Map<string, string>) => ({
          getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
          setItem: (k: string, v: string) => { map.set(k, String(v)); }
        });
        globalThis.window = {
          localStorage: makeStorage(localStore),
          sessionStorage: makeStorage(sessionStore),
          getComputedStyle: (el: MockDomElement) => el.__style
        } as unknown as Window & typeof globalThis;
        const fullBodyText = () => [bodyText, ...list.map((e) => e.innerText)].filter(Boolean).join("\n");
        globalThis.document = {
          querySelector,
          get activeElement() { return activeElement; },
          body: { get innerText() { return fullBodyText(); }, get textContent() { return fullBodyText(); } }
        } as unknown as Document;
        try {
          return fn(arg);
        } finally {
          globalThis.window = origWin;
          globalThis.document = origDoc;
        }
      },
      async close() { counts.pageClosed++; }
    };
    if (options.useKeyboard !== false) {
      pageObj.keyboard = {
        async press(key: string) {
          if (key === "Tab") { counts.tabMethod.push("keyboard.press"); advanceTab(); }
        }
      };
    }
    return pageObj;
  };

  const playwright: PlaywrightLike = {
    chromium: {
      async launch() {
        return {
          async newPage() { return makePage() as never; },
          async newContext() {
            return {
              async newPage() { return makePage() as never; },
              async close() { counts.contextClosed++; }
            };
          },
          async close() { counts.browserClosed++; }
        };
      }
    }
  };

  return { playwright, counts, localStorage: localStore, sessionStorage: sessionStore, elements: bySelector };
}

test("verifyInvariant alias points to verifyUiStates", () => {
  assert.equal(verifyInvariant, verifyUiStates);
});

test("static HTTP fallback passes disabled, aria-disabled, empty_state, error_state, and keyboard_tab checks", async () => {
  const html = `<!doctype html>
<html>
  <head><title>Dashboard</title></head>
  <body>
    <header><a id="skip-link" href="#main">Skip</a></header>
    <main id="main">
      <section data-testid="empty-banner" class="banner empty">No projects yet. Create your first project.</section>
      <form id="signup">
        <input id="email" name="email" type="email" aria-invalid="true" />
        <div role="alert" class="form-error">Please enter a valid email address.</div>
        <button id="submit-btn" disabled>Submit</button>
        <button id="aria-btn" aria-disabled="true" class="muted">Save Draft</button>
        <button id="help-btn" type="button">Need Help</button>
      </form>
    </main>
  </body>
</html>`;

  await withHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-seen-header": String(req.headers["x-custom"] ?? "") });
    res.end(html);
  }, async (baseUrl) => {
    const checks: UiStateCheck[] = [
      { id: "native-disabled", kind: "disabled", selector: "#submit-btn" },
      { id: "aria-disabled", kind: "disabled", selector: "#aria-btn", expectClass: "muted" },
      { id: "enabled-help", kind: "disabled", selector: "button#help-btn", expectDisabled: false },
      { id: "empty-banner", kind: "empty_state", selector: '[data-testid="empty-banner"]', expectTextContains: ["No projects yet", "first project"] },
      { id: "static-error", kind: "error_state", expectRoleAlert: true, expectAriaInvalid: '[name="email"]', expectTextContains: "valid email address" },
      { id: "tab-order", kind: "keyboard_tab", expectedFocusOrder: ["#skip-link", "#email", "#aria-btn", "#help-btn"] }
    ];
    const outcome = await verifyUiStates(
      makeInvariant({ path: "/", checks, headers: { "x-custom": "ok", Authorization: "[REDACTED]" } }),
      { target: baseUrl },
      { playwright: null }
    );
    assert.equal(outcome.status, "pass");
    assert.equal(outcome.score, 1);
    assert.deepEqual(outcome.failures, []);
    assert.equal(outcome.metrics?.backend, "static");
    assert.equal(outcome.metrics?.passed, 6);
    assert.equal(outcome.metrics?.failed, 0);
    assert.equal(outcome.metrics?.skipped, 0);
  });
});

test("static HTTP fallback catches mutated HTML (enabled submit button, tabindex=-1 trap, missing role=alert)", async () => {
  const mutatedHtml = `<!doctype html>
<html>
  <body>
    <section id="empty-banner">Loading...</section>
    <form>
      <input id="email" name="email" type="email" />
      <div class="error-box">Invalid input</div>
      <button id="submit-btn">Submit</button>
      <button id="first-btn">First</button>
      <button id="trapped-btn" tabindex="-1">Trapped</button>
    </form>
  </body>
</html>`;

  await withHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(mutatedHtml);
  }, async (baseUrl) => {
    const checks: UiStateCheck[] = [
      { id: "must-be-disabled", kind: "disabled", selector: "#submit-btn" },
      { id: "trap-check", kind: "keyboard_tab", expectedFocusOrder: ["#first-btn", "#trapped-btn"] },
      { id: "alert-check", kind: "error_state", expectRoleAlert: true, expectAriaInvalid: "#email", expectTextContains: "Required field" },
      { id: "empty-check", kind: "empty_state", selector: "#empty-banner", expectTextContains: "No items" }
    ];
    const outcome = await verifyUiStates(makeInvariant({ path: "/", checks }), { target: baseUrl }, { playwright: null });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.score, 0);
    const joined = (outcome.failures ?? []).join("\n");
    assert.match(joined, /must-be-disabled.*expected #submit-btn to be disabled, got enabled/);
    assert.match(joined, /trap-check.*focus trap.*#trapped-btn.*-1/i);
    assert.match(joined, /alert-check.*missing \[role="alert"\]/);
    assert.match(joined, /alert-check.*aria-invalid="true"/);
    assert.match(joined, /alert-check.*Required field/);
    assert.match(joined, /empty-check.*No items/);
    assert.equal(outcome.metrics?.failed, 4);
  });
});

test("browser-only checks without Playwright throw ADAPTER_MISSING with installHint", async () => {
  const checks: UiStateCheck[] = [
    { id: "hover-tip", kind: "hover", selector: "#info", expectVisible: "#tooltip" },
    { id: "storage-theme", kind: "storage", area: "localStorage", key: "theme", expectEquals: "dark" }
  ];
  await assert.rejects(
    () => verifyUiStates(makeInvariant({ path: "/", checks }), { target: "http://127.0.0.1:1" }, { playwright: null }),
    (err: unknown) => {
      assert.ok(err instanceof VibecodeError);
      assert.equal(err.code, "ADAPTER_MISSING");
      assert.equal(err.adapter, "playwright");
      assert.match(err.installHint ?? "", /playwright/);
      return true;
    }
  );
});

test("evaluateStaticUiStates ignores script/style/comments, enforces tabindex ordering, skips live checks, and runs O(N) on 512KB HTML", () => {
  const html = `
    <!-- <button id="fake-disabled" disabled></button><div role="alert">Fake alert</div> -->
    <style>.x::before { content: "No items found"; }</style>
    <script>const s = '<div role="alert">Fake script alert</div><button id="sbtn" disabled>x</button>';</script>
    <body>
      <button id="b2" tabindex="2">Two</button>
      <button id="b1" tabindex="1">One</button>
      <button id="b3">Three</button>
    </body>`;

  const res = evaluateStaticUiStates(html, [
    { id: "no-fake-btn", kind: "disabled", selector: "#fake-disabled" },
    { id: "no-fake-alert", kind: "error_state", expectRoleAlert: true },
    { id: "no-style-text", kind: "empty_state", expectTextContains: "No items found" },
    { id: "tabindex-pass", kind: "keyboard_tab", expectedFocusOrder: ["#b1", "#b2", "#b3"] },
    { id: "tabindex-fail", kind: "keyboard_tab", expectedFocusOrder: ["#b2", "#b1"] },
    { id: "skip-hover", kind: "hover", selector: "#b1", expectClass: "hot" },
    { id: "skip-triggered", kind: "error_state", trigger: { action: "click", selector: "#b1" }, expectRoleAlert: true }
  ]);
  assert.equal(res.passed, 1);
  assert.equal(res.failed, 4);
  assert.equal(res.skipped, 2);
  assert.equal(res.outcomes.find((o) => o.id === "tabindex-pass")?.status, "pass");
  assert.match(res.outcomes.find((o) => o.id === "tabindex-fail")?.failures[0] ?? "", /focus order mismatch/);
  assert.equal(res.outcomes.find((o) => o.id === "skip-hover")?.reason, "Requires Playwright browser runtime");
  assert.equal(res.outcomes.find((o) => o.id === "skip-triggered")?.reason, "Requires Playwright browser runtime");

  // 512 KB adversarial ReDoS HTML check
  const pathological = `<div class="a">`.repeat(1000) + `<script>const x = "${"a".repeat(200_000)}`;
  const t0 = Date.now();
  const perfRes = evaluateStaticUiStates(pathological, [{ kind: "empty_state", expectTextContains: "hello" }]);
  assert.equal(perfRes.failed, 1);
  assert.ok(Date.now() - t0 < 200, "static 512KB scan must complete in linear O(N) time (<200ms)");
});

test("mocked Playwright evaluates all 7 check kinds cleanly and closes browser/context/page handles", async () => {
  const harness = createMockPlaywrightHarness({
    bodyText: "Nothing here yet — add your first task",
    localStorage: { theme: "dark", prefs: "compact-mode-v2" },
    sessionStorage: { draft_step: "step-2" },
    tabOrder: ["#nav-home", "#email", "#save-btn"],
    elements: [
      { tag: "a", id: "nav-home", attrs: { href: "/" }, innerText: "Home" },
      { tag: "button", id: "info-btn", attrs: { "aria-expanded": "false" }, innerText: "Info" },
      { tag: "div", id: "tooltip", style: { display: "none" }, innerText: "Helpful hover hint" },
      { tag: "input", id: "email", attrs: { name: "email" }, style: { outlineStyle: "solid", outlineWidth: "2px", boxShadow: "none" } },
      { tag: "button", id: "save-btn", disabled: true, innerText: "Save" },
      { tag: "button", id: "submit-err", innerText: "Submit" },
      { tag: "div", id: "err-banner", style: { display: "none" }, innerText: "" },
      { tag: "section", id: "empty-box", innerText: "Nothing here yet — add your first task" }
    ],
    onHover: (sel, els) => {
      if (sel === "#info-btn") {
        const btn = els.get("#info-btn");
        const tip = els.get("#tooltip");
        btn?.__classes.add("is-hovered");
        btn?.setAttribute("aria-expanded", "true");
        if (tip) tip.__style.display = "block";
      }
    },
    onClick: (sel, els) => {
      if (sel === "#submit-err") {
        els.get("#email")?.setAttribute("aria-invalid", "true");
        const err = els.get("#err-banner");
        if (err) {
          err.setAttribute("role", "alert");
          err.__style.display = "block";
          err.innerText = "Email is required";
        }
      }
    }
  });

  const checks: UiStateCheck[] = [
    { id: "c-hover", kind: "hover", selector: "#info-btn", expectVisible: "#tooltip", expectClass: "is-hovered", expectAttr: { "aria-expanded": "true" }, expectTextContains: "Helpful hover hint" },
    { id: "c-focus", kind: "focus", selector: "#email", expectFocused: true, expectVisibleFocusRing: true, expectAttr: { name: "email" } },
    { id: "c-tab", kind: "keyboard_tab", expectedFocusOrder: ["#nav-home", "#email", "#save-btn"] },
    { id: "c-disabled", kind: "disabled", selector: "#save-btn", expectDisabled: true },
    { id: "c-empty", kind: "empty_state", selector: "#empty-box", expectTextContains: ["Nothing here yet", "first task"] },
    { id: "c-error", kind: "error_state", trigger: { action: "click", selector: "#submit-err" }, selector: "#err-banner", expectRoleAlert: true, expectAriaInvalid: "#email", expectTextContains: "Email is required" },
    { id: "c-local-eq", kind: "storage", area: "localStorage", key: "theme", expectExists: true, expectEquals: "dark" },
    { id: "c-local-contains", kind: "storage", area: "localStorage", key: "prefs", expectContains: "compact-mode" },
    { id: "c-local-absent", kind: "storage", area: "localStorage", key: "obsolete_key", expectAbsent: true },
    { id: "c-session", kind: "storage", area: "sessionStorage", key: "draft_step", expectEquals: "step-2" }
  ];

  const outcome = await verifyUiStates(
    makeInvariant({ path: "/app", checks, headers: { "x-env": "test" } }),
    { target: "http://127.0.0.1:4173" },
    { playwright: harness.playwright }
  );

  assert.equal(outcome.status, "pass");
  assert.equal(outcome.score, 1);
  assert.deepEqual(outcome.failures, []);
  assert.equal(outcome.metrics?.backend, "playwright");
  assert.equal(outcome.metrics?.passed, 10);
  assert.equal(harness.counts.pageClosed, 1);
  assert.equal(harness.counts.contextClosed, 1);
  assert.equal(harness.counts.browserClosed, 1);
  assert.equal(harness.counts.tabMethod.length, 3);
});

test("mocked Playwright catches focus-ring missing, keyboard Tab trap, page.press fallback, and redacts secret storage values", async () => {
  const rawAuthToken = ["tok", "secret", "9988776655443322"].join("_");
  const expectedAuthToken = ["tok", "expected", "1122334455667788"].join("_");
  const syntheticApiKey = ["sk", "live", "abc123def456ghi789"].join("_");

  const harness = createMockPlaywrightHarness({
    useKeyboard: false, // exercises page.press("body", "Tab") fallback
    tabOrder: ["#trap-btn", "#trap-btn", "#trap-btn"],
    localStorage: {
      auth_token: rawAuthToken,
      session_id: "sess-opaque-val-999",
      user_prefs: `api=${syntheticApiKey}`,
      theme: "light"
    },
    elements: [
      { tag: "button", id: "no-ring-btn", style: { outlineStyle: "none", outlineWidth: "0px", boxShadow: "none" }, innerText: "Click" },
      { tag: "button", id: "trap-btn", innerText: "Trapped" },
      { tag: "button", id: "after-trap", innerText: "Never Reached" }
    ]
  });

  const checks: UiStateCheck[] = [
    { id: "ring-fail", kind: "focus", selector: "#no-ring-btn", expectVisibleFocusRing: true },
    { id: "tab-trap", kind: "keyboard_tab", count: 3, expectedFocusOrder: ["#trap-btn", "#after-trap"] },
    { id: "auth-eq-fail", kind: "storage", area: "localStorage", key: "auth_token", expectEquals: expectedAuthToken },
    { id: "session-absent-fail", kind: "storage", area: "localStorage", key: "session_id", expectAbsent: true },
    { id: "secret-val-fail", kind: "storage", area: "localStorage", key: "user_prefs", expectEquals: "normal" },
    { id: "theme-fail", kind: "storage", area: "localStorage", key: "theme", expectEquals: "dark" }
  ];

  const secretUrlToken = ["secret", "query", "value12345"].join("_");
  const outcome = await verifyUiStates(
    makeInvariant({ path: `/settings?token=${secretUrlToken}`, checks }),
    { target: "http://127.0.0.1:4173" },
    { playwright: harness.playwright }
  );

  assert.equal(outcome.status, "fail");
  assert.equal(outcome.score, 0);
  assert.equal(harness.counts.tabMethod[0], "page.press");
  assert.equal(harness.counts.browserClosed, 1);

  const serialized = JSON.stringify(outcome);
  // CRITICAL SECURITY: raw tokens & secret values MUST NEVER appear in failures, diff, or metrics!
  assert.ok(!serialized.includes(rawAuthToken), "raw localStorage auth_token leaked in outcome!");
  assert.ok(!serialized.includes(expectedAuthToken), "expected localStorage auth_token leaked in outcome!");
  assert.ok(!serialized.includes("sess-opaque-val-999"), "raw session_id value leaked in outcome!");
  assert.ok(!serialized.includes(syntheticApiKey), "secret-shaped storage value leaked in outcome!");
  assert.ok(!serialized.includes(secretUrlToken), "query token leaked in URL/metrics/diff!");

  const joined = (outcome.failures ?? []).join("\n");
  assert.match(joined, /ring-fail.*visible focus ring/);
  assert.match(joined, /tab-trap.*focus trap detected.*#trap-btn/);
  assert.match(joined, /tab-trap.*#after-trap was not reached/);
  assert.match(joined, /auth-eq-fail.*\[REDACTED_STORAGE_VALUE\]/);
  assert.match(joined, /session-absent-fail.*\[REDACTED_STORAGE_VALUE\]/);
  assert.match(joined, /secret-val-fail.*\[REDACTED_STORAGE_VALUE\]/);
  // Non-sensitive storage key still gives clear actual/expected diff
  assert.match(joined, /theme-fail.*"dark".*"light"/);
});

test("cleans up Playwright handles on navigation failure and validates missing target / empty checks", async () => {
  await assert.rejects(
    () => verifyUiStates(makeInvariant({ checks: [{ kind: "disabled", selector: "#a" }] }), { target: "" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );

  const emptyRes = await verifyUiStates(makeInvariant({ checks: [] }), { target: "http://127.0.0.1:4173" }, { playwright: null });
  assert.equal(emptyRes.status, "fail");
  assert.match(emptyRes.failures?.[0] ?? "", /non-empty input\.checks/);

  const harness = createMockPlaywrightHarness({ failGoto: true });
  const navFail = await verifyUiStates(
    makeInvariant({ path: "/broken", checks: [{ kind: "disabled", selector: "#x" }] }),
    { target: "http://127.0.0.1:4173" },
    { playwright: harness.playwright }
  );
  assert.equal(navFail.status, "fail");
  assert.match(navFail.failures?.[0] ?? "", /navigation failed/);
  assert.equal(harness.counts.pageClosed, 1);
  assert.equal(harness.counts.browserClosed, 1);
});

test("supports boxShadow focus ring, fill/press triggers, >100 check capping, mixed static+live skip, and prototype-pollution guards", async () => {
  // Mixed static + browser-only checks without Playwright: evaluates static and skips browser-only cleanly
  const mixedRes = await verifyUiStates(
    makeInvariant({
      path: "/",
      checks: [
        { id: "ok-static", kind: "disabled", selector: "#btn" },
        { id: "skip-hover", kind: "hover", selector: "#btn", expectClass: "hot" }
      ]
    }),
    { target: "http://127.0.0.1:4173" },
    {
      playwright: null,
      fetchRoute: async () => ({ status: 200, title: "T", landmarks: [], html: '<body><button id="btn" disabled>Go</button></body>' })
    }
  );
  assert.equal(mixedRes.status, "pass");
  assert.equal(mixedRes.metrics?.passed, 1);
  assert.equal(mixedRes.metrics?.skipped, 1);

  // >100 checks cap + prototype-pollution id/attr/area safety
  const manyChecks: UiStateCheck[] = Array.from({ length: 115 }, (_, i) => ({
    id: i === 0 ? "__proto__" : `c-${i}`,
    kind: "disabled",
    selector: "#btn"
  }));
  const capRes = evaluateStaticUiStates('<body><button id="btn">Enabled</button></body>', manyChecks);
  assert.equal(capRes.outcomes.length, 100);

  // boxShadow focus ring + fill & press triggers + invalid storage area guard
  const harness = createMockPlaywrightHarness({
    elements: [
      { tag: "input", id: "search", style: { outlineStyle: "none", outlineWidth: "0px", boxShadow: "0 0 0 3px rgb(59, 130, 246)" } },
      { tag: "div", id: "search-err", innerText: "" }
    ],
    onFill: (sel, val, els) => {
      if (sel === "#search" && val === "bad!") els.get("#search")?.setAttribute("aria-invalid", "true");
    },
    onPress: (sel, key, els) => {
      if (sel === "#search" && key === "Enter") {
        const err = els.get("#search-err");
        if (err) { err.setAttribute("role", "alert"); err.innerText = "Invalid search query"; }
      }
    }
  });

  const liveRes = await verifyUiStates(
    makeInvariant({
      path: "/search",
      checks: [
        { id: "box-shadow-ring", kind: "focus", selector: "#search", expectVisibleFocusRing: true },
        { id: "fill-trigger", kind: "error_state", trigger: { action: "fill", selector: "#search", value: "bad!" }, expectAriaInvalid: "#search" },
        { id: "press-trigger", kind: "error_state", trigger: { action: "press", selector: "#search", key: "Enter" }, expectRoleAlert: true, expectTextContains: "Invalid search query" },
        { id: "__proto__", kind: "storage", area: "constructor" as "localStorage", key: "x" }
      ]
    }),
    { target: "http://127.0.0.1:4173" },
    { playwright: harness.playwright }
  );
  assert.equal(liveRes.status, "fail");
  assert.equal(liveRes.metrics?.passed, 3);
  assert.equal(liveRes.metrics?.failed, 1);
  assert.match((liveRes.failures ?? []).join("\n"), /invalid storage area/);
  assert.equal(Object.prototype.hasOwnProperty.call(liveRes.diff?.checks ?? {}, "__proto__"), false);

  // Cross-origin / file:// URL containment rejection
  const crossOrigin = await verifyUiStates(
    makeInvariant({ path: "https://evil.test/login", checks: [{ kind: "disabled", selector: "#btn" }] }),
    { target: "http://127.0.0.1:4173" },
    { playwright: null }
  );
  assert.equal(crossOrigin.status, "fail");
  assert.match((crossOrigin.failures ?? []).join("\n"), /different origin|invalid web_ui_states URL/i);
});

test("web_ui_states P0 regression: bare Node subprocess settles hanging browser.close() cleanly instead of exiting early", async () => {
  const modUrl = pathToFileURL(path.resolve(process.cwd(), "dist", "oracles", "ui-states.js")).href;
  const script = `
    import { verifyUiStates } from ${JSON.stringify(modUrl)};
    const mockPw = {
      chromium: {
        async launch() {
          return {
            async newPage() {
              return {
                async goto() { return { status: () => 200 }; },
                async content() { return "<html><body><button id='btn' disabled>Go</button></body></html>"; },
                async $eval() { return null; },
                async $$eval() { return []; },
                async screenshot() { return Buffer.alloc(0); },
                async hover() {},
                async focus() {},
                async fill() {},
                async click() {},
                async press() {},
                async evaluate() { return { found: true, classes: [], attrs: {}, disabled: true, isFocused: false, hasFocusRing: false, visOk: true, hasRoleAlert: false, invFound: false, invTrue: false, text: "Go" }; },
                close() { return new Promise(() => {}); }
              };
            },
            close() { return new Promise(() => {}); }
          };
        }
      }
    };
    const out = await verifyUiStates(
      {
        id: "inv-hang-close",
        domain: "web",
        type: "web_ui_states",
        severity: "hard",
        description: "hanging close test",
        tags: [],
        input: { path: "/", checks: [{ id: "d1", kind: "disabled", selector: "#btn", expectDisabled: true }] },
        expected: {},
        tolerance: {}
      },
      { target: "http://127.0.0.1:4173" },
      { playwright: mockPw }
    );
    console.log(JSON.stringify({ status: out.status }));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 25_000
  });
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0, `subprocess exited early before settleQuietly resolved: stdout=${JSON.stringify(res.stdout)}`);
  const parsed = JSON.parse(lines[lines.length - 1]) as { status: string };
  assert.equal(parsed.status, "pass");
});

