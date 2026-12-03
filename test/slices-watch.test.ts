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
import { formatWatchEvent, startWatch } from "../dist/core/watch.js";
import type {
  ContractSlice,
  ContractV02,
  Invariant,
  InvariantResult,
  InvariantStatus,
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
      const timer = setTimeout(resolve, 5);
      timer.unref?.();
    });
  }
  if (events.length < count) throw new Error(`timeout waiting for ${label}`);
  return events[count - 1];
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-watch-"));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
      timer.unref?.();
    })
  ]);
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
    const timer = setTimeout(resolve, 60);
    timer.unref?.();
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
    const timer = setTimeout(resolve, 30);
    timer.unref?.();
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
