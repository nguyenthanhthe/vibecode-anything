import { VibecodeError } from "./errors.js";

/** Default sequential execution concurrency for invariant verification. */
export const DEFAULT_VERIFY_CONCURRENCY = 1;

/** Hard upper bound on concurrent worker lanes to avoid resource thrashing. */
export const MAX_VERIFY_CONCURRENCY = 8;

export interface BoundedParallelOptions {
  /** Maximum number of concurrent in-flight workers (1..MAX_VERIFY_CONCURRENCY). */
  concurrency?: number;
}

function describeInvalidValue(raw: unknown): string {
  if (typeof raw === "number") return String(raw);
  if (typeof raw === "string") return JSON.stringify(raw.length > 120 ? `${raw.slice(0, 120)}...` : raw);
  if (typeof raw === "bigint") return `${raw}n`;
  if (typeof raw === "boolean" || typeof raw === "symbol") return String(raw);
  try {
    const json = JSON.stringify(raw);
    if (json !== undefined) return json.length > 120 ? `${json.slice(0, 120)}...` : json;
  } catch {
    // Fall through to safe stringification for circular/proxy/null-prototype objects.
  }
  try {
    const s = String(raw);
    return s.length > 120 ? `${s.slice(0, 120)}...` : s;
  } catch {
    return "[Unserializable]";
  }
}

/**
 * Validate and normalize a concurrency setting.
 * Defaults `undefined` and `null` to `DEFAULT_VERIFY_CONCURRENCY` (1).
 * Rejects non-integers, non-finite numbers, values outside `[1, MAX_VERIFY_CONCURRENCY]`,
 * and non-numeric inputs with `VibecodeError("CONFIG_INVALID")`.
 */
export function normalizeConcurrency(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return DEFAULT_VERIFY_CONCURRENCY;
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isSafeInteger(raw) ||
    raw < 1 ||
    raw > MAX_VERIFY_CONCURRENCY
  ) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid verify concurrency ${describeInvalidValue(raw)}: expected an integer between 1 and ${MAX_VERIFY_CONCURRENCY}.`,
      { details: { concurrency: raw, min: 1, max: MAX_VERIFY_CONCURRENCY } }
    );
  }
  return raw;
}

/**
 * Run an async `worker` over `items` with at most `concurrency` in-flight executions,
 * preserving deterministic input order in the returned array regardless of completion jitter.
 *
 * Fail-safe propagation: when any worker throws, no further queued items are pulled,
 * all already-started in-flight workers are awaited to settle cleanly (zero unhandled
 * rejections), and the lowest-index error is rethrown.
 */
export async function runBoundedParallel<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options?: BoundedParallelOptions
): Promise<R[]> {
  if (options !== undefined && options !== null && typeof options !== "object") {
    throw new VibecodeError("CONFIG_INVALID", `Invalid scheduler options ${describeInvalidValue(options)}: expected an object.`);
  }
  const concurrency = normalizeConcurrency(options?.concurrency);
  if (!Array.isArray(items)) {
    throw new VibecodeError("CONFIG_INVALID", "runBoundedParallel requires an array of items.");
  }
  if (typeof worker !== "function") {
    throw new VibecodeError("CONFIG_INVALID", "runBoundedParallel requires a worker function.");
  }
  const total = items.length;
  if (total === 0) {
    return [];
  }

  const results = new Array<R>(total);

  // Fast path: strictly sequential execution with zero lane/Promise.all overhead.
  if (concurrency === 1 || total === 1) {
    for (let i = 0; i < total; i++) {
      results[i] = await worker(items[i], i);
    }
    return results;
  }

  const workerCount = Math.min(concurrency, total);
  let cursor = 0;
  let active = workerCount;
  let aborted = false;
  let hasError = false;
  let firstErrorIndex = total;
  let firstError: unknown;

  return new Promise<R[]>((resolve, reject) => {
    const finishLane = (): void => {
      if (--active === 0) {
        if (hasError) {
          reject(firstError);
        } else {
          resolve(results);
        }
      }
    };

    const recordError = (idx: number, err: unknown): void => {
      aborted = true;
      if (!hasError || idx < firstErrorIndex) {
        hasError = true;
        firstErrorIndex = idx;
        firstError = err;
      }
      finishLane();
    };

    // Each lane reuses a single pair of settlement callbacks across all items it pulls,
    // avoiding per-item closures, async-frame suspensions, and Promise.all overhead.
    for (let lane = 0; lane < workerCount; lane++) {
      let currentIdx = -1;
      let awaiting = false;

      const onFulfill = (value: R): void => {
        if (!awaiting) return;
        awaiting = false;
        results[currentIdx] = value;
        pump();
      };

      const onReject = (err: unknown): void => {
        if (!awaiting) return;
        awaiting = false;
        recordError(currentIdx, err);
      };

      const pump = (): void => {
        while (!aborted) {
          const idx = cursor;
          if (idx >= total) {
            finishLane();
            return;
          }
          cursor = idx + 1;
          currentIdx = idx;
          let ret: Promise<R> | R;
          try {
            ret = worker(items[idx], idx);
            if (ret instanceof Promise && ret.then === Promise.prototype.then) {
              awaiting = true;
              ret.then(onFulfill, onReject);
              return;
            }
            if (
              ret !== null &&
              (typeof ret === "object" || typeof ret === "function") &&
              typeof (ret as PromiseLike<R>).then === "function"
            ) {
              awaiting = true;
              Promise.resolve(ret).then(onFulfill, onReject);
              return;
            }
          } catch (err: unknown) {
            recordError(idx, err);
            return;
          }
          results[idx] = ret as R;
        }
        finishLane();
      };

      pump();
    }
  });
}
