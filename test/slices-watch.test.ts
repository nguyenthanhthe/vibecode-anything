import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  makeDefaultContract,
  normalizeContract,
  validateContract,
  VALID_SLICE_STATUSES
} from "../dist/core/schema.js";
import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import { writeContract } from "../dist/core/store.js";
import {
  addOrUpdateSlice,
  deriveDefaultSlices,
  getContractSlices,
  resolveSliceInvariants,
  summarizeSlices,
  updateSliceProgress
} from "../dist/core/slices.js";
import { formatPrettyWatchEvent, formatWatchEvent, startWatch } from "../dist/core/watch.js";
import type {
  ContractSlice,
  ContractV02,
  Invariant,
  InvariantResult,
  InvariantStatus,
  OracleContext,
  ParityReport
} from "../dist/core/types.js";
import type { WatchFsWatcher, WatchRunEvent } from "../dist/core/watch.js";

function inv(id: string, domain: Invariant["domain"], type: Invariant["type"], severity: Invariant["severity"] = "hard"): Invariant {
  return { id, domain, type, severity, description: id, tags: [], input: {}, expected: {}, tolerance: {} };
}

function contractWith(invariants: Invariant[]): ContractV02 {
  const contract = makeDefaultContract({ name: "slices-watch-test" });
  contract.invariants = invariants;
  return contract;
}

function result(id: string, status: InvariantStatus, score = status === "pass" ? 1 : 0): InvariantResult {
  return { id, type: "command", severity: "hard", status, score };
}

function reportFor(entries: Array<[string, InvariantStatus, number?]>): ParityReport {
  return scoreReport({ invariants: [] }, entries.map(([id, status, score]) => result(id, status, score ?? (status === "pass" ? 1 : 0))));
}

async function waitForRun(events: WatchRunEvent[], count: number, label: string): Promise<WatchRunEvent> {
  const deadline = Date.now() + 3000;
  while (events.length < count && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  if (events.length < count) throw new Error(`timeout waiting for ${label}`);
  return events[count - 1];
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-watch-"));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

test("deriveDefaultSlices groups multi-domain invariants with deterministic IDs and dependencies", () => {
  const contract = contractWith([
    inv("cli-a", "cli", "command"),
    inv("web-a", "web", "web_route"),
    inv("web-b", "web", "web_flow"),
    inv("web-c", "web", "web_network"),
    inv("api-a", "api", "http"),
    inv("repo-a", "repo", "repo_exports"),
    inv("img-hard", "image", "image_layout"),
    inv("img-soft", "image", "image_perceptual", "soft"),
    inv("vid-a", "video", "video_timeline")
  ]);
  const slices = deriveDefaultSlices(contract);
  assert.deepEqual(
    slices.map((s) => s.id),
    ["cli-core", "web-routes", "web-flows", "api-endpoints", "repo-exports", "image-layout", "image-perceptual", "video-timeline"]
  );
  assert.deepEqual(slices.find((s) => s.id === "web-flows")?.dependsOn, ["web-routes"]);
  assert.deepEqual(slices.find((s) => s.id === "image-perceptual")?.dependsOn, ["image-layout"]);
  assert.deepEqual(slices.find((s) => s.id === "web-flows")?.invariantIds, ["web-b", "web-c"]);
  assert.ok(slices.every((s) => s.status === "pending"));

  const softFirst = contractWith([inv("soft-a", "image", "image_perceptual", "soft"), inv("hard-a", "image", "image_perceptual")]);
  const grouped = deriveDefaultSlices(softFirst);
  assert.deepEqual(grouped[0].invariantIds, ["hard-a", "soft-a"]);

  const other = contractWith([inv("odd", "cli", "web_route")]);
  assert.deepEqual(deriveDefaultSlices(other).map((s) => s.id), ["cli-web_route"]);
  assert.deepEqual(deriveDefaultSlices(contractWith([])), []);
});

test("normalizeContract omits slices when absent and preserves backward-compatible output", () => {
  const original = makeDefaultContract({ name: "legacy" });
  const normalized = normalizeContract(JSON.parse(JSON.stringify(original)));
  assert.deepEqual(Object.keys(normalized), Object.keys(original));
  assert.deepEqual(normalized, original);
  assert.equal("slices" in normalized, false);
  assert.equal(validateContract(normalized).ok, true);

  const withSlices = contractWith([inv("a", "cli", "command")]);
  withSlices.slices = [{ id: "s1", title: "Slice one", invariantIds: ["a"], status: "pending" }];
  const normalizedSlices = normalizeContract(JSON.parse(JSON.stringify(withSlices)));
  assert.equal(validateContract(normalizedSlices).ok, true);
  assert.deepEqual(normalizedSlices.slices, [
    { id: "s1", title: "Slice one", invariantIds: ["a"], status: "pending" }
  ]);
  assert.deepEqual([...VALID_SLICE_STATUSES], ["pending", "in_progress", "passed", "failed", "skipped"]);
});

test("validateContract rejects invalid slices, duplicate IDs, unknown references and dependency cycles", () => {
  const base = contractWith([inv("a", "cli", "command"), inv("b", "cli", "command")]);

  const duplicate = contractWith(base.invariants);
  duplicate.slices = [
    { id: "s1", title: "One", invariantIds: ["a"], status: "pending" },
    { id: "s1", title: "Two", invariantIds: ["b"], status: "pending" }
  ];
  const dupResult = validateContract(duplicate);
  assert.equal(dupResult.ok, false);
  assert.ok(dupResult.errors.some((e) => e.path === "$.slices[1].id" && e.message.includes("Duplicate")));

  const unknownInvariant = contractWith(base.invariants);
  unknownInvariant.slices = [{ id: "s1", title: "One", invariantIds: ["missing"], status: "pending" }];
  assert.ok(validateContract(unknownInvariant).errors.some((e) => e.path === "$.slices[0].invariantIds[0]"));

  const unknownDep = contractWith(base.invariants);
  unknownDep.slices = [{ id: "s1", title: "One", invariantIds: ["a"], status: "pending", dependsOn: ["nope"] }];
  assert.ok(validateContract(unknownDep).errors.some((e) => e.path === "$.slices[0].dependsOn"));

  const cycle = contractWith(base.invariants);
  cycle.slices = [
    { id: "a", title: "A", invariantIds: ["a"], status: "pending", dependsOn: ["b"] },
    { id: "b", title: "B", invariantIds: ["b"], status: "pending", dependsOn: ["a"] }
  ];
  const cycleResult = validateContract(cycle);
  assert.equal(cycleResult.ok, false);
  assert.ok(cycleResult.errors.some((e) => /^\$\.slices\[\d+\]\.dependsOn$/.test(e.path) && e.message.includes("cycle")));

  const selfCycle = contractWith(base.invariants);
  selfCycle.slices = [{ id: "a", title: "A", invariantIds: ["a"], status: "pending", dependsOn: ["a"] }];
  assert.ok(validateContract(selfCycle).errors.some((e) => e.message.includes("cycle")));

  const badScore = contractWith(base.invariants);
  badScore.slices = [{ id: "s1", title: "One", invariantIds: ["a"], status: "passed", lastScore: 2 }];
  assert.ok(validateContract(badScore).errors.some((e) => e.path === "$.slices[0].lastScore"));
});

test("resolveSliceInvariants resolves single, comma-separated and array IDs and fails on unknown IDs", () => {
  const contract = contractWith([inv("a", "cli", "command"), inv("b", "cli", "command"), inv("c", "cli", "command")]);
  contract.slices = [
    { id: "one", title: "One", invariantIds: ["a", "b"], status: "pending" },
    { id: "two", title: "Two", invariantIds: ["b", "c"], status: "pending" }
  ];

  const single = resolveSliceInvariants(contract, "one");
  assert.deepEqual(single.slices.map((s) => s.id), ["one"]);
  assert.deepEqual(single.invariantIds, ["a", "b"]);

  const multiple = resolveSliceInvariants(contract, "two,one");
  assert.deepEqual(multiple.slices.map((s) => s.id), ["two", "one"]);
  assert.deepEqual(multiple.invariantIds, ["b", "c", "a"]);

  const array = resolveSliceInvariants(contract, ["one", "two", "one"]);
  assert.deepEqual(array.slices.map((s) => s.id), ["one", "two"]);

  assert.throws(
    () => resolveSliceInvariants(contract, "missing,one"),
    (error: unknown) => error instanceof VibecodeError && error.code === "NOT_FOUND" && error.message.includes("missing")
  );
  assert.throws(
    () => resolveSliceInvariants(contract, ""),
    (error: unknown) => error instanceof VibecodeError && error.code === "TARGET_MISSING"
  );
  assert.equal(contract.slices[0].invariantIds[0], "a", "resolved slices must be clones");
  assert.equal(getContractSlices(contract).length, 2);
});

test("updateSliceProgress transitions targeted slices independently and updates the summary", () => {
  const contract = contractWith([
    inv("a", "cli", "command"),
    inv("a2", "cli", "command"),
    inv("b", "cli", "command"),
    inv("c", "cli", "command")
  ]);
  contract.slices = [
    { id: "s1", title: "One", invariantIds: ["a", "a2"], status: "pending" },
    { id: "s2", title: "Two", invariantIds: ["b"], status: "failed", lastVerifiedAt: "old", lastScore: 0.2 },
    { id: "s3", title: "Three", invariantIds: ["c"], status: "pending" }
  ];

  const first = updateSliceProgress(contract, reportFor([["a", "pass", 1], ["c", "pass", 0.8]]), {
    sliceIds: ["s1", "s3"],
    timestamp: "2026-01-01T00:00:00.000Z"
  });
  assert.deepEqual(first.slices?.map((s) => s.status), ["in_progress", "failed", "passed"]);
  assert.equal(first.slices?.[0].lastScore, 1);
  assert.equal(first.slices?.[1].lastVerifiedAt, "old");
  assert.equal(first.slices?.[1].lastScore, 0.2);
  assert.equal(first.slices?.[2].lastScore, 0.8);
  assert.equal(first.slices?.[2].lastVerifiedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(contract.slices[0].status, "pending", "input contract must not be mutated");

  const summary = summarizeSlices(first);
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.inProgress, 1);
  assert.equal(summary.completionRatio, 1 / 3);
  assert.equal(summary.nextSlice, "s1");
  assert.equal(summary.slices[0].invariantCount, 2);

  const complete = updateSliceProgress(first, reportFor([["a", "pass", 1], ["a2", "pass", 1], ["b", "pass", 1], ["c", "pass", 1]]), {
    timestamp: "2026-01-02T00:00:00.000Z"
  });
  assert.deepEqual(complete.slices?.map((s) => s.status), ["passed", "passed", "passed"]);
  const completeSummary = summarizeSlices(complete);
  assert.equal(completeSummary.completionRatio, 1);
  assert.equal(completeSummary.nextSlice, null);

  const broken = updateSliceProgress(complete, reportFor([["b", "fail", 0]]), { sliceIds: ["s2"] });
  assert.equal(broken.slices?.[1].status, "failed");
  assert.equal(broken.slices?.[0].status, "passed", "untargeted slice must keep its prior status");
  assert.equal(summarizeSlices(broken).nextSlice, "s2");
});

test("summarizeSlices honors dependency gating and addOrUpdateSlice validates changes", () => {
  const contract = contractWith([inv("a", "cli", "command"), inv("b", "cli", "command")]);
  contract.slices = [
    { id: "base", title: "Base", invariantIds: ["a"], status: "pending" },
    { id: "next", title: "Next", invariantIds: ["b"], status: "pending", dependsOn: ["base"] }
  ];
  assert.equal(summarizeSlices(contract).nextSlice, "base", "blocked slice must not be chosen first");

  const updated = updateSliceProgress(contract, reportFor([["b", "pass", 1]]), { sliceIds: ["next"] });
  assert.equal(summarizeSlices(updated).nextSlice, "base");

  const accepted = addOrUpdateSlice(contract, {
    id: "extra",
    title: "Extra",
    invariantIds: ["a"],
    status: "passed"
  });
  assert.equal(accepted.slices?.length, 3);
  assert.equal(accepted.slices?.[2].status, "passed");
  assert.equal(contract.slices.length, 2);

  assert.throws(
    () => addOrUpdateSlice(contract, { id: "bad", title: "Bad", invariantIds: ["missing"], status: "pending" }),
    (error: unknown) => error instanceof VibecodeError && error.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => addOrUpdateSlice({ ...contract, slices: [{ id: "self", title: "Self", invariantIds: ["a"], status: "pending", dependsOn: ["self"] }] },
      { id: "self", title: "Self", invariantIds: ["a"], status: "pending", dependsOn: ["self"] }),
    (error: unknown) => error instanceof VibecodeError && error.code === "CONTRACT_INVALID"
  );
});

function makeFakeWatcher(): { fsWatch: NonNullable<Parameters<typeof startWatch>[1]>["fsWatch"]; emit(relative: string): void; closed(): number } {
  let closeCount = 0;
  let listener: ((eventType: string, filename: string | Buffer | null) => void) | null = null;
  const fsWatch = (_filename: string, _options: { recursive: boolean }, cb: (eventType: string, filename: string | Buffer | null) => void): WatchFsWatcher => {
    listener = cb;
    return { close: () => { closeCount += 1; } };
  };
  return {
    fsWatch,
    emit: (relative: string) => listener?.("change", relative),
    closed: () => closeCount
  };
}

test("startWatch runs immediately, persists reports and slice progress, and ignores .vibecode paths", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "cli", "command")]);
  contract.slices = [{ id: "slice-a", title: "Slice A", invariantIds: ["a"], status: "pending" }];
  writeContract(contract, dir, { force: true });

  const fake = makeFakeWatcher();
  const events: WatchRunEvent[] = [];
  const handle = await startWatch(
    { target: "demo", cwd: dir, sliceIds: ["slice-a"], debounceMs: 15, maxRuns: 2, onRun: (event) => events.push(event) },
    { verifyContract: async () => reportFor([["a", "pass", 1]]), fsWatch: fake.fsWatch }
  );

  assert.equal(handle.runCount(), 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "initial");
  assert.ok(fs.existsSync(path.join(dir, ".vibecode", "last-report.json")));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8")) as ContractV02;
  assert.equal(saved.slices?.[0].status, "passed");
  assert.equal(events[0].slices?.passed, 1);
  assert.ok(formatWatchEvent(events[0]).includes("nextSlice=none"));

  fs.writeFileSync(path.join(dir, ".vibecode", "last-report.json"), "{}", "utf8");
  fs.writeFileSync(path.join(dir, ".vibecode", "contract.json"), "{}", "utf8");
  fake.emit(".vibecode/last-report.json");
  fake.emit(".vibecode/contract.json");
  fake.emit("node_modules/pkg/index.js");
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 60);
  });
  assert.equal(handle.runCount(), 1, "ignored paths must not trigger a rerun");

  fake.emit("src/main.ts");
  await withTimeout(handle.done, 3000, "second run");
  assert.equal(handle.runCount(), 2);
  assert.equal(events[1].reason, "change");
  assert.deepEqual(events[1].changedFiles.map((file) => path.basename(file)), ["main.ts"]);
  assert.equal(fake.closed(), 1);
});

test("startWatch debounces edits and reports newlyFixed and newlyBroken transitions", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "cli", "command"), inv("b", "cli", "command")]);
  writeContract(contract, dir, { force: true });

  const outcomes: Array<Array<[string, InvariantStatus, number?]>> = [
    [["a", "fail", 0], ["b", "pass", 1]],
    [["a", "pass", 1], ["b", "pass", 1]],
    [["a", "pass", 1], ["b", "fail", 0]]
  ];
  let outcomeIndex = 0;
  const events: WatchRunEvent[] = [];
  const fake = makeFakeWatcher();
  const handle = await startWatch(
    { target: "demo", cwd: dir, debounceMs: 20, maxRuns: 3, onRun: (event) => events.push(event) },
    {
      verifyContract: async () => reportFor(outcomes[Math.min(outcomeIndex++, outcomes.length - 1)]),
      fsWatch: fake.fsWatch
    }
  );

  fake.emit("src/a.ts");
  fake.emit("src/b.ts");
  fake.emit("src/c.ts");
  await waitForRun(events, 2, "coalesced follow-up run");

  assert.equal(handle.runCount(), 2, "three rapid edits must coalesce into one follow-up run");
  assert.deepEqual(events[1].changedFiles.map((file) => path.basename(file)), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(events[1].newlyFixed, ["a"]);
  assert.deepEqual(events[1].newlyBroken, []);

  fake.emit("src/d.ts");
  await withTimeout(handle.done, 4000, "third watch run");
  assert.equal(handle.runCount(), 3);
  assert.deepEqual(events[2].newlyBroken, ["b"]);
  assert.deepEqual(events[2].newlyFixed, []);
  assert.match(formatWatchEvent(events[2]), /run #3 \[change\] gate=\w+ score=\d\.\d{3}/);
});

test("startWatch coalesces changes arriving during an active run into one follow-up", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "cli", "command")]);
  writeContract(contract, dir, { force: true });

  let firstEntered: () => void = () => {};
  const firstActive = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  let releaseFirst: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let calls = 0;
  const events: WatchRunEvent[] = [];
  const fake = makeFakeWatcher();
  const handle = await startWatch(
    { target: "demo", cwd: dir, runOnStart: false, debounceMs: 5, maxRuns: 2, onRun: (event) => events.push(event) },
    {
      verifyContract: async () => {
        calls += 1;
        if (calls === 1) {
          firstEntered();
          await gate;
        }
        return reportFor([["a", "pass", 1]]);
      },
      fsWatch: fake.fsWatch
    }
  );

  handle.trigger();
  await withTimeout(firstActive, 3000, "first active run");
  fake.emit("src/one.ts");
  fake.emit("src/two.ts");
  releaseFirst();
  await withTimeout(handle.done, 3000, "coalesced follow-up run");

  assert.equal(handle.runCount(), 2, "mid-run changes must not start overlapping verifications");
  assert.equal(calls, 2);
  assert.equal(events[1].reason, "change");
  assert.deepEqual(events[1].changedFiles.map((file) => path.basename(file)), ["one.ts", "two.ts"]);
});

test("startWatch cleans up on maxRuns, AbortSignal and close() without extra runs", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "cli", "command")]);
  writeContract(contract, dir, { force: true });
  const verify = async () => reportFor([["a", "pass", 1]]);

  const limited = makeFakeWatcher();
  const limitedHandle = await startWatch(
    { target: "demo", cwd: dir, debounceMs: 5, maxRuns: 1 },
    { verifyContract: verify, fsWatch: limited.fsWatch }
  );
  await withTimeout(limitedHandle.done, 3000, "maxRuns completion");
  limitedHandle.trigger();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 30);
  });
  assert.equal(limitedHandle.runCount(), 1);
  assert.equal(limited.closed(), 1);

  const controller = new AbortController();
  const aborted = makeFakeWatcher();
  const abortHandle = await startWatch(
    { target: "demo", cwd: dir, debounceMs: 5, signal: controller.signal },
    { verifyContract: verify, fsWatch: aborted.fsWatch }
  );
  controller.abort();
  await withTimeout(abortHandle.done, 3000, "abort completion");
  abortHandle.trigger();
  assert.equal(aborted.closed(), 1);
  assert.equal(abortHandle.runCount(), 1);

  const closed = makeFakeWatcher();
  const closeHandle = await startWatch(
    { target: "demo", cwd: dir, runOnStart: false },
    { verifyContract: verify, fsWatch: closed.fsWatch }
  );
  await closeHandle.close();
  await withTimeout(closeHandle.done, 3000, "close completion");
  closeHandle.trigger();
  assert.equal(closed.closed(), 1);
  assert.equal(closeHandle.runCount(), 0);
});

test("startWatch forwards useCache, headers, and storageState into verifyContract OracleContext", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "api", "http")]);
  writeContract(contract, dir, { force: true });

  const seenContexts: OracleContext[] = [];
  const fake = makeFakeWatcher();
  const headers = { Authorization: "Bearer watch-secret-token", "X-Env": "staging" };
  const storageState = path.join(dir, "auth-state.json");

  const handle = await startWatch(
    {
      target: "http://127.0.0.1:4100",
      cwd: dir,
      debounceMs: 10,
      maxRuns: 2,
      useCache: true,
      headers,
      storageState
    },
    {
      verifyContract: async (_contract, ctx) => {
        seenContexts.push(ctx);
        return reportFor([["a", "pass", 1]]);
      },
      fsWatch: fake.fsWatch
    }
  );

  fake.emit("src/server.ts");
  await withTimeout(handle.done, 3000, "forwarded context second run");

  assert.equal(seenContexts.length, 2);
  for (const ctx of seenContexts) {
    assert.equal(ctx.useCache, true);
    assert.deepEqual(ctx.headers, headers);
    assert.equal(ctx.storageState, storageState);
  }

  const defaultContexts: OracleContext[] = [];
  const plainWatcher = makeFakeWatcher();
  const plainHandle = await startWatch(
    { target: "http://127.0.0.1:4100", cwd: dir, maxRuns: 1 },
    {
      verifyContract: async (_contract, ctx) => {
        defaultContexts.push(ctx);
        return reportFor([["a", "pass", 1]]);
      },
      fsWatch: plainWatcher.fsWatch
    }
  );
  await withTimeout(plainHandle.done, 3000, "default context run");
  assert.equal(defaultContexts.length, 1);
  assert.equal("useCache" in defaultContexts[0], false);
  assert.equal("headers" in defaultContexts[0], false);
  assert.equal("storageState" in defaultContexts[0], false);
});

test("formatPrettyWatchEvent renders plain/colorized summaries for all gate statuses and preserves formatWatchEvent", () => {
  const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;]*m/g, "");

  const passEvent: WatchRunEvent = {
    runIndex: 1,
    reason: "initial",
    changedFiles: [],
    timestamp: "2026-01-01T00:00:00.000Z",
    durationMs: 42,
    report: reportFor([["a", "pass", 1], ["b", "pass", 1]]),
    newlyFixed: [],
    newlyBroken: []
  };
  const passDefault = formatPrettyWatchEvent(passEvent);
  const passPlain = formatPrettyWatchEvent(passEvent, { color: false });
  const passColor = formatPrettyWatchEvent(passEvent, { color: true });

  assert.equal(passDefault, passPlain);
  assert.equal(passPlain.includes("\x1b["), false, "plain output must emit zero ANSI sequences");
  assert.equal(passColor.includes("\x1b["), true, "color output must include ANSI sequences");
  assert.equal(stripAnsi(passColor), passPlain);
  assert.ok(passPlain.includes("#1 [initial]"));
  assert.ok(passPlain.includes("[PASS]"));
  assert.ok(passPlain.includes("2/2 (100.0%)"));
  assert.ok(passPlain.includes("0 files"));
  assert.ok(passPlain.includes("42ms"));
  assert.equal(passPlain.includes("newlyFixed"), false);
  assert.equal(passPlain.includes("newlyBroken"), false);
  assert.equal(passPlain.includes("next slice"), false);

  const warnReport = scoreReport({ invariants: [] }, [
    { id: "hard-1", type: "command", severity: "hard", status: "pass", score: 1 },
    { id: "soft-1", type: "image_perceptual", severity: "soft", status: "warn", score: 0.8 }
  ]);
  assert.equal(warnReport.gate.status, "pass_with_warnings");
  const warnEvent: WatchRunEvent = {
    runIndex: 2,
    reason: "manual",
    changedFiles: ["src/view.ts"],
    timestamp: "2026-01-01T00:00:01.000Z",
    durationMs: 88,
    report: warnReport,
    newlyFixed: [],
    newlyBroken: []
  };
  const warnPlain = formatPrettyWatchEvent(warnEvent, { color: false });
  const warnColor = formatPrettyWatchEvent(warnEvent, { color: true });
  assert.equal(warnPlain.includes("\x1b["), false);
  assert.equal(warnColor.includes("\x1b["), true);
  assert.equal(stripAnsi(warnColor), warnPlain);
  assert.ok(warnPlain.includes("#2 [manual]"));
  assert.ok(warnPlain.includes("[WARN]"));
  assert.ok(warnPlain.includes("1/1 (100.0%)"));
  assert.ok(warnPlain.includes("1 file"));
  assert.ok(warnPlain.includes("88ms"));

  const failReport = scoreReport({ invariants: [] }, [
    { id: "inv-fixed", type: "command", severity: "hard", status: "pass", score: 1 },
    {
      id: "inv-broken",
      type: "http",
      severity: "hard",
      status: "fail",
      score: 0,
      failures: ["SUPER_SECRET_HOLDOUT_EXPECTATION"],
      repro: "curl -H 'Authorization: Bearer topsecret999999' https://example.com",
      metrics: { redacted: true }
    }
  ]);
  assert.equal(failReport.gate.status, "fail");
  const failEvent: WatchRunEvent = {
    runIndex: 3,
    reason: "change",
    changedFiles: ["src/a.ts", "src/b.ts"],
    timestamp: "2026-01-01T00:00:02.000Z",
    durationMs: 125,
    report: failReport,
    slices: {
      total: 2,
      passed: 1,
      failed: 1,
      inProgress: 0,
      pending: 0,
      skipped: 0,
      completionRatio: 0.5,
      nextSlice: "web-flows",
      slices: []
    },
    newlyFixed: ["inv-fixed"],
    newlyBroken: ["inv-broken"]
  };
  const failPlain = formatPrettyWatchEvent(failEvent, { color: false });
  const failColor = formatPrettyWatchEvent(failEvent, { color: true });
  assert.equal(failPlain.includes("\x1b["), false);
  assert.equal(failColor.includes("\x1b["), true);
  assert.equal(stripAnsi(failColor), failPlain);
  assert.ok(failPlain.includes("#3 [change]"));
  assert.ok(failPlain.includes("[FAIL]"));
  assert.ok(failPlain.includes("1/2 (50.0%)"));
  assert.ok(failPlain.includes("score 50.0%"));
  assert.ok(failPlain.includes("2 files"));
  assert.ok(failPlain.includes("125ms"));
  assert.ok(failPlain.includes("+newlyFixed: inv-fixed"));
  assert.ok(failPlain.includes("-newlyBroken: inv-broken"));
  assert.ok(failPlain.includes("next slice: web-flows"));
  assert.ok(failColor.includes("\x1b[32m+newlyFixed: inv-fixed\x1b[0m"));
  assert.ok(failColor.includes("\x1b[31m-newlyBroken: inv-broken\x1b[0m"));
  assert.equal(failPlain.includes("SUPER_SECRET_HOLDOUT_EXPECTATION"), false, "must never leak holdout failure details");
  assert.equal(failPlain.includes("topsecret999999"), false, "must never leak raw secret values");

  const incompleteEvent: WatchRunEvent = {
    runIndex: 4,
    reason: "initial",
    changedFiles: [],
    timestamp: "2026-01-01T00:00:03.000Z",
    durationMs: 5,
    report: reportFor([]),
    newlyFixed: [],
    newlyBroken: []
  };
  assert.equal(incompleteEvent.report.gate.status, "incomplete");
  const incPlain = formatPrettyWatchEvent(incompleteEvent, { color: false });
  const incColor = formatPrettyWatchEvent(incompleteEvent, { color: true });
  assert.equal(incPlain.includes("\x1b["), false);
  assert.equal(incColor.includes("\x1b["), true);
  assert.equal(stripAnsi(incColor), incPlain);
  assert.ok(incPlain.includes("#4 [initial]"));
  assert.ok(incPlain.includes("[INCOMPLETE]"));
  assert.ok(incPlain.includes("0/0"));
  assert.ok(incPlain.includes("5ms"));

  assert.equal(
    formatWatchEvent(failEvent),
    "run #3 [change] gate=fail score=0.500 files=2 newlyFixed=inv-fixed newlyBroken=inv-broken nextSlice=web-flows",
    "existing formatWatchEvent output must remain 100% unchanged"
  );
});

test("Cycle 8 watch: native targets/vars/mode/concurrency forwarding and TARGET_MISSING validation", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = contractWith([inv("a", "api", "http"), inv("b", "cli", "command")]);
  writeContract(contract, dir, { force: true });

  await assert.rejects(
    () => startWatch({ cwd: dir }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
  await assert.rejects(
    () => startWatch({ target: "   ", targets: {}, cwd: dir }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );

  const secret = ["vc", "watch", "c8", String(process.pid)].join("_");
  const seen: OracleContext[] = [];
  const fake = makeFakeWatcher();
  const handle = await startWatch(
    {
      targets: { api: "http://127.0.0.1:4200", cli: "node ./app.mjs" },
      vars: { API_TOKEN: secret },
      mode: "structural",
      concurrency: 4,
      cwd: dir,
      maxRuns: 1
    },
    {
      verifyContract: async (_contract, ctx) => {
        seen.push(ctx);
        return reportFor([["a", "pass", 1], ["b", "pass", 1]]);
      },
      fsWatch: fake.fsWatch
    }
  );
  await withTimeout(handle.done, 3000, "multi-target watch run");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].target, "");
  assert.deepEqual(seen[0].targets, { api: "http://127.0.0.1:4200", cli: "node ./app.mjs" });
  assert.deepEqual(seen[0].vars, { API_TOKEN: secret });
  assert.equal(seen[0].mode, "structural");
  assert.equal(seen[0].concurrency, 4);
});

test("Cycle 8 smart watch: selective re-run, docs-only skip, previous-failure retry, merged scoring, fallback & formatting", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const invUsers: Invariant = {
    id: "inv-users",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "GET /users",
    tags: [],
    input: { method: "GET", path: "/users" },
    expected: { status: 200 },
    tolerance: {}
  };
  const invOrders: Invariant = {
    id: "inv-orders",
    domain: "api",
    type: "http",
    severity: "hard",
    description: "GET /orders",
    tags: [],
    input: { method: "GET", path: "/orders" },
    expected: { status: 200 },
    tolerance: {}
  };
  const invCli: Invariant = {
    id: "inv-cli",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "CLI helper",
    tags: [],
    input: { command: "node src/cli.ts", args: ["--help"] },
    expected: { exitCode: 0, stdoutContains: ["Usage"] },
    tolerance: {}
  };
  const contract = contractWith([invUsers, invOrders, invCli]);
  writeContract(contract, dir, { force: true });

  // Prebuilt graph: src/users.ts imports src/user-helper.ts
  const impactGraph = new Map<string, ReadonlySet<string>>([
    ["src/users.ts", new Set(["src/user-helper.ts"])],
    ["src/user-helper.ts", new Set()]
  ]);

  const statusById = new Map<string, InvariantStatus>([
    ["inv-users", "pass"],
    ["inv-orders", "fail"],
    ["inv-cli", "pass"]
  ]);
  const verifyCalls: Array<string[] | undefined> = [];
  const events: WatchRunEvent[] = [];
  const fake = makeFakeWatcher();

  const handle = await startWatch(
    {
      target: "http://127.0.0.1:4300",
      cwd: dir,
      smart: true,
      impactGraph,
      debounceMs: 10,
      maxRuns: 5,
      onRun: (ev) => events.push(ev)
    },
    {
      verifyContract: async (c, ctx) => {
        verifyCalls.push(ctx.invariantIds ? [...ctx.invariantIds] : undefined);
        const ids = ctx.invariantIds && ctx.invariantIds.length > 0
          ? ctx.invariantIds
          : c.invariants.map((i) => i.id);
        return reportFor(ids.map((id) => [id, statusById.get(id) ?? "pass", statusById.get(id) === "pass" ? 1 : 0]));
      },
      fsWatch: fake.fsWatch
    }
  );

  // Run 1 (initial): full run establishes baseline (inv-orders failing)
  assert.equal(events.length, 1);
  assert.equal(events[0].impact, undefined);
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0], undefined);
  assert.equal(events[0].report.gate.status, "fail");

  // Run 2 (docs edit while inv-orders is failing): only previously failed inv-orders re-runs and gets fixed
  statusById.set("inv-orders", "pass");
  fake.emit("README.md");
  await waitForRun(events, 2, "docs edit with prior failure");
  assert.equal(verifyCalls.length, 2);
  assert.deepEqual(verifyCalls[1], ["inv-orders"]);
  assert.equal(events[1].impact?.docsOnly, true);
  assert.deepEqual(events[1].newlyFixed, ["inv-orders"]);
  assert.deepEqual(events[1].newlyBroken, []);
  assert.equal(events[1].report.gate.status, "pass");
  assert.deepEqual(events[1].report.results.map((r) => r.id), ["inv-users", "inv-orders", "inv-cli"]);
  assert.match(formatWatchEvent(events[1]), /smart=1\/3$/);

  // Run 3 (docs-only edit when everything passes): skips verifyContract completely, reuses lastReport
  fake.emit("docs/guide.md");
  await waitForRun(events, 3, "docs-only skip");
  assert.equal(verifyCalls.length, 2, "docs-only edit with zero prior failures must skip oracle execution");
  assert.equal(events[2].impact?.docsOnly, true);
  assert.deepEqual(events[2].impact?.selectedInvariantIds, []);
  assert.equal(events[2].report.gate.status, "pass");
  assert.deepEqual(events[2].newlyFixed, []);
  assert.deepEqual(events[2].newlyBroken, []);
  assert.match(formatWatchEvent(events[2]), /smart=docs-only$/);
  const docsPrettyPlain = formatPrettyWatchEvent(events[2], { color: false });
  const docsPrettyColor = formatPrettyWatchEvent(events[2], { color: true });
  assert.equal(docsPrettyPlain.includes("\x1b["), false);
  assert.equal(docsPrettyColor.includes("\x1b["), true);
  assert.ok(docsPrettyPlain.includes("smart=docs-only"));

  // Run 4 (transitive helper edit -> inv-users breaks): runs ONLY inv-users, merges in contract order
  statusById.set("inv-users", "fail");
  fake.emit("src/user-helper.ts");
  await waitForRun(events, 4, "targeted transitive edit");
  assert.equal(verifyCalls.length, 3);
  assert.deepEqual(verifyCalls[2], ["inv-users"]);
  assert.equal(events[3].impact?.fallbackToFull, false);
  assert.deepEqual(events[3].newlyBroken, ["inv-users"]);
  assert.equal(events[3].report.gate.status, "fail");
  assert.deepEqual(events[3].report.results.map((r) => r.id), ["inv-users", "inv-orders", "inv-cli"]);
  assert.match(formatWatchEvent(events[3]), /smart=1\/3$/);

  // Run 5 (global config edit package.json): fail-closed full run
  statusById.set("inv-users", "pass");
  fake.emit("package.json");
  await withTimeout(handle.done, 3000, "global config fallback run");
  assert.equal(events.length, 5);
  assert.equal(verifyCalls.length, 4);
  assert.equal(verifyCalls[3], undefined, "fallbackToFull must run full verification without invariantIds restriction");
  assert.equal(events[4].impact?.fallbackToFull, true);
  assert.equal(events[4].impact?.fallbackReason, "global_config");
  assert.deepEqual(events[4].newlyFixed, ["inv-users"]);
  assert.equal(events[4].report.gate.status, "pass");
  assert.match(formatWatchEvent(events[4]), /smart=full\(global_config\)$/);
  assert.ok(formatPrettyWatchEvent(events[4], { color: false }).includes("smart=full(global_config)"));

  // Runtime vars redaction in watch formatters
  const secret = ["vc", "watchfmt", "c8", String(process.pid)].join("_");
  const leakyEvent: WatchRunEvent = {
    ...events[4],
    newlyFixed: [`inv-${secret}`]
  };
  assert.equal(formatWatchEvent(leakyEvent, { vars: { TOK: secret } }).includes(secret), false);
  assert.equal(formatPrettyWatchEvent(leakyEvent, { color: false, vars: { TOK: secret } }).includes(secret), false);
});

test("Cycle 8 smart watch: intersects selected invariants with active sliceIds cleanly", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const contract = contractWith([
    {
      id: "inv-users",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /users",
      tags: [],
      input: { method: "GET", path: "/users" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-orders",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /orders",
      tags: [],
      input: { method: "GET", path: "/orders" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI helper",
      tags: [],
      input: { command: "node src/cli.ts", args: ["--help"] },
      expected: { exitCode: 0, stdoutContains: ["Usage"] },
      tolerance: {}
    }
  ]);
  contract.slices = [
    { id: "api-slice", title: "API", invariantIds: ["inv-users", "inv-orders"], status: "pending" },
    { id: "cli-slice", title: "CLI", invariantIds: ["inv-cli"], status: "pending" }
  ];
  writeContract(contract, dir, { force: true });

  const calls: Array<string[] | undefined> = [];
  const events: WatchRunEvent[] = [];
  const fake = makeFakeWatcher();
  const handle = await startWatch(
    {
      target: "http://127.0.0.1:4301",
      cwd: dir,
      sliceIds: ["api-slice"],
      smart: true,
      debounceMs: 10,
      maxRuns: 3,
      onRun: (ev) => events.push(ev)
    },
    {
      verifyContract: async (_c, ctx) => {
        calls.push(ctx.invariantIds ? [...ctx.invariantIds] : undefined);
        return reportFor((ctx.invariantIds ?? []).map((id) => [id, "pass", 1]));
      },
      fsWatch: fake.fsWatch
    }
  );

  assert.deepEqual(calls[0], ["inv-users", "inv-orders"]);

  // Edit out-of-slice file src/cli.ts -> intersection with api-slice is empty -> skips verify
  fake.emit("src/cli.ts");
  await waitForRun(events, 2, "out-of-slice edit");
  assert.equal(calls.length, 1, "out-of-slice edit must skip verification");

  // Edit in-slice file src/users.ts -> runs only inv-users
  fake.emit("src/users.ts");
  await withTimeout(handle.done, 3000, "in-slice targeted edit");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["inv-users"]);
  assert.deepEqual(events[2].report.results.map((r) => r.id), ["inv-users", "inv-orders"]);
});

test("Cycle 12 smart watch: skipped invariants do not trigger docs-only re-runs and pluginRegistry is forwarded", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const contract = contractWith([inv("inv-pass", "cli", "command"), inv("inv-skip", "web", "web_route")]);
  writeContract(contract, dir, { force: true });

  const seenPluginRegistries: unknown[] = [];
  const fake = makeFakeWatcher();
  const events: WatchRunEvent[] = [];
  const fakeRegistry = { marker: "custom-watch-registry" } as unknown as NonNullable<Parameters<typeof startWatch>[0]["pluginRegistry"]>;

  const handle = await startWatch(
    {
      target: "demo",
      cwd: dir,
      smart: true,
      pluginRegistry: fakeRegistry,
      debounceMs: 10,
      maxRuns: 2,
      onRun: (ev) => events.push(ev)
    },
    {
      verifyContract: async (_c, ctx) => {
        seenPluginRegistries.push(ctx.pluginRegistry);
        return reportFor([
          ["inv-pass", "pass", 1],
          ["inv-skip", "skipped", 0]
        ]);
      },
      fsWatch: fake.fsWatch
    }
  );

  assert.equal(events.length, 1);
  assert.equal(seenPluginRegistries.length, 1);
  assert.equal(seenPluginRegistries[0], fakeRegistry);

  // Docs-only edit with only pass/skipped baseline must skip verifyContract completely
  fake.emit("README.md");
  await withTimeout(handle.done, 3000, "docs-only skip with skipped invariant");
  assert.equal(events.length, 2);
  assert.equal(seenPluginRegistries.length, 1, "skipped invariant must not be treated as a previous failure");
  assert.equal(events[1].impact?.docsOnly, true);
  assert.deepEqual(events[1].impact?.selectedInvariantIds, []);
  assert.match(formatWatchEvent(events[1]), /smart=docs-only$/);
});

