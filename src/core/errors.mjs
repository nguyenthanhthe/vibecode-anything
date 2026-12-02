/**
 * Structured error envelope shared by every vibecode-anything module.
 *
 * Every module throws (or returns) diagnostics shaped like:
 *   { code, message, adapter?, installHint?, fallbackHint?, details? }
 */
export class VibecodeError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "VibecodeError";
    this.code = code;
    if (options.adapter) this.adapter = options.adapter;
    if (options.installHint) this.installHint = options.installHint;
    if (options.fallbackHint) this.fallbackHint = options.fallbackHint;
    if (options.details !== undefined) this.details = options.details;
  }

  toJSON() {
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
});

/** Serialize any thrown value into the standard diagnostic envelope. */
export function toDiagnostic(error) {
  if (error instanceof VibecodeError) return error.toJSON();
  if (error && typeof error === "object" && typeof error.message === "string") {
    return { code: error.code || "INTERNAL_ERROR", message: error.message };
  }
  return { code: "INTERNAL_ERROR", message: String(error) };
}
