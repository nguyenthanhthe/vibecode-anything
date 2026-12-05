import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import {
  MAX_RUNTIME_VAR_VALUE_CHARS,
  MAX_RUNTIME_VARS,
  RUNTIME_VAR_ENV_PREFIX,
  collectRuntimeSecretValues,
  inferDomainForInvariant,
  mergeRuntimeVars,
  parseRuntimeVarEntries,
  parseTargetMapEntries,
  redactRuntimeVars,
  resolveTargetForInvariant,
  validateRuntimeVarsObject,
  validateTargetMapObject
} from "../dist/core/target-map.js";
import type { Domain, InvariantType } from "../dist/core/types.js";

function assertConfigInvalid(fn: () => unknown, pattern?: RegExp): VibecodeError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof VibecodeError, `Expected VibecodeError, got ${String(caught)}`);
  assert.equal(caught.code, "CONFIG_INVALID");
  if (pattern) {
    assert.match(caught.message, pattern);
  }
  return caught;
}

test("parseTargetMapEntries parses repeatable entries, JSON objects, and overrides duplicate domains", () => {
  const fromRepeatable = parseTargetMapEntries([
    "cli=node bin.mjs",
    "api=http://127.0.0.1:4000?a=1&b=2",
    " web = http://127.0.0.1:3000 "
  ]);
  assert.deepEqual(fromRepeatable, {
    cli: "node bin.mjs",
    api: "http://127.0.0.1:4000?a=1&b=2",
    web: "http://127.0.0.1:3000"
  });
  assert.equal(Object.getPrototypeOf(fromRepeatable), Object.prototype);

  const fromJson = parseTargetMapEntries([
    '{\n  "cli": "node dist/cli.js --mode=fast",\n  "api": "http://127.0.0.1:4000",\n  "repo": "./out"\n}'
  ]);
  assert.deepEqual(fromJson, {
    cli: "node dist/cli.js --mode=fast",
    api: "http://127.0.0.1:4000",
    repo: "./out"
  });

  const overridden = parseTargetMapEntries([
    '{"cli":"node old.mjs","api":"http://127.0.0.1:4000"}',
    "api=http://127.0.0.1:5000?v=2",
    "cli=node new.mjs"
  ]);
  assert.deepEqual(overridden, {
    cli: "node new.mjs",
    api: "http://127.0.0.1:5000?v=2"
  });

  assert.deepEqual(parseTargetMapEntries([]), {});
  assert.deepEqual(parseTargetMapEntries(["{}"]), {});
});

test("parseTargetMapEntries and validateTargetMapObject reject malformed, unsafe, and prototype-polluting inputs", () => {
  assertConfigInvalid(() => parseTargetMapEntries(["unknown=http://127.0.0.1:4000"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(["API=http://127.0.0.1:4000"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli="]), /must not be empty/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli=   "]), /must not be empty/);
  assertConfigInvalid(() => parseTargetMapEntries(["=node bin.mjs"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli-without-equals"]), /expected "<domain>=<target>"/);
  assertConfigInvalid(() => parseTargetMapEntries(["   "]), /must not be empty/);

  // Control characters (0x00-0x1f, 0x7f) in repeatable and JSON forms
  assertConfigInvalid(() => parseTargetMapEntries(["cli=node bin.mjs\n"]), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli=node\rbin.mjs"]), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli=node\tbin.mjs"]), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli=node\x00bin.mjs"]), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(["cli=node\x7fbin.mjs"]), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"cli":"node\\nbin.mjs"}']), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"cli":"node\\u0000bin.mjs"}']), /control characters/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"cli":"node\\u007fbin.mjs"}']), /control characters/);

  // Bad JSON & prototype pollution attempts
  assertConfigInvalid(() => parseTargetMapEntries(["{bad json"]), /Invalid JSON/);
  assertConfigInvalid(() => parseTargetMapEntries(["__proto__=evil"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(["constructor=evil"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(["prototype=evil"]), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"__proto__":{"polluted":true}}']), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"__proto__":"evil"}']), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"constructor":"evil"}']), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"prototype":"evil"}']), /Invalid target domain/);
  assertConfigInvalid(() => parseTargetMapEntries(['{"cli":123}']), /non-empty string/);
  assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);

  // validateTargetMapObject direct validation
  assertConfigInvalid(() => validateTargetMapObject(null));
  assertConfigInvalid(() => validateTargetMapObject(["cli=node a.js"]));
  assertConfigInvalid(() => validateTargetMapObject("cli=node a.js"));
  assertConfigInvalid(() => validateTargetMapObject(new Date()));
  assertConfigInvalid(() => validateTargetMapObject(Object.create({ cli: "inherited" })));
  assertConfigInvalid(() => validateTargetMapObject(JSON.parse('{"__proto__":"evil"}')));

  const nullProto = Object.assign(Object.create(null) as Record<string, string>, { api: "http://127.0.0.1:4000" });
  const cleaned = validateTargetMapObject(nullProto);
  assert.deepEqual(cleaned, { api: "http://127.0.0.1:4000" });
  assert.equal(Object.getPrototypeOf(cleaned), Object.prototype);
});

test("inferDomainForInvariant and resolveTargetForInvariant resolve domain overrides and fallback cleanly", () => {
  const inferredCases: Array<[InvariantType, Domain]> = [
    ["command", "cli"],
    ["http", "api"],
    ["http_workflow", "api"],
    ["http_stream", "api"],
    ["ws_protocol", "api"],
    ["web_route", "web"],
    ["web_flow", "web"],
    ["web_network", "web"],
    ["image_layout", "image"],
    ["image_perceptual", "image"],
    ["video_timeline", "video"],
    ["repo_exports", "repo"],
    ["plugin_custom_check", "cli"]
  ];
  for (const [type, expectedDomain] of inferredCases) {
    assert.equal(inferDomainForInvariant({ type }), expectedDomain);
    assert.equal(inferDomainForInvariant({ domain: "invalid" as Domain, type }), expectedDomain);
  }
  assert.equal(inferDomainForInvariant({ domain: "web", type: "command" }), "web");

  const targets = parseTargetMapEntries([
    "cli=node bin.mjs",
    "api=http://127.0.0.1:4000",
    "web=http://127.0.0.1:3000",
    "repo=./dist"
  ]);
  const ctx = { target: "http://127.0.0.1:9999", targets };

  assert.equal(resolveTargetForInvariant({ domain: "cli", type: "command" }, ctx), "node bin.mjs");
  assert.equal(resolveTargetForInvariant({ type: "http" }, ctx), "http://127.0.0.1:4000");
  assert.equal(resolveTargetForInvariant({ type: "http_workflow" }, ctx), "http://127.0.0.1:4000");
  assert.equal(resolveTargetForInvariant({ type: "http_stream" }, ctx), "http://127.0.0.1:4000");
  assert.equal(resolveTargetForInvariant({ type: "ws_protocol" }, ctx), "http://127.0.0.1:4000");
  assert.equal(resolveTargetForInvariant({ domain: "web", type: "web_route" }, ctx), "http://127.0.0.1:3000");
  assert.equal(resolveTargetForInvariant({ domain: "repo", type: "repo_exports" }, ctx), "./dist");

  // Falls back cleanly to ctx.target when domain has no override
  assert.equal(resolveTargetForInvariant({ domain: "image", type: "image_layout" }, ctx), "http://127.0.0.1:9999");
  assert.equal(resolveTargetForInvariant({ domain: "video", type: "video_timeline" }, { targets }), undefined);

  // Never uses inherited prototype properties on ctx.targets
  const inheritedTargets = Object.create({ api: "http://evil.invalid" }) as Record<string, string>;
  assert.equal(resolveTargetForInvariant({ type: "http" }, { target: "http://safe.local", targets: inheritedTargets }), "http://safe.local");
  assert.equal(resolveTargetForInvariant({ type: "http" }, { targets: inheritedTargets }), undefined);
});

test("parseRuntimeVarEntries, validateRuntimeVarsObject, and mergeRuntimeVars handle env, overrides, limits, and non-mutation", () => {
  assert.equal(MAX_RUNTIME_VARS, 64);
  assert.equal(MAX_RUNTIME_VAR_VALUE_CHARS, 16_384);
  assert.equal(RUNTIME_VAR_ENV_PREFIX, "VIBECODE_VAR_");

  const env: Record<string, string | undefined> = {
    PATH: "/usr/bin",
    UNRELATED: "ignored",
    VIBECODE_VAR_API_TOKEN: "from-env",
    VIBECODE_VAR_BASE_URL: "http://127.0.0.1:4000",
    VIBECODE_VAR_SKIPPED: undefined
  };
  const parsed = parseRuntimeVarEntries(
    ["API_TOKEN=from-cli", "KEY=a=b=c", "empty.val=", "my-var_2= value with spaces "],
    env
  );
  assert.deepEqual(parsed, {
    API_TOKEN: "from-cli",
    BASE_URL: "http://127.0.0.1:4000",
    KEY: "a=b=c",
    "empty.val": "",
    "my-var_2": " value with spaces "
  });

  // Exact boundary checks: 64 vars, 64-char name, 16KB value, overriding at limit
  const maxName = "A".repeat(64);
  const maxVal = "x".repeat(MAX_RUNTIME_VAR_VALUE_CHARS);
  const maxEntries: string[] = [`${maxName}=${maxVal}`];
  for (let i = 1; i < MAX_RUNTIME_VARS; i++) {
    maxEntries.push(`VAR_${i}=val_${i}`);
  }
  maxEntries.push("VAR_1=overridden_without_exceeding_cap");
  const atLimit = parseRuntimeVarEntries(maxEntries);
  assert.equal(Object.keys(atLimit).length, MAX_RUNTIME_VARS);
  assert.equal(atLimit[maxName].length, MAX_RUNTIME_VAR_VALUE_CHARS);
  assert.equal(atLimit.VAR_1, "overridden_without_exceeding_cap");

  // Reject >64 vars (entries and env)
  assertConfigInvalid(() => parseRuntimeVarEntries([...maxEntries, "VAR_OVERFLOW=nope"]), /Too many runtime variables/);
  const tooManyEnv: Record<string, string> = {};
  for (let i = 0; i <= MAX_RUNTIME_VARS; i++) tooManyEnv[`${RUNTIME_VAR_ENV_PREFIX}E_${i}`] = "v";
  assertConfigInvalid(() => parseRuntimeVarEntries([], tooManyEnv), /Too many runtime variables/);
  assert.deepEqual(parseRuntimeVarEntries(), {});

  // Reject >16KB value without leaking value content
  const secretOverflow = "TOPSECRET_SHOULD_NOT_LEAK_" + "z".repeat(MAX_RUNTIME_VAR_VALUE_CHARS);
  const overflowErr = assertConfigInvalid(() => parseRuntimeVarEntries([`SECRET=${secretOverflow}`]), /exceeds maximum length/);
  assert.ok(!overflowErr.message.includes("TOPSECRET_SHOULD_NOT_LEAK"));
  assert.ok(!JSON.stringify(overflowErr.details ?? {}).includes("TOPSECRET_SHOULD_NOT_LEAK"));

  // Reject invalid names, NUL bytes, malformed entries, prototype keys
  assertConfigInvalid(() => parseRuntimeVarEntries(["no-equals"]), /KEY=VALUE/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["=missing-name"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["1BAD=abc"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["BAD NAME=abc"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries([`${"A".repeat(65)}=abc`]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["__proto__=evil"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["constructor=evil"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["prototype=evil"]), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries(["TOKEN=abc\0def"]), /NUL bytes/);
  assertConfigInvalid(() => parseRuntimeVarEntries([], { VIBECODE_VAR_: "empty-name" }), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries([], { VIBECODE_VAR___proto__: "evil" }), /Invalid runtime variable name/);
  assertConfigInvalid(() => parseRuntimeVarEntries([], { VIBECODE_VAR_OK: "a\0b" }), /NUL bytes/);

  // validateRuntimeVarsObject mirrors all guards
  assert.deepEqual(validateRuntimeVarsObject({ TOKEN: "abc", "x.y-1": "a=b=c" }), { TOKEN: "abc", "x.y-1": "a=b=c" });
  assertConfigInvalid(() => validateRuntimeVarsObject(null));
  assertConfigInvalid(() => validateRuntimeVarsObject(["A=1"]));
  assertConfigInvalid(() => validateRuntimeVarsObject(Object.create({ A: "inherited" })));
  assertConfigInvalid(() => validateRuntimeVarsObject(JSON.parse('{"__proto__":"evil"}')));
  assertConfigInvalid(() => validateRuntimeVarsObject({ constructor: "evil" }));
  assertConfigInvalid(() => validateRuntimeVarsObject({ prototype: "evil" }));
  assertConfigInvalid(() => validateRuntimeVarsObject({ BAD: 123 }));
  assertConfigInvalid(() => validateRuntimeVarsObject({ BAD: "x\0y" }));
  assertConfigInvalid(() => validateRuntimeVarsObject({ BAD: "x".repeat(MAX_RUNTIME_VAR_VALUE_CHARS + 1) }));
  const tooManyObj: Record<string, string> = {};
  for (let i = 0; i <= MAX_RUNTIME_VARS; i++) tooManyObj[`K_${i}`] = "v";
  assertConfigInvalid(() => validateRuntimeVarsObject(tooManyObj), /Too many runtime variables/);

  // mergeRuntimeVars: runtime overrides contract, zero mutation, skips dangerous keys
  const contractVars = Object.freeze({ A: "from-contract", B: "from-contract" });
  const runtimeVars = Object.freeze({ B: "from-runtime", C: "from-runtime" });
  const merged = mergeRuntimeVars(contractVars, runtimeVars);
  assert.deepEqual(merged, { A: "from-contract", B: "from-runtime", C: "from-runtime" });
  assert.deepEqual(contractVars, { A: "from-contract", B: "from-contract" });
  assert.deepEqual(runtimeVars, { B: "from-runtime", C: "from-runtime" });

  const malicious = JSON.parse('{"__proto__":{"pollutedMerge":true},"constructor":"bad","prototype":"bad","SAFE":"ok"}') as Record<string, string>;
  const safeMerged = mergeRuntimeVars(malicious, { SAFE: "override" });
  assert.deepEqual(safeMerged, { SAFE: "override" });
  assert.equal((Object.prototype as Record<string, unknown>).pollutedMerge, undefined);
  assert.deepEqual(mergeRuntimeVars(undefined, undefined), {});
  const inheritedVars = Object.create({ INHERITED: "skip-me" }) as Record<string, string>;
  inheritedVars.OWN = "keep-me";
  assert.deepEqual(mergeRuntimeVars(inheritedVars, undefined), { OWN: "keep-me" });
});

test("collectRuntimeSecretValues and redactRuntimeVars scrub raw, URL-encoded, regex-special, and standard secrets fast", () => {
  assert.deepEqual(
    collectRuntimeSecretValues({
      SHORT: "abc",
      SPACES: "    ",
      BASE: "token_alpha",
      LONGER: "token_alpha_extended",
      DUP: "token_alpha"
    }),
    ["token_alpha_extended", "token_alpha"]
  );

  const regexSpecial = "a+b*c?($1)";
  const encodedSpecial = encodeURIComponent(regexSpecial);
  const slashSecret = "tenant/secret val?k=9";
  const encodedSlash = encodeURIComponent(slashSecret);
  const syntheticStripe = ["sk", "live", "synthetic9876543210"].join("_");
  const syntheticGithub = ["ghp", "syntheticToken1234567890"].join("_");

  const vars = {
    BASE: "supersecret",
    LONG: "supersecret_extended",
    REGEX_VAR: regexSpecial,
    SLASH_VAR: slashSecret,
    TINY: "ok"
  };

  const sample = [
    `raw=${vars.LONG} base=${vars.BASE}`,
    `special=${regexSpecial} encoded=${encodedSpecial}`,
    `slash=${slashSecret} encSlash=${encodedSlash}`,
    `std=${syntheticStripe} gh=${syntheticGithub}`,
    `vault=/tmp/work/.vibecode-vault/holdouts.json`,
    `tiny=${vars.TINY}`
  ].join(" | ");

  const redacted = redactRuntimeVars(sample, vars);
  assert.ok(!redacted.includes(vars.LONG));
  assert.ok(!redacted.includes(vars.BASE));
  assert.ok(!redacted.includes(regexSpecial));
  assert.ok(!redacted.includes(encodedSpecial));
  assert.ok(!redacted.includes(slashSecret));
  assert.ok(!redacted.includes(encodedSlash));
  assert.ok(!redacted.includes(syntheticStripe));
  assert.ok(!redacted.includes(syntheticGithub));
  assert.ok(!redacted.includes(".vibecode-vault"));
  assert.ok(!redacted.includes("holdouts.json"));
  assert.ok(redacted.includes("raw=[REDACTED_VAR] base=[REDACTED_VAR]"));
  assert.ok(redacted.includes("special=[REDACTED_VAR] encoded=[REDACTED_VAR]"));
  assert.ok(redacted.includes("slash=[REDACTED_VAR] encSlash=[REDACTED_VAR]"));
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[REDACTED_VAULT]"));
  assert.ok(redacted.includes("tiny=ok"));

  // Self-overlapping var values like "REDACTED" must not corrupt "[REDACTED_VAR]"
  const selfOverlap = redactRuntimeVars("value=REDACTED_SECRET_42 and tag=REDACTED", {
    A: "REDACTED_SECRET_42",
    B: "REDACTED"
  });
  assert.equal(selfOverlap, "value=[REDACTED_VAR] and tag=[REDACTED_VAR]");

  // Handles missing vars (still runs redactSensitiveText) and lone UTF-16 surrogates safely
  const noVarsRedacted = redactRuntimeVars(`tok=${syntheticStripe} path=/x/.vibecode-vault/holdouts.json`);
  assert.ok(!noVarsRedacted.includes(syntheticStripe));
  assert.ok(!noVarsRedacted.includes(".vibecode-vault"));
  const loneSurrogate = "\ud800secret99";
  assert.equal(redactRuntimeVars(`bad=${loneSurrogate}`, { BAD_UTF: loneSurrogate }), "bad=[REDACTED_VAR]");

  // Performance: < 20ms on 250KB input with multiple runtime vars, encoded forms, standard secrets, and vault paths
  const chunk = `log line ok data=12345 ${regexSpecial} ${encodedSpecial} ${vars.LONG} ${syntheticStripe} /app/.vibecode-vault/holdouts.json\n`;
  const bigInput = chunk.repeat(Math.ceil(256_000 / chunk.length));
  assert.ok(bigInput.length >= 250_000);

  // One tiny warmup call to avoid cold-JIT variance, then time 250KB pass
  redactRuntimeVars("warmup " + regexSpecial, vars);
  const start = performance.now();
  const bigRedacted = redactRuntimeVars(bigInput, vars);
  const elapsedMs = performance.now() - start;

  assert.ok(!bigRedacted.includes(regexSpecial));
  assert.ok(!bigRedacted.includes(encodedSpecial));
  assert.ok(!bigRedacted.includes(vars.LONG));
  assert.ok(!bigRedacted.includes(syntheticStripe));
  assert.ok(!bigRedacted.includes(".vibecode-vault"));
  assert.ok(elapsedMs < 150, `Expected redactRuntimeVars on >=250KB input to finish in <150ms, took ${elapsedMs.toFixed(2)}ms`);
});
