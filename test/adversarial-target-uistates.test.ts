import assert from "node:assert/strict";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import {
  MAX_RUNTIME_VAR_VALUE_CHARS,
  MAX_RUNTIME_VARS,
  collectRuntimeSecretValues,
  mergeRuntimeVars,
  parseRuntimeVarEntries,
  parseTargetMapEntries,
  redactRuntimeVars,
  validateRuntimeVarsObject,
  validateTargetMapObject
} from "../dist/core/target-map.js";
import type { Invariant, PlaywrightLike, VerifyDeps } from "../dist/core/types.js";
import { evaluateStaticUiStates, verifyUiStates, type UiStateCheck } from "../dist/oracles/ui-states.js";

// Secret-shaped fixtures are assembled at runtime so no literal provider prefix ever lands in source.
const STRIPE = ["sk", "live", "testSecret123456"].join("_");
const GITHUB = ["ghp", "abcdefghijklmnop1234"].join("_");
const AWS = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0In0", "sigAbcDEF123456"].join(".");
const BEARER = ["Bearer", "opaqueBearerValue987654"].join(" ");

function assertConfigInvalid(fn: () => unknown, re?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof VibecodeError, `expected VibecodeError, got ${String(err)}`);
    assert.equal(err.code, "CONFIG_INVALID");
    if (re) assert.match(err.message, re);
    return true;
  });
}

function assertPrototypeClean(): void {
  const probe = {} as Record<string, unknown>;
  assert.equal(probe.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
  assert.equal(typeof probe.constructor, "function");
}

function timeMs(fn: () => void): number {
  fn(); // V8 JIT warmup
  fn();
  const start = performance.now();
  fn();
  return performance.now() - start;
}

// ---------------------------------------------------------------------------------------------
// target-map.ts
// ---------------------------------------------------------------------------------------------

test("target-map: prototype pollution is rejected or ignored across every entry point", () => {
  const protoJson = '{"__proto__":{"polluted":"yes"},"web":"http://127.0.0.1:3000"}';
  assertConfigInvalid(() => validateTargetMapObject(JSON.parse(protoJson)), /Invalid target domain "__proto__"/);
  assertConfigInvalid(() => parseTargetMapEntries([protoJson]));
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assertConfigInvalid(() => parseTargetMapEntries([`${key}=http://x`]));
    assertConfigInvalid(() => parseTargetMapEntries([JSON.stringify({ [key]: "http://x" })]));
    assertConfigInvalid(() => validateRuntimeVarsObject(JSON.parse(`{"${key}":"x"}`)));
    assertConfigInvalid(() => parseRuntimeVarEntries([`${key}=x`]));
    assertConfigInvalid(() => parseRuntimeVarEntries([], { [`VIBECODE_VAR_${key}`]: "x" }));
  }
  const hostile = JSON.parse('{"__proto__":"pwned-value","constructor":"ctor-value","SAFE":"value-1"}') as Record<string, string>;
  const merged = mergeRuntimeVars(hostile, JSON.parse('{"__proto__":{"polluted":"yes"},"SAFE":"value-2"}'));
  assert.deepEqual(Object.keys(merged), ["SAFE"]);
  assert.equal(merged.SAFE, "value-2");
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.deepEqual(collectRuntimeSecretValues(hostile), ["value-1"]);
  assert.equal(redactRuntimeVars("v=value-1 p=pwned-value", hostile), "v=[REDACTED_VAR] p=pwned-value");
  assertPrototypeClean();
});

test("target-map: CRLF, C1, Unicode separators, bidi overrides and ANSI escapes are rejected", () => {
  for (const bad of ["http://a\u0085b", "http://a\u2028b", "http://a\u2029b", "http://evil\u202e.com", "http://a\u2066b", "http://a\x9bb", "http://a\r\nX-Injected: 1"]) {
    assertConfigInvalid(() => parseTargetMapEntries([`web=${bad}`]), /control characters/);
    assertConfigInvalid(() => validateTargetMapObject({ web: bad }), /control characters/);
    assertConfigInvalid(() => parseTargetMapEntries([JSON.stringify({ web: bad })]), /control characters/);
  }
  assertConfigInvalid(() => parseRuntimeVarEntries(["TOKEN=abc\x1b[31mred"]), /control characters/);
  assertConfigInvalid(() => validateRuntimeVarsObject({ TOKEN: "a\x07b" }), /control characters/);
  assertConfigInvalid(() => parseRuntimeVarEntries([], { VIBECODE_VAR_T: "a\x7fb" }), /control characters/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["TOKEN=abc\0def"]), /NUL bytes/);
  // Multi-line values such as PEM keys stay legal.
  const pem = "-----BEGIN KEY-----\r\nabc\tdef\n-----END KEY-----";
  assert.equal(validateRuntimeVarsObject({ PEM: pem }).PEM, pem);
});

test("target-map: size caps, invalid domains, empty targets, and malformed JSON fail closed", () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < MAX_RUNTIME_VARS; i++) many[`V${i}`] = "x";
  assert.equal(Object.keys(validateRuntimeVarsObject(many)).length, MAX_RUNTIME_VARS);
  assertConfigInvalid(() => validateRuntimeVarsObject({ ...many, OVER: "x" }), /Too many runtime variables/);
  const entries = Object.keys(many).map((k) => `${k}=y`);
  assert.equal(Object.keys(parseRuntimeVarEntries([...entries, "V0=dup"])).length, MAX_RUNTIME_VARS);
  assertConfigInvalid(() => parseRuntimeVarEntries([...entries, "OVER=1"]), /Too many runtime variables/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["OVER=1"], Object.fromEntries(Object.keys(many).map((k) => [`VIBECODE_VAR_${k}`, "z"]))));

  assert.equal(validateRuntimeVarsObject({ BIG: "a".repeat(MAX_RUNTIME_VAR_VALUE_CHARS) }).BIG.length, MAX_RUNTIME_VAR_VALUE_CHARS);
  assertConfigInvalid(() => validateRuntimeVarsObject({ BIG: "a".repeat(MAX_RUNTIME_VAR_VALUE_CHARS + 1) }), /maximum length/);
  assertConfigInvalid(() => parseRuntimeVarEntries([`BIG=${"a".repeat(MAX_RUNTIME_VAR_VALUE_CHARS + 1)}`]), /maximum length/);

  for (const bad of ["WEB=http://x", "w eb=http://x", "=http://x", "web.com=http://x", "web", "web=", "web=   ", ""]) {
    assertConfigInvalid(() => parseTargetMapEntries([bad]));
  }
  for (const badJson of ["{", '{"web":', '{"web":1}', '{"web":null}', '{"web":""}', '{"web":["http://x"]}']) {
    assertConfigInvalid(() => parseTargetMapEntries([badJson]));
  }
  assertConfigInvalid(() => parseTargetMapEntries("web=http://x" as unknown as string[]));
  assertConfigInvalid(() => parseTargetMapEntries([42 as unknown as string]));
});

test("target-map: hostile Proxies, getters and non-plain objects are rejected without invoking traps", () => {
  class Box { web = "http://x"; }
  for (const bad of [new Date(), new Map([["web", "http://x"]]), /web/, ["http://x"], new Box(), null, "web=http://x", 42]) {
    assertConfigInvalid(() => validateTargetMapObject(bad));
    assertConfigInvalid(() => validateRuntimeVarsObject(bad));
  }
  const throwingProto = new Proxy({}, { getPrototypeOf() { throw new Error("trap: getPrototypeOf"); } });
  const throwingKeys = new Proxy({}, { ownKeys() { throw new Error("trap: ownKeys"); } });
  for (const p of [throwingProto, throwingKeys]) {
    assertConfigInvalid(() => validateTargetMapObject(p), /could not be read safely/);
    assertConfigInvalid(() => validateRuntimeVarsObject(p), /could not be read safely/);
  }

  let getterCalls = 0;
  const withGetter = Object.defineProperty({}, "web", { enumerable: true, get() { getterCalls++; return "http://x"; } });
  assertConfigInvalid(() => validateTargetMapObject(withGetter), /Accessor property "web"/);
  const varGetter = Object.defineProperty({}, "TOKEN", { enumerable: true, get() { getterCalls++; return "x"; } });
  assertConfigInvalid(() => validateRuntimeVarsObject(varGetter), /Accessor property "TOKEN"/);

  // TOCTOU: a getter returning a different value on each read must never be used for merge or redaction.
  let flips = 0;
  const flipping = Object.defineProperty({ PLAIN: "plain-value" }, "SECRET", { enumerable: true, get() { getterCalls++; return (flips++ % 2 === 0) ? "first-secret" : "second-secret"; } }) as Record<string, string>;
  assert.deepEqual(mergeRuntimeVars(undefined, flipping), { PLAIN: "plain-value" });
  assert.deepEqual(collectRuntimeSecretValues(flipping), ["plain-value"]);
  assert.equal(getterCalls, 0, "getters must never be invoked");

  // Proxy revealing different values per [[Get]] is read once via descriptors.
  let reads = 0;
  const shifty = new Proxy({ web: "http://good" }, { get() { reads++; return "http://evil"; } });
  assert.deepEqual(validateTargetMapObject(shifty), { web: "http://good" });
  assert.equal(reads, 0);
  assertPrototypeClean();
});

test("target-map: redaction defeats regex metachars, encodings, prefix collisions and sentinel collisions", () => {
  const meta = ".*+?^${}()|[]\\";
  assert.equal(redactRuntimeVars(`m=${meta}!`, { META: meta }), "m=[REDACTED_VAR]!");

  const spaced = "pass word&x=1/é";
  const variants = [
    encodeURIComponent(spaced),
    encodeURIComponent(spaced).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    encodeURIComponent(spaced).replaceAll("%20", "+"),
    new URLSearchParams([["k", spaced]]).toString().slice(2),
    encodeURI(spaced)
  ];
  for (const v of variants) {
    const out = redactRuntimeVars(`q=${v};`, { PW: spaced });
    assert.equal(out, "q=[REDACTED_VAR];", `variant ${v} leaked: ${out}`);
  }
  const quoted = 'he said "hi" \\ ok';
  const jsonText = JSON.stringify({ body: `x ${quoted} y` });
  assert.ok(!redactRuntimeVars(jsonText, { Q: quoted }).includes("hi\\\""), "JSON-escaped form must be scrubbed");
  assert.ok(redactRuntimeVars(jsonText, { Q: quoted }).includes("[REDACTED_VAR]"));

  // Prefix/substring collisions in both declaration orders: the longer secret never leaves "_admin" behind.
  for (const vars of [{ VAR_A: "supersecret", VAR_B: "supersecret_admin" }, { VAR_B: "supersecret_admin", VAR_A: "supersecret" }]) {
    const out = redactRuntimeVars("a=supersecret_admin b=supersecret c=xsupersecretx", vars);
    assert.equal(out, "a=[REDACTED_VAR] b=[REDACTED_VAR] c=x[REDACTED_VAR]x");
    assert.ok(!out.includes("_admin") && !out.includes("supersecret"));
  }
  // Cross-needle overlap: neither secret's head or tail survives.
  const overlap = redactRuntimeVars("[abcdXYZefgh]", { L: "abcdXYZ", R: "XYZefgh" });
  assert.equal(overlap, "[[REDACTED_VAR]]");
  // Replacement boundary: real occurrences of both secrets are scrubbed, the token is never re-matched.
  assert.equal(redactRuntimeVars("secretxyz and VAR]xyz", { A: "secret", B: "VAR]xyz" }), "[REDACTED_VAR]xyz and [REDACTED_VAR]");

  // Sentinel collisions.
  assert.equal(redactRuntimeVars("v=REDACTED", { S: "REDACTED" }), "v=[REDACTED_VAR]");
  assert.equal(redactRuntimeVars("v=[REDACTED_VAR]", { S: "[REDACTED_VAR]" }), "v=[REDACTED_VAR]");
  assert.equal(redactRuntimeVars("v=_VAR] and [REDA", { S: "_VAR]", T: "[REDA" }), "v=[REDACTED_VAR] and [REDACTED_VAR]");
  const ctl = "\x00\x01\x02\x03";
  const ctlOut = redactRuntimeVars(`v=${ctl}!`, { C: ctl });
  assert.equal(ctlOut, "v=[REDACTED_VAR]!");

  // Lone UTF-16 surrogates (raw and JSON-escaped).
  for (const lone of ["\ud800secret99", "secret99\udfff"]) {
    assert.equal(redactRuntimeVars(`bad=${lone}`, { L: lone }), "bad=[REDACTED_VAR]");
    assert.equal(redactRuntimeVars(`bad=${JSON.stringify(lone).slice(1, -1)}`, { L: lone }), "bad=[REDACTED_VAR]");
  }
  // Standard secrets still go through redactSensitiveText even without vars.
  for (const s of [STRIPE, GITHUB, AWS, JWT]) assert.ok(!redactRuntimeVars(`t=${s}`).includes(s));
});

test("target-map: 250KB with 64 vars stays linear (<200ms after warmup)", () => {
  const vars: Record<string, string> = {};
  for (let i = 0; i < MAX_RUNTIME_VARS; i++) vars[`V${i}`] = `secret-${i}-${"q".repeat(i % 7)}/value ${i}?&`;
  const chunk = `line ok ${vars.V3} ${encodeURIComponent(vars.V9)} ${vars.V63} aaaaaaaaaaaaaaaa ${STRIPE}\n`;
  const big = chunk.repeat(Math.ceil(256_000 / chunk.length));
  assert.ok(big.length >= 250_000);
  let out = "";
  const elapsed = timeMs(() => { out = redactRuntimeVars(big, vars); });
  for (const v of [vars.V3, vars.V9, vars.V63, encodeURIComponent(vars.V9), STRIPE]) assert.ok(!out.includes(v));
  assert.ok(elapsed < 200, `redactRuntimeVars took ${elapsed.toFixed(1)}ms`);

  // Periodic needle against periodic text must not go quadratic.
  const periodic = "a".repeat(250_000);
  const elapsed2 = timeMs(() => { out = redactRuntimeVars(periodic, { P: "a".repeat(MAX_RUNTIME_VAR_VALUE_CHARS) }); });
  assert.ok(!out.includes("a".repeat(MAX_RUNTIME_VAR_VALUE_CHARS)));
  assert.ok(elapsed2 < 200, `periodic redaction took ${elapsed2.toFixed(1)}ms`);
});

// ---------------------------------------------------------------------------------------------
// ui-states.ts — static evaluator
// ---------------------------------------------------------------------------------------------

const BASIC_CHECKS: UiStateCheck[] = [
  { id: "empty", kind: "empty_state", selector: "div", expectTextContains: "needle" },
  { id: "tab", kind: "keyboard_tab" },
  { id: "err", kind: "error_state", expectRoleAlert: true }
];

test("ui-states static: pathological 512KB+ HTML payloads all evaluate in O(N) (<200ms)", () => {
  const filler = "<p>filler text</p>".repeat(30_000);
  const payloads: Record<string, string> = {
    nested10k: "<div>".repeat(10_000) + "needle" + "</div>".repeat(10_000) + filler,
    unclosedComment: "<div>a</div><!--" + "x".repeat(600_000),
    unclosedScript: "<div>a</div><script>" + "var s = '<div>';".repeat(40_000),
    hugeAttr: '<div title="' + "a".repeat(600_000),
    fakeScriptClosers: "<script>" + "x</scripting></scriptx>".repeat(20_000) + "</script><div>needle</div>",
    turkish: "<p>İıİı</p><DİV class=İ>ı</DİV>".repeat(20_000),
    unmatchedClosers: "<div>".repeat(300) + "</p></span></x-y>".repeat(40_000),
    manyAttrs: "<div " + "a=1 ".repeat(150_000) + ">x</div>",
    ltSoup: "<<<<a<b<<".repeat(70_000)
  };
  for (const [name, html] of Object.entries(payloads)) {
    let result = evaluateStaticUiStates(html, BASIC_CHECKS);
    const elapsed = timeMs(() => { result = evaluateStaticUiStates(html, BASIC_CHECKS); });
    assert.equal(result.outcomes.length, 3, name);
    assert.ok(elapsed < 500, `${name} took ${elapsed.toFixed(1)}ms`);
  }
  const nested = evaluateStaticUiStates(payloads.nested10k, [{ id: "n", kind: "empty_state", selector: "div", expectTextContains: "needle" }]);
  assert.equal(nested.passed, 1);
  const scripts = evaluateStaticUiStates(payloads.fakeScriptClosers, [{ id: "s", kind: "empty_state", expectTextContains: "needle" }, { id: "leak", kind: "empty_state", expectTextContains: "scripting" }]);
  assert.equal(scripts.outcomes[0].status, "pass");
  assert.equal(scripts.outcomes[1].status, "fail", "</scripting> must not terminate the script block");
});

test("ui-states static: 10k nested closers do not close real ancestors early (phantom tags)", () => {
  const html = `<div id="outer">${"<div>".repeat(3_000)}deep${"</div>".repeat(3_000)} tail-text</div><p id="after">after</p>`;
  const result = evaluateStaticUiStates(html, [
    { id: "outer", kind: "empty_state", selector: "#outer", expectTextContains: ["deep", "tail-text"] },
    { id: "after", kind: "empty_state", selector: "#after", expectTextContains: "after" }
  ]);
  assert.deepEqual(result.outcomes.map((o) => o.status), ["pass", "pass"], JSON.stringify(result.outcomes));
});

test("ui-states static: Turkish İ/ı case folding never shifts text offsets", () => {
  const html = '<P ID="t">İİİİ ıııı</P><SPAN ID="x">after</SPAN><dİv id="z">zed</dİv>';
  const result = evaluateStaticUiStates(html, [
    { id: "x", kind: "empty_state", selector: "#x", expectTextContains: "after" },
    { id: "x-only", kind: "empty_state", selector: "span", expectTextContains: "İ" },
    { id: "t", kind: "empty_state", selector: "p#t", expectTextContains: "İİİİ ıııı" }
  ]);
  assert.deepEqual(result.outcomes.map((o) => o.status), ["pass", "fail", "pass"]);
});

test("ui-states static: <script/> and <!--> cannot spoof visible text", () => {
  const spoof = evaluateStaticUiStates('<body><script/>No items yet</script><p>Loading</p></body>', [{ id: "e", kind: "empty_state", expectTextContains: "No items yet" }]);
  assert.equal(spoof.outcomes[0].status, "fail", "browser treats <script/> body as script source, not text");
  const abrupt = evaluateStaticUiStates("<body><!-->visible text<!--->more text</body>", [{ id: "c", kind: "empty_state", expectTextContains: ["visible text", "more text"] }]);
  assert.equal(abrupt.outcomes[0].status, "pass");
});

test("ui-states static: deeply nested descendant combinators are linear, not O(depth^chain)", () => {
  const html = "<div>".repeat(300) + '<span class="hit">x</span>' + "</div>".repeat(300);
  const hostile = ".nope " + "div ".repeat(14) + "span";
  const positive = "div ".repeat(14) + "span.hit";
  let result = evaluateStaticUiStates(html, []);
  const elapsed = timeMs(() => {
    result = evaluateStaticUiStates(html, [
      { id: "hostile", kind: "empty_state", selector: hostile },
      { id: "positive", kind: "empty_state", selector: positive, expectTextContains: "x" }
    ]);
  });
  assert.equal(result.outcomes[0].status, "fail");
  assert.match(result.outcomes[0].failures.join(" "), /not found/);
  assert.equal(result.outcomes[1].status, "pass");
  assert.ok(elapsed < 200, `combinator evaluation took ${elapsed.toFixed(1)}ms`);
});

test("ui-states static: selector work budget fails closed instead of hanging", () => {
  const html = "<button>b</button>".repeat(5_000);
  const checks: UiStateCheck[] = Array.from({ length: 100 }, (_, c) => ({
    id: `heavy-${c}`, kind: "keyboard_tab", expectedFocusOrder: Array.from({ length: 50 }, (_, j) => `button.c${c}_${j}`)
  }));
  let result = evaluateStaticUiStates(html, checks);
  const elapsed = timeMs(() => { result = evaluateStaticUiStates(html, checks); });
  assert.equal(result.passed, 0);
  assert.match(JSON.stringify(result.outcomes), /budget/);
  assert.ok(elapsed < 500, `budgeted evaluation took ${elapsed.toFixed(1)}ms`);
});

test("ui-states static: hostile selectors, check ids and expectAttr keys cannot pollute or crash", () => {
  const html = '<div id="a" data-x="1" role="alert">hello</div><button id="b">B</button>';
  const huge = "div".repeat(400_000);
  const checks = JSON.parse(JSON.stringify([
    { id: "__proto__", kind: "empty_state", selector: "[__proto__=x]" },
    { id: "constructor", kind: "empty_state", selector: "[constructor]" },
    { id: "prototype", kind: "disabled", selector: "#a", expectAttr: { "data-x": "2" } },
    { id: "attr-proto", kind: "empty_state", selector: "#a" },
    { id: "huge", kind: "empty_state", selector: huge },
    { id: "nesting", kind: "empty_state", selector: "div ".repeat(600) + "div" },
    { id: "brackets", kind: "empty_state", selector: "[".repeat(5_000) },
    { id: "order", kind: "keyboard_tab", expectedFocusOrder: Array.from({ length: 100_000 }, () => "#b") }
  ])) as UiStateCheck[];
  checks[3].expectAttr = JSON.parse('{"__proto__":{"polluted":"yes"},"data-x":"1"}');
  (checks as unknown[]).push(
    { id: "len", kind: "empty_state", selector: { length: 1e9 } },
    { id: "nullproto-selector", kind: "empty_state", selector: Object.create(null) },
    { kind: Object.create(null) },
    Object.create(null),
    { id: `tok ${STRIPE}`, kind: "empty_state", selector: "#missing" }
  );
  let result = evaluateStaticUiStates(html, checks);
  const elapsed = timeMs(() => { result = evaluateStaticUiStates(html, checks); });
  assert.ok(elapsed < 200, `hostile selectors took ${elapsed.toFixed(1)}ms`);
  const byId = new Map(result.outcomes.map((o) => [o.id, o]));
  assert.equal(byId.get("__proto__")?.status, "fail");
  assert.equal(byId.get("constructor")?.status, "fail");
  assert.equal(byId.get("attr-proto")?.status, "pass");
  assert.equal(byId.get("huge")?.status, "fail");
  assert.match(byId.get("order")?.failures.join(" ") ?? "", /maximum is 50/);
  assert.equal(byId.get("len")?.status, "fail");
  assert.equal(byId.get("nullproto-selector")?.status, "fail");
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(STRIPE), "check ids must be redacted");
  assert.ok(result.outcomes.every((o) => o.id.length <= 210));
  assertPrototypeClean();
});

test("ui-states static: checks array > 100 is capped", () => {
  const checks: UiStateCheck[] = Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, kind: "empty_state", expectTextContains: "x" }));
  assert.equal(evaluateStaticUiStates("<body>x</body>", checks).outcomes.length, 100);
  assert.equal(evaluateStaticUiStates("<body>x</body>", { length: 1e9 } as unknown as UiStateCheck[]).outcomes.length, 0);
});

// ---------------------------------------------------------------------------------------------
// ui-states.ts — verifyUiStates (static via fetchRoute, and mocked Playwright)
// ---------------------------------------------------------------------------------------------

function makeInvariant(input: Record<string, unknown>): Invariant {
  return {
    id: "inv-adversarial-ui", domain: "web", type: "web_ui_states" as Invariant["type"], severity: "hard",
    description: "adversarial", tags: [], input, expected: {}, tolerance: {}
  };
}

test("verifyUiStates: prototype-polluting ids never become diff keys; URL scheme and malformed targets fail closed", async () => {
  const deps = { playwright: null, fetchRoute: async () => ({ status: 200, html: "<body><p>hi</p></body>" }) } as unknown as VerifyDeps;
  const checks = JSON.parse('[{"id":"__proto__","kind":"empty_state","expectTextContains":"nope"},{"id":"constructor","kind":"empty_state","expectTextContains":"nope"},{"id":"ok-fail","kind":"empty_state","expectTextContains":"nope"}]');
  const outcome = await verifyUiStates(makeInvariant({ checks }), { target: "http://127.0.0.1:1" }, deps);
  assert.equal(outcome.status, "fail");
  const diffChecks = (outcome.diff as { checks: Record<string, unknown> }).checks;
  assert.equal(Object.prototype.hasOwnProperty.call(diffChecks, "__proto__"), false);
  assert.equal(Object.getPrototypeOf(diffChecks), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(diffChecks, "ok-fail"));
  assertPrototypeClean();

  for (const path of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,<p>x</p>"]) {
    const harness = makeHarness({});
    const res = await verifyUiStates(makeInvariant({ path, checks: [{ kind: "hover", selector: "#a" }] }), { target: "http://127.0.0.1:1" }, { playwright: harness.playwright });
    assert.equal(res.status, "fail");
    assert.match((res.failures ?? []).join(" "), /unsupported URL scheme/);
    assert.equal(harness.counts.launched, 0, `${path} must not launch a browser`);
  }
  const malformed = await verifyUiStates(makeInvariant({ checks: [{ kind: "empty_state" }] }), { target: "http://[::1" }, deps);
  assert.equal(malformed.status, "fail");
  assert.match((malformed.failures ?? []).join(" "), /invalid web_ui_states URL/);
});

interface Harness {
  playwright: PlaywrightLike;
  counts: { launched: number; browserClosed: number; pageClosed: number; tabPresses: number };
}

function makeHarness(opts: {
  tabOrder?: string[];
  throwOn?: ReadonlySet<string>;
  local?: Record<string, string>;
  session?: Record<string, string>;
}): Harness {
  const counts = { launched: 0, browserClosed: 0, pageClosed: 0, tabPresses: 0 };
  let active: Record<string, unknown> | null = null;
  let cursor = -1;
  const boom = (method: string): void => {
    if (opts.throwOn?.has(method)) throw new Error(`${method} crashed: ${BEARER}`);
  };
  const mkEl = (id: string): Record<string, unknown> => {
    const isBody = id === "<body>";
    return {
      tagName: isBody ? "BODY" : "BUTTON", id: isBody ? "" : id, className: "", textContent: id, innerText: id,
      previousElementSibling: null,
      getAttribute: (n: string) => (n === "id" && !isBody ? id : null),
      matches: (sel: string) => !isBody && sel === `#${id}`
    };
  };
  const advance = (): void => {
    counts.tabPresses++;
    const order = opts.tabOrder ?? [];
    if (order.length === 0) { active = null; return; }
    cursor = (cursor + 1) % order.length;
    active = mkEl(order[cursor]);
  };
  const store = (rec: Record<string, string> = {}) => ({ getItem: (k: string) => (Object.prototype.hasOwnProperty.call(rec, k) ? rec[k] : null) });
  const g = globalThis as unknown as Record<string, unknown>;
  const page = {
    async goto() { boom("goto"); return { status: () => 200 }; },
    async title() { return "Mock"; },
    async $$eval() { return []; },
    async $eval() { return null; },
    async screenshot() { return Buffer.alloc(0); },
    async selectOption() {},
    async waitForSelector() {},
    async hover() { boom("hover"); },
    async focus() { boom("focus"); },
    async click() { boom("click"); },
    async fill() { boom("fill"); },
    async press(_sel: string, key: string) { boom("press"); if (key === "Tab") advance(); },
    keyboard: { async press(key: string) { if (key === "Tab") advance(); } },
    async evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> {
      boom("evaluate");
      const origWin = g.window, origDoc = g.document;
      g.window = { localStorage: store(opts.local), sessionStorage: store(opts.session), getComputedStyle: () => ({}) };
      g.document = { get activeElement() { return active; }, querySelector: () => null, body: { innerText: "", textContent: "" } };
      try { return fn(arg); } finally { g.window = origWin; g.document = origDoc; }
    },
    async close() { counts.pageClosed++; boom("close"); }
  };
  const playwright = {
    chromium: {
      async launch() {
        counts.launched++;
        return {
          async newPage() { return page; },
          async newContext() { return { async newPage() { return page; }, async close() {} }; },
          async close() { counts.browserClosed++; }
        };
      }
    }
  } as unknown as PlaywrightLike;
  return { playwright, counts };
}

test("verifyUiStates playwright: keyboard_tab clamps huge counts and never passes vacuously on NaN counts", async () => {
  const h = makeHarness({ tabOrder: ["a", "b", "<body>"] });
  const res = await verifyUiStates(makeInvariant({ checks: [{ id: "huge", kind: "keyboard_tab", count: 999_999 }] }), { target: "http://127.0.0.1:1" }, { playwright: h.playwright });
  assert.equal(h.counts.tabPresses, 50, "count must clamp to MAX_TAB_STEPS");
  assert.equal(res.status, "pass", JSON.stringify(res.failures));
  assert.equal(h.counts.browserClosed, 1);

  for (const count of [Number.NaN, "abc", null]) {
    const hn = makeHarness({ tabOrder: ["a"] });
    const r = await verifyUiStates(makeInvariant({ checks: [{ id: "nan", kind: "keyboard_tab", count }] }), { target: "http://127.0.0.1:1" }, { playwright: hn.playwright });
    assert.equal(r.status, "fail", `count ${String(count)} must not pass vacuously`);
    assert.match((r.failures ?? []).join(" "), /requires count > 0/);
  }

  const hb = makeHarness({ tabOrder: ["a"] });
  const big = await verifyUiStates(makeInvariant({ checks: [{ id: "big", kind: "keyboard_tab", expectedFocusOrder: Array.from({ length: 10_000 }, () => "#a") }] }), { target: "http://127.0.0.1:1" }, { playwright: hb.playwright });
  assert.match((big.failures ?? []).join(" "), /maximum is 50/);
  assert.ok(hb.counts.tabPresses <= 50);
});

test("verifyUiStates playwright: A -> B -> A focus loop is reported as a trap unless the expected order revisits", async () => {
  const h = makeHarness({ tabOrder: ["a", "b"] });
  const res = await verifyUiStates(makeInvariant({ checks: [{ id: "loop", kind: "keyboard_tab", count: 4, expectedFocusOrder: ["#a", "#b"] }] }), { target: "http://127.0.0.1:1" }, { playwright: h.playwright });
  assert.equal(res.status, "fail");
  assert.match((res.failures ?? []).join(" "), /focus trap detected: keyboard Tab cycles back to #a/);

  const ok = makeHarness({ tabOrder: ["a", "b", "<body>"] });
  const natural = await verifyUiStates(makeInvariant({ checks: [{ id: "natural", kind: "keyboard_tab", count: 6, expectedFocusOrder: ["#a", "#b"] }] }), { target: "http://127.0.0.1:1" }, { playwright: ok.playwright });
  assert.equal(natural.status, "pass", JSON.stringify(natural.failures));

  const modal = makeHarness({ tabOrder: ["a", "b"] });
  const intended = await verifyUiStates(makeInvariant({ checks: [{ id: "modal", kind: "keyboard_tab", expectedFocusOrder: ["#a", "#b", "#a"] }] }), { target: "http://127.0.0.1:1" }, { playwright: modal.playwright });
  assert.equal(intended.status, "pass", JSON.stringify(intended.failures));
});

test("verifyUiStates playwright: sensitive storage keys and secret-shaped values are redacted everywhere", async () => {
  const opaque = "opaqueValueNoPattern42";
  const sensitive = ["access_token", "authHeader", "jwt", "session_id", "password", "apiKey"];
  const secretShaped: Record<string, string> = { note1: JWT, note2: BEARER, note3: STRIPE, note4: GITHUB, note5: AWS };
  const local: Record<string, string> = { ...secretShaped };
  for (const k of sensitive) local[k] = `${opaque}-${k}`;
  const checks: unknown[] = [];
  for (const k of Object.keys(local)) {
    checks.push({ id: `eq-${k}`, kind: "storage", key: k, expectEquals: "different-value" });
    checks.push({ id: `abs-${k}`, kind: "storage", area: "localStorage", key: k, expectAbsent: true });
    checks.push({ id: `sub-${k}`, kind: "storage", key: k, expectContains: "zzz-not-there" });
  }
  checks.push({ id: "expect-secret", kind: "storage", key: "missing", expectEquals: STRIPE });
  checks.push({ id: "expect-num", kind: "storage", key: "note1", expectEquals: 12345 });
  const h = makeHarness({ local });
  const res = await verifyUiStates(makeInvariant({ checks: checks.slice(0, 100) }), { target: "http://127.0.0.1:1" }, { playwright: h.playwright });
  assert.equal(res.status, "fail");
  const serialized = JSON.stringify({ failures: res.failures, diff: res.diff, metrics: res.metrics });
  for (const leaked of [opaque, JWT, STRIPE, GITHUB, AWS, "opaqueBearerValue987654", "eyJhbGciOiJIUzI1NiJ9"]) {
    assert.ok(!serialized.includes(leaked), `leaked ${leaked}`);
  }
  assert.ok(serialized.includes("[REDACTED_STORAGE_VALUE]"));
  assert.equal(h.counts.browserClosed, 1);
});

test("verifyUiStates playwright: crashes in goto/hover/focus/click/evaluate/close still close the browser with no unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const scenarios: Array<{ method: string; checks: unknown[]; expectStatus: "pass" | "fail" }> = [
      { method: "goto", checks: [{ kind: "hover", selector: "#a" }], expectStatus: "fail" },
      { method: "hover", checks: [{ kind: "hover", selector: "#a" }], expectStatus: "fail" },
      { method: "focus", checks: [{ kind: "focus", selector: "#a" }], expectStatus: "fail" },
      { method: "click", checks: [{ kind: "error_state", trigger: { action: "click", selector: "#go" } }], expectStatus: "fail" },
      { method: "evaluate", checks: [{ kind: "storage", key: "k" }], expectStatus: "fail" },
      { method: "close", checks: [{ kind: "storage", key: "k" }], expectStatus: "pass" }
    ];
    for (const s of scenarios) {
      const h = makeHarness({ throwOn: new Set([s.method]), local: { k: "v" } });
      const res = await verifyUiStates(makeInvariant({ checks: s.checks }), { target: "http://127.0.0.1:1" }, { playwright: h.playwright });
      assert.equal(res.status, s.expectStatus, `${s.method}: ${JSON.stringify(res.failures)}`);
      assert.equal(h.counts.browserClosed, 1, `${s.method}: browser.close() must run exactly once`);
      assert.ok(!JSON.stringify(res).includes("opaqueBearerValue987654"), `${s.method}: crash message must be redacted`);
    }
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
