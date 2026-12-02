import type { Diagnostic, VibecodeErrorOptions } from "./types.js";

/**
 * Structured error envelope shared by every vibecode-anything module.
 *
 * Every module throws (or returns) diagnostics shaped like:
 *   { code, message, adapter?, installHint?, fallbackHint?, details? }
 */
export class VibecodeError extends Error {
  readonly code: string;
  readonly adapter?: string;
  readonly installHint?: string;
  readonly fallbackHint?: string;
  readonly details?: unknown;

  constructor(code: string, message: string, options: VibecodeErrorOptions = {}) {
    super(message);
    this.name = "VibecodeError";
    this.code = code;
    if (options.adapter) this.adapter = options.adapter;
    if (options.installHint) this.installHint = options.installHint;
    if (options.fallbackHint) this.fallbackHint = options.fallbackHint;
    if (options.details !== undefined) this.details = options.details;
  }

  toJSON(): Diagnostic {
    return {
      code: this.code,
      message: this.message,
      ...(this.adapter ? { adapter: this.adapter } : {}),
      ...(this.installHint ? { installHint: this.installHint } : {}),
      ...(this.fallbackHint ? { fallbackHint: this.fallbackHint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {})
    };
  }
}

export const ERROR_CODES = Object.freeze({
  CONTRACT_INVALID: "CONTRACT_INVALID",
  CONTRACT_NOT_FOUND: "CONTRACT_NOT_FOUND",
  ADAPTER_MISSING: "ADAPTER_MISSING",
  ADAPTER_DEGRADED: "ADAPTER_DEGRADED",
  TARGET_MISSING: "TARGET_MISSING",
  EXEC_TIMEOUT: "EXEC_TIMEOUT",
  UNSUPPORTED_FORMAT: "UNSUPPORTED_FORMAT",
  BRIDGE_FORMAT_ERROR: "BRIDGE_FORMAT_ERROR"
} as const);

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

/** Extract an error code property from an unknown thrown value, if present. */
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/** Serialize any thrown value into the standard diagnostic envelope. */
export function toDiagnostic(error: unknown): Diagnostic {
  if (error instanceof VibecodeError) return error.toJSON();
  if (error && typeof error === "object" && "message" in error) {
    const rec = error as { code?: unknown; message?: unknown };
    if (typeof rec.message === "string") {
      return {
        code: typeof rec.code === "string" && rec.code ? rec.code : "INTERNAL_ERROR",
        message: rec.message
      };
    }
  }
  return { code: "INTERNAL_ERROR", message: String(error) };
}
