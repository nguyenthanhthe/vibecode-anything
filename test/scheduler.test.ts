import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  DEFAULT_VERIFY_CONCURRENCY,
  MAX_VERIFY_CONCURRENCY,
  normalizeConcurrency,
  runBoundedParallel
} from "../dist/core/scheduler.js";
import { VibecodeError } from "../dist/core/errors.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("normalizeConcurrency accepts defaults and integers in [1, MAX_VERIFY_CONCURRENCY]", () => {
  assert.equal(DEFAULT_VERIFY_CONCURRENCY, 1);
  assert.equal(MAX_VERIFY_CONCURRENCY, 8);
  assert.equal(normalizeConcurrency(undefined), DEFAULT_VERIFY_CONCURRENCY);
  assert.equal(normalizeConcurrency(null), DEFAULT_VERIFY_CONCURRENCY);

  for (let n = 1; n <= MAX_VERIFY_CONCURRENCY; n++) {
    assert.equal(normalizeConcurrency(n), n);
  }
});

test("normalizeConcurrency rejects invalid values with VibecodeError(CONFIG_INVALID)", async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const invalidValues: unknown[] = [
    0,
    -1,
    -2,
    MAX_VERIFY_CONCURRENCY + 1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    "4",
    "",
    true,
    false,
    {},
    [],
    circular,
    Symbol("4"),
    4n
  ];

  for (const raw of invalidValues) {
    assert.throws(
      () => normalizeConcurrency(raw),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `expected CONFIG_INVALID for ${String(raw)}`
    );
  }

  // runBoundedParallel validates concurrency even on an empty list.
  await assert.rejects(
    () => runBoundedParallel([], async () => 1, { concurrency: 0 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
  await assert.rejects(
    () => runBoundedParallel(["a"], async (x) => x, { concurrency: 9 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
});

test("runBoundedParallel handles empty list, single item, and sequential concurrency=1 in exact order", async () => {
  let called = 0;
  const empty = await runBoundedParallel([], async () => {
    called++;
    return "never";
  });
  assert.deepEqual(empty, []);
  assert.equal(called, 0);

  const single = await runBoundedParallel(["only"], async (item, index) => `${index}:${item}`, {
    concurrency: 4
  });
  assert.deepEqual(single, ["0:only"]);

  const trace: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const sequential = await runBoundedParallel(
    ["a", "b", "c", "d"],
    async (item, index) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      trace.push(`start:${index}`);
      await sleep(10);
      trace.push(`end:${index}`);
      inFlight--;
      return `${index}:${item}`;
    },
    { concurrency: 1 }
  );

  assert.deepEqual(sequential, ["0:a", "1:b", "2:c", "3:d"]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(trace, [
    "start:0",
    "end:0",
    "start:1",
    "end:1",
    "start:2",
    "end:2",
    "start:3",
    "end:3"
  ]);
});

test("runBoundedParallel preserves 100% deterministic input order under reverse-skewed delays", async () => {
  const items = [0, 1, 2, 3, 4, 5, 6, 7];
  // Earlier items sleep much longer than later items so completion order is heavily scrambled.
  const delaysMs = [90, 75, 60, 45, 30, 20, 10, 5];
  const completionOrder: number[] = [];

  const results = await runBoundedParallel(
    items,
    async (item, index) => {
      await sleep(delaysMs[index]);
      completionOrder.push(index);
      return { item, index, tag: `inv-${item}` };
    },
    { concurrency: 4 }
  );

  assert.deepEqual(
    results,
    items.map((item, index) => ({ item, index, tag: `inv-${item}` }))
  );
  // Prove items actually completed out of order while output stayed strictly ordered.
  assert.notDeepEqual(completionOrder, items);
});

test("runBoundedParallel enforces peak concurrency bound across 20 tasks with concurrency=3", async () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  let inFlight = 0;
  let maxInFlight = 0;

  const results = await runBoundedParallel(
    items,
    async (item) => {
      inFlight++;
      if (inFlight > maxInFlight) {
        maxInFlight = inFlight;
      }
      await sleep(15);
      inFlight--;
      return item * 2;
    },
    { concurrency: 3 }
  );

  assert.equal(inFlight, 0);
  assert.ok(maxInFlight <= 3, `expected maxInFlight <= 3, got ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `expected maxInFlight >= 2, got ${maxInFlight}`);
  assert.deepEqual(
    results,
    items.map((i) => i * 2)
  );
});

test("runBoundedParallel achieves real wall-clock speedup (8 x 40ms at concurrency=4 < 320ms serial)", async () => {
  const items = Array.from({ length: 8 }, (_, i) => i);
  const started = performance.now();

  const results = await runBoundedParallel(
    items,
    async (item) => {
      await sleep(40);
      return item;
    },
    { concurrency: 4 }
  );

  const elapsedMs = performance.now() - started;
  assert.deepEqual(results, items);
  assert.ok(
    elapsedMs < 260,
    `expected parallel 8x40ms at concurrency=4 to beat serial 320ms clearly, took ${elapsedMs.toFixed(1)}ms`
  );
});

test("runBoundedParallel stops pulling queued tasks on error, awaits in-flight siblings cleanly, and rejects with failing task error", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const startedIndices: number[] = [];
    const settledIndices: number[] = [];
    const boom = new Error("task #2 exploded");

    await assert.rejects(
      () =>
        runBoundedParallel(
          Array.from({ length: 10 }, (_, i) => i),
          async (_item, index) => {
            startedIndices.push(index);
            if (index === 2) {
              await sleep(10);
              throw boom;
            }
            // Active siblings (#0, #1) finish well after task #2 fails.
            await sleep(60);
            settledIndices.push(index);
            return index;
          },
          { concurrency: 3 }
        ),
      (err: unknown) => err === boom
    );

    // Cursor stopped after the initial 3 in-flight tasks; queued tasks #3..#9 never started.
    assert.deepEqual(startedIndices.sort((a, b) => a - b), [0, 1, 2]);
    // Both in-flight sibling tasks settled BEFORE runBoundedParallel rejected.
    assert.deepEqual(settledIndices.sort((a, b) => a - b), [0, 1]);

    // Give microtask/timer queue a tick to surface any stray unhandled rejections.
    await sleep(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("runBoundedParallel settles concurrent sibling rejections without unhandledRejection and picks lowest-index error", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const err0 = new Error("task #0 failed later");
    const err2 = new Error("task #2 failed earlier");
    let task0Rejected = false;
    const startedIndices: number[] = [];

    await assert.rejects(
      () =>
        runBoundedParallel(
          [0, 1, 2, 3, 4, 5],
          async (_item, index) => {
            startedIndices.push(index);
            if (index === 2) {
              await sleep(10);
              throw err2;
            }
            if (index === 0) {
              await sleep(50);
              task0Rejected = true;
              throw err0;
            }
            await sleep(30);
            return index;
          },
          { concurrency: 3 }
        ),
      (err: unknown) => err === err0
    );

    assert.equal(task0Rejected, true);
    assert.deepEqual(startedIndices.sort((a, b) => a - b), [0, 1, 2]);

    await sleep(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("runBoundedParallel handles synchronous worker throws and preserves undefined results", async () => {
  const syncErr = new Error("sync boom");
  const started: number[] = [];

  await assert.rejects(
    () =>
      runBoundedParallel(
        [0, 1, 2, 3],
        (item) => {
          started.push(item);
          if (item === 0) {
            throw syncErr;
          }
          return Promise.resolve(item);
        },
        { concurrency: 3 }
      ),
    (err: unknown) => err === syncErr
  );
  // First lane threw synchronously before subsequent lanes even started.
  assert.deepEqual(started, [0]);

  // Falsy thrown values (e.g. undefined) still propagate as rejections, never silently swallowed.
  let caughtFalsy = false;
  let caughtValue: unknown = "sentinel";
  try {
    await runBoundedParallel(
      [0, 1, 2],
      async (item) => {
        if (item === 1) {
          throw undefined;
        }
        return item;
      },
      { concurrency: 2 }
    );
  } catch (err: unknown) {
    caughtFalsy = true;
    caughtValue = err;
  }
  assert.equal(caughtFalsy, true);
  assert.equal(caughtValue, undefined);

  const voidResults = await runBoundedParallel(
    [1, 2, 3],
    async () => undefined,
    { concurrency: 8 }
  );
  assert.equal(voidResults.length, 3);
  assert.deepEqual(voidResults, [undefined, undefined, undefined]);
  assert.equal(0 in voidResults && 1 in voidResults && 2 in voidResults, true);
});
