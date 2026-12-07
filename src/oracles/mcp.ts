/**
 * Zero-dependency MCP (Model Context Protocol) stdio verification oracle.
 *
 * Verifies `mcp_protocol` invariants across `handshake`, `list_tools`, `list_resources`,
 * `list_prompts`, `rpc`, and `raw` operations with order-insensitive catalog/schema checks,
 * stdout hygiene & prototype-pollution enforcement, `{{vars.*}}` interpolation, secret
 * redaction, deterministic metrics, and guaranteed process-tree cleanup.
 */

import crypto from "node:crypto";
import path from "node:path";
import { formatCommandSpecForDisplay } from "../core/config.js";
import { diffJsonSubset, normalizeText } from "../core/diff.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import { connectMcpClient, extractMcpText } from "../core/mcp-client.js";
import { queryJsonPath, validateJsonSchema } from "../core/schema.js";
import {
  STRICT_CONTROL_CHARS_RE,
  collectJsonSecrets,
  collectSecretValue,
  defineOwnProp,
  interpolateRuntimeVars,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  isSensitiveKeyName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText
} from "../core/security.js";
import { redactRuntimeVars, resolveTargetForInvariant } from "../core/target-map.js";
import type {
  Invariant,
  JsonSchema,
  McpClient,
  McpProtocolExpected,
  McpProtocolInput,
  McpProtocolOp,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps,
  VerifyMode
} from "../core/types.js";

export type { McpProtocolInput, McpProtocolExpected };

const MAX_RUNTIME_DEPTH = 32;
const MAX_SCHEMA_CMP_DEPTH = 16;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);
const HTTP_OR_WS_URL_RE = /^(?:https?|wss?):\/\//i;

function hasRuntimeVars(ctx: OracleContext): ctx is OracleContext & { vars: Record<string, string> } {
  return Boolean(ctx.vars && typeof ctx.vars === "object" && Object.keys(ctx.vars).length > 0);
}

function normalizeJsonLeaves(
  value: unknown,
  modes: readonly string[],
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (modes.length === 0) return value;
  if (typeof value === "string") {
    return normalizeText(value, modes);
  }
  if (value === null || typeof value !== "object" || depth >= MAX_RUNTIME_DEPTH || seen.has(value)) {
    return value;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeJsonLeaves(item, modes, depth + 1, seen));
    }
    if (!isPlainObjectSafe(value)) return value;
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      defineOwnProp(out, key, normalizeJsonLeaves(desc.value, modes, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function stableStringify(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (depth > MAX_RUNTIME_DEPTH) return "null";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, depth + 1, seen)).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => !isForbiddenObjectKey(k) && rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k], depth + 1, seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function sha256Stable(value: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(value), "utf8").digest("hex");
}

function normalizeSchemaTypes(t: unknown): string[] {
  if (typeof t === "string" && t.length > 0) return [t];
  if (Array.isArray(t)) {
    return [...new Set(t.filter((x): x is string => typeof x === "string" && x.length > 0))].sort();
  }
  return [];
}

function compareStringSets(
  expected: readonly string[],
  actual: readonly string[],
  mode: VerifyMode
): { missing: string[]; extra: string[] } {
  const expSet = new Set(expected);
  const actSet = new Set(actual);
  const missing = [...expSet].filter((x) => !actSet.has(x)).sort();
  const extra = mode === "exact" ? [...actSet].filter((x) => !expSet.has(x)).sort() : [];
  return { missing, extra };
}

function matchBranchSets(
  expBranches: readonly unknown[],
  actBranches: readonly unknown[],
  mode: VerifyMode,
  depth: number
): boolean {
  const n = expBranches.length;
  const m = actBranches.length;
  if (mode === "exact" ? m !== n : m < n) return false;
  if (n === 0) return true;
  if (n > 24 || m > 24) {
    // Fallback to canonical sorted comparison for large branch sets
    const expNorm = expBranches.map((b) => stableStringify(b)).sort();
    const actNorm = actBranches.map((b) => stableStringify(b)).sort();
    if (mode === "exact") {
      return expNorm.every((v, idx) => v === actNorm[idx]);
    }
    const actSet = new Set(actNorm);
    return expNorm.every((v) => actSet.has(v));
  }

  const adj: number[][] = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    const expB = isPlainObjectSafe(expBranches[i]) ? (expBranches[i] as JsonSchema) : null;
    for (let j = 0; j < m; j++) {
      const actB = isPlainObjectSafe(actBranches[j]) ? (actBranches[j] as JsonSchema) : null;
      if (expB && actB) {
        if (compareMcpInputSchema(expB, actB, "$branch", mode, depth + 1).length === 0) {
          row.push(j);
        }
      } else if (stableStringify(expBranches[i]) === stableStringify(actBranches[j])) {
        row.push(j);
      }
    }
    if (row.length === 0) return false;
    adj.push(row);
  }

  // Standard Kuhn bipartite matching ensures distinct branch pairing regardless of order
  const matchRight = new Array<number>(m).fill(-1);
  const tryAugment = (u: number, seen: boolean[]): boolean => {
    for (const v of adj[u]) {
      if (seen[v]) continue;
      seen[v] = true;
      if (matchRight[v] === -1 || tryAugment(matchRight[v], seen)) {
        matchRight[v] = u;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < n; i++) {
    if (!tryAugment(i, new Array<boolean>(m).fill(false))) return false;
  }
  return true;
}

function compareMcpInputSchema(
  exp: JsonSchema,
  act: JsonSchema | undefined,
  label: string,
  mode: VerifyMode,
  depth = 0
): string[] {
  if (depth > MAX_SCHEMA_CMP_DEPTH) return [];
  if (!act || !isPlainObjectSafe(act)) {
    return [`${label}: missing actual inputSchema`];
  }
  const issues: string[] = [];

  const expTypes = normalizeSchemaTypes(exp.type);
  if (expTypes.length > 0) {
    const actTypes = normalizeSchemaTypes(act.type);
    if (stableStringify(expTypes) !== stableStringify(actTypes)) {
      issues.push(`${label}.type expected ${JSON.stringify(exp.type)}, got ${JSON.stringify(act.type)}`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(exp, "const")) {
    if (stableStringify(exp.const) !== stableStringify(act.const)) {
      issues.push(`${label}.const expected ${stableStringify(exp.const)}, got ${stableStringify(act.const)}`);
    }
  }

  if (Array.isArray(exp.enum)) {
    if (!Array.isArray(act.enum)) {
      issues.push(`${label}.enum missing in actual schema`);
    } else {
      const expVals = exp.enum.map((v) => stableStringify(v));
      const actVals = act.enum.map((v) => stableStringify(v));
      const { missing, extra } = compareStringSets(expVals, actVals, mode);
      if (missing.length > 0) issues.push(`${label}.enum missing ${missing.join(", ")}`);
      if (extra.length > 0) issues.push(`${label}.enum unexpected ${extra.join(", ")}`);
    }
  }

  if (Array.isArray(exp.required)) {
    const expReq = exp.required.filter((x): x is string => typeof x === "string");
    const actReq = Array.isArray(act.required) ? act.required.filter((x): x is string => typeof x === "string") : [];
    const { missing, extra } = compareStringSets(expReq, actReq, mode);
    if (missing.length > 0) issues.push(`${label}.required missing [${missing.join(", ")}]`);
    if (extra.length > 0) issues.push(`${label}.required unexpected [${extra.join(", ")}]`);
  }

  if (isPlainObjectSafe(exp.properties)) {
    if (!isPlainObjectSafe(act.properties)) {
      issues.push(`${label}.properties missing in actual schema`);
    } else {
      const expPropKeys = Object.keys(exp.properties).filter((k) => !isForbiddenObjectKey(k));
      const actPropKeys = Object.keys(act.properties).filter((k) => !isForbiddenObjectKey(k));
      const actSet = new Set(actPropKeys);
      for (const propKey of expPropKeys) {
        if (!actSet.has(propKey)) {
          issues.push(`${label}.properties.${propKey} missing`);
          continue;
        }
        const expSub = exp.properties[propKey];
        const actSub = act.properties[propKey];
        if (isPlainObjectSafe(expSub)) {
          issues.push(
            ...compareMcpInputSchema(
              expSub as JsonSchema,
              isPlainObjectSafe(actSub) ? (actSub as JsonSchema) : undefined,
              `${label}.properties.${propKey}`,
              mode,
              depth + 1
            )
          );
        }
      }
      if (mode === "exact") {
        const expSet = new Set(expPropKeys);
        const extraProps = actPropKeys.filter((k) => !expSet.has(k)).sort();
        if (extraProps.length > 0) {
          issues.push(`${label}.properties unexpected [${extraProps.join(", ")}]`);
        }
      }
    }
  }

  if (exp.items !== undefined) {
    if (Array.isArray(exp.items)) {
      if (!Array.isArray(act.items) || (mode === "exact" ? act.items.length !== exp.items.length : act.items.length < exp.items.length)) {
        issues.push(`${label}.items tuple schema mismatch`);
      } else {
        for (let i = 0; i < exp.items.length; i++) {
          const eItem = exp.items[i];
          const aItem = act.items[i];
          if (isPlainObjectSafe(eItem)) {
            issues.push(
              ...compareMcpInputSchema(
                eItem as JsonSchema,
                isPlainObjectSafe(aItem) ? (aItem as JsonSchema) : undefined,
                `${label}.items[${i}]`,
                mode,
                depth + 1
              )
            );
          }
        }
      }
    } else if (isPlainObjectSafe(exp.items)) {
      issues.push(
        ...compareMcpInputSchema(
          exp.items as JsonSchema,
          isPlainObjectSafe(act.items) ? (act.items as JsonSchema) : undefined,
          `${label}.items`,
          mode,
          depth + 1
        )
      );
    }
  }

  for (const combKey of ["anyOf", "oneOf", "allOf"] as const) {
    const expBranches = exp[combKey];
    if (!Array.isArray(expBranches)) continue;
    const actBranches = act[combKey];
    if (!Array.isArray(actBranches)) {
      issues.push(`${label}.${combKey} missing in actual schema`);
      continue;
    }
    if (!matchBranchSets(expBranches, actBranches, mode, depth)) {
      issues.push(`${label}.${combKey} branches do not match expected schema`);
    }
  }

  if (mode === "exact") {
    const scalarConstraints = [
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minItems",
      "maxItems",
      "uniqueItems",
      "minLength",
      "maxLength",
      "pattern",
      "format"
    ] as const;
    for (const key of scalarConstraints) {
      if (Object.prototype.hasOwnProperty.call(exp, key) && exp[key] !== undefined) {
        if (stableStringify(exp[key]) !== stableStringify(act[key])) {
          issues.push(`${label}.${key} expected ${JSON.stringify(exp[key])}, got ${JSON.stringify(act[key])}`);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(exp, "additionalProperties") && exp.additionalProperties !== undefined) {
      if (typeof exp.additionalProperties === "boolean") {
        if (act.additionalProperties !== exp.additionalProperties) {
          issues.push(
            `${label}.additionalProperties expected ${JSON.stringify(exp.additionalProperties)}, got ${JSON.stringify(act.additionalProperties)}`
          );
        }
      } else if (isPlainObjectSafe(exp.additionalProperties)) {
        issues.push(
          ...compareMcpInputSchema(
            exp.additionalProperties as JsonSchema,
            isPlainObjectSafe(act.additionalProperties) ? (act.additionalProperties as JsonSchema) : undefined,
            `${label}.additionalProperties`,
            mode,
            depth + 1
          )
        );
      }
    }
  }

  return issues;
}

function checkRpcCodeMatch(actualCode: number, expectedCode: number | number[]): boolean {
  const accepted = Array.isArray(expectedCode) ? expectedCode : [expectedCode];
  return accepted.includes(actualCode);
}

function scrubOutcomeText(text: string, vars: Record<string, string> | undefined, secrets: ReadonlySet<string>): string {
  const spanScrubbed = secrets.size > 0 ? redactSecretSpans(String(text ?? ""), secrets) : String(text ?? "");
  return vars ? redactRuntimeVars(spanScrubbed, vars) : redactSensitiveText(spanScrubbed);
}

function scrubOutcomeDeep<T>(value: T, vars: Record<string, string> | undefined, secrets: ReadonlySet<string>): T {
  const redacted = redactDeepValue(value, {
    maxDepth: MAX_RUNTIME_DEPTH,
    redactText: (s) => scrubOutcomeText(s, vars, secrets),
    sensitiveKeyMode: "value",
    sensitivePathAware: true,
    preserveKeys: PRESERVE_HASH_KEYS
  });
  return redacted as T;
}

function scrubThrownError(err: unknown, vars: Record<string, string> | undefined, secrets: ReadonlySet<string>): Error {
  const msg = scrubOutcomeText(errorMessage(err), vars, secrets);
  if (err instanceof VibecodeError) {
    return new VibecodeError(err.code, msg, {
      ...(err.adapter !== undefined ? { adapter: scrubOutcomeText(err.adapter, vars, secrets) } : {}),
      ...(err.installHint !== undefined ? { installHint: scrubOutcomeText(err.installHint, vars, secrets) } : {}),
      ...(err.fallbackHint !== undefined ? { fallbackHint: scrubOutcomeText(err.fallbackHint, vars, secrets) } : {}),
      ...(err.details !== undefined ? { details: scrubOutcomeDeep(err.details, vars, secrets) } : {})
    });
  }
  return new Error(msg);
}

/**
 * Verifies a single `mcp_protocol` invariant against a stdio MCP server target.
 */
export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const vars = hasRuntimeVars(ctx) ? ctx.vars : undefined;
  const secrets = new Set<string>();
  if (vars) {
    for (const v of Object.values(vars)) {
      collectSecretValue(secrets, v);
    }
  }

  const rawInput = (invariant.input || {}) as McpProtocolInput;
  if (isPlainObjectSafe(rawInput.env)) {
    for (const [k, v] of Object.entries(rawInput.env)) {
      if (typeof v === "string" && (isSensitiveKeyName(k) || redactSensitiveText(v) !== v)) {
        collectSecretValue(secrets, v, { skipVarPlaceholders: true });
      }
    }
  }
  if (rawInput.params !== undefined) {
    collectJsonSecrets(secrets, rawInput.params, { skipVarPlaceholders: true });
  }

  const resolvedTarget =
    (typeof ctx.target === "string" && ctx.target.trim()) ||
    resolveTargetForInvariant(invariant, ctx) ||
    "";
  const hasArgv = Array.isArray(ctx.targetArgv) && ctx.targetArgv.length > 0;
  const useTargetArgv =
    hasArgv && (!ctx.targets?.mcp || resolvedTarget === formatCommandSpecForDisplay(ctx.targetArgv!));

  if (!useTargetArgv && !resolvedTarget) {
    throw new VibecodeError("TARGET_MISSING", 'Missing --target "<command>" for MCP verification.');
  }
  if (resolvedTarget && STRICT_CONTROL_CHARS_RE.test(resolvedTarget)) {
    throw new VibecodeError("CONFIG_INVALID", "MCP target command must not contain control characters.");
  }
  if (resolvedTarget && HTTP_OR_WS_URL_RE.test(resolvedTarget.trim())) {
    throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
  }

  const commandTokens = useTargetArgv ? [...ctx.targetArgv!] : splitCommand(resolvedTarget);
  if (commandTokens.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "Invalid --target command for MCP verification.");
  }
  if (commandTokens.some((tok) => STRICT_CONTROL_CHARS_RE.test(tok))) {
    throw new VibecodeError("CONFIG_INVALID", "MCP target command tokens must not contain control characters.");
  }
  if (HTTP_OR_WS_URL_RE.test(commandTokens[0].trim())) {
    throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
  }

  const activeVars = vars ?? {};
  const input: McpProtocolInput = {
    ...rawInput,
    ...(rawInput.params !== undefined ? { params: interpolateRuntimeVars(rawInput.params, activeVars) } : {}),
    ...(isPlainObjectSafe(rawInput.env)
      ? { env: interpolateRuntimeVars(rawInput.env, activeVars) as Record<string, string | undefined> }
      : {}),
    ...(typeof rawInput.rawFrame === "string"
      ? { rawFrame: interpolateRuntimeVars(rawInput.rawFrame, activeVars) as string }
      : {})
  };

  if (isPlainObjectSafe(input.env)) {
    for (const [k, v] of Object.entries(input.env)) {
      if (typeof v === "string" && (isSensitiveKeyName(k) || redactSensitiveText(v) !== v)) {
        collectSecretValue(secrets, v);
      }
    }
  }
  if (input.params !== undefined) {
    collectJsonSecrets(secrets, input.params);
  }

  const expected = (invariant.expected || {}) as McpProtocolExpected;
  const mode: VerifyMode = ctx.mode ?? "exact";
  const normModes = Array.isArray(expected.normalize) ? expected.normalize : [];

  const op: McpProtocolOp =
    typeof input.op === "string" && input.op.trim()
      ? (input.op.trim() as McpProtocolOp)
      : typeof input.method === "string" && input.method.trim()
        ? "rpc"
        : typeof input.rawFrame === "string"
          ? "raw"
          : "handshake";
  const methodName = typeof input.method === "string" && input.method.trim() ? input.method.trim() : undefined;

  const rawCwdInput = typeof input.cwd === "string" ? input.cwd.trim() : "";
  if (rawCwdInput && (STRICT_CONTROL_CHARS_RE.test(rawCwdInput) || isInsideVaultDirectory(rawCwdInput))) {
    throw new VibecodeError("CONFIG_INVALID", "MCP invariant input.cwd is invalid or inside a holdout vault directory.");
  }
  const resolvedCwd = rawCwdInput && rawCwdInput !== "." ? path.resolve(ctx.cwd || process.cwd(), rawCwdInput) : ctx.cwd;
  if (resolvedCwd && isInsideVaultDirectory(resolvedCwd)) {
    throw new VibecodeError("CONFIG_INVALID", "MCP invariant cwd must not point inside a holdout vault directory.");
  }

  const clientFactory = deps.mcpClientFactory ?? connectMcpClient;
  const canPool =
    Boolean(deps.getPooledMcpClient) &&
    !deps.mcpClientFactory &&
    op !== "raw" &&
    expected.mustSurviveAfter !== true;
  const poolKey = canPool
    ? stableStringify({
        command: commandTokens,
        cwd: resolvedCwd || "",
        env: input.env || null,
        framing: input.framing || null,
        protocolVersion: input.protocolVersion || null,
        clientInfo: input.clientInfo || null
      })
    : "";

  let client: McpClient | null = null;
  let usingPooled = false;
  const failures: string[] = [];
  const diff: Record<string, unknown> = {};
  let opDurationMs = 0;
  let candidateOutputForHash: unknown = undefined;

  // For op="raw", legacy contracts placed a short raw-frame timeout (e.g. 800ms) in input.timeoutMs.
  // Never clamp initialize() or post-raw ping() below the normal startup timeout; apply rawTimeoutMs only to sendRawFrame().
  const clientTimeoutMs =
    op === "raw" && input.rawTimeoutMs === undefined && input.timeoutMs !== undefined && input.timeoutMs < 2000
      ? undefined
      : input.timeoutMs;

  const createFreshClient = async (): Promise<McpClient> =>
    await clientFactory({
      command: commandTokens,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(clientTimeoutMs !== undefined ? { timeoutMs: clientTimeoutMs } : {}),
      ...(input.framing !== undefined ? { framing: input.framing } : {}),
      ...(input.protocolVersion !== undefined ? { protocolVersion: input.protocolVersion } : {}),
      ...(input.clientInfo !== undefined ? { clientInfo: input.clientInfo } : {})
    });

  try {
    let initRes: Awaited<ReturnType<McpClient["initialize"]>>;
    if (canPool && deps.getPooledMcpClient) {
      usingPooled = true;
      client = await deps.getPooledMcpClient(poolKey, async () => {
        const c = await createFreshClient();
        const ir = await c.initialize();
        (c as unknown as { __cachedInitRes?: typeof ir }).__cachedInitRes = ir;
        return c;
      });
      const cached = (client as unknown as { __cachedInitRes?: typeof initRes }).__cachedInitRes;
      initRes = cached ?? (await client.initialize());
    } else {
      client = await createFreshClient();
      initRes = await client.initialize();
    }

    if (op === "handshake") {
      opDurationMs = initRes.durationMs;
      candidateOutputForHash = {
        protocolVersion: initRes.protocolVersion,
        capabilities: initRes.capabilities,
        ...(initRes.serverInfo ? { serverInfo: initRes.serverInfo } : {})
      };

      if (expected.protocolVersion !== undefined) {
        const accepted = Array.isArray(expected.protocolVersion)
          ? expected.protocolVersion
          : [expected.protocolVersion];
        if (!accepted.includes(initRes.protocolVersion)) {
          failures.push(
            `protocolVersion expected ${JSON.stringify(expected.protocolVersion)}, got ${JSON.stringify(initRes.protocolVersion)}`
          );
          diff.protocolVersion = { expected: expected.protocolVersion, actual: initRes.protocolVersion };
        }
      }

      if (Array.isArray(expected.capabilities) && expected.capabilities.length > 0) {
        const actualCaps = isPlainObjectSafe(initRes.capabilities) ? Object.keys(initRes.capabilities) : [];
        const actualCapSet = new Set(actualCaps);
        const missingCaps = expected.capabilities.filter((c) => !actualCapSet.has(c));
        if (missingCaps.length > 0) {
          failures.push(`missing MCP capabilities: ${missingCaps.join(", ")}`);
          diff.capabilities = { missing: missingCaps, actual: actualCaps.sort() };
        }
      }

      if (expected.serverInfo && isPlainObjectSafe(expected.serverInfo)) {
        if (
          expected.serverInfo.name !== undefined &&
          initRes.serverInfo?.name !== expected.serverInfo.name
        ) {
          failures.push(
            `serverInfo.name expected ${JSON.stringify(expected.serverInfo.name)}, got ${JSON.stringify(initRes.serverInfo?.name)}`
          );
          diff.serverInfo = { expected: expected.serverInfo, actual: initRes.serverInfo ?? null };
        }
        if (
          expected.serverInfo.version !== undefined &&
          initRes.serverInfo?.version !== expected.serverInfo.version
        ) {
          failures.push(
            `serverInfo.version expected ${JSON.stringify(expected.serverInfo.version)}, got ${JSON.stringify(initRes.serverInfo?.version)}`
          );
          diff.serverInfo = { expected: expected.serverInfo, actual: initRes.serverInfo ?? null };
        }
      }
    } else if (op === "list_tools") {
      const listRes = await client.listTools();
      opDurationMs = listRes.durationMs;
      candidateOutputForHash = listRes.tools;

      if (!listRes.supported) {
        failures.push("tools/list is not supported by candidate MCP server (-32601 Method not found)");
      } else {
        const actualByName = new Map<string, (typeof listRes.tools)[number]>();
        const duplicateToolNames: string[] = [];
        for (const tool of listRes.tools) {
          if (actualByName.has(tool.name)) {
            if (!duplicateToolNames.includes(tool.name)) duplicateToolNames.push(tool.name);
          } else {
            actualByName.set(tool.name, tool);
          }
        }
        if (mode === "exact" && duplicateToolNames.length > 0) {
          const sortedDups = [...duplicateToolNames].sort();
          failures.push(`tools/list returned duplicate tool names: ${sortedDups.join(", ")}`);
          diff.duplicateToolNames = sortedDups;
        }
        const actualNames = [...actualByName.keys()];

        if (Array.isArray(expected.exactToolNames)) {
          const { missing, extra } = compareStringSets(expected.exactToolNames, actualNames, mode);
          if (missing.length > 0) {
            failures.push(`tools/list missing expected tools: ${missing.join(", ")}`);
          }
          if (extra.length > 0) {
            failures.push(`tools/list returned unexpected extra tools: ${extra.join(", ")}`);
          }
          if (missing.length > 0 || extra.length > 0) {
            diff.exactToolNames = { expected: [...expected.exactToolNames].sort(), actual: actualNames.sort(), missing, extra };
          }
        }

        if (Array.isArray(expected.tools)) {
          const toolDiffs: Array<Record<string, unknown>> = [];
          for (const expTool of expected.tools) {
            const actTool = actualByName.get(expTool.name);
            if (!actTool) {
              failures.push(`tools/list missing tool "${expTool.name}"`);
              toolDiffs.push({ name: expTool.name, missing: true });
              continue;
            }
            if (Array.isArray(expTool.requiredArgs)) {
              const actReq = Array.isArray(actTool.inputSchema?.required)
                ? actTool.inputSchema!.required.filter((x): x is string => typeof x === "string")
                : [];
              const { missing, extra } = compareStringSets(expTool.requiredArgs, actReq, mode);
              if (missing.length > 0 || extra.length > 0) {
                failures.push(
                  `tool "${expTool.name}" requiredArgs mismatch${missing.length ? ` (missing: ${missing.join(", ")})` : ""}${extra.length ? ` (extra: ${extra.join(", ")})` : ""}`
                );
                toolDiffs.push({ name: expTool.name, requiredArgs: { missing, extra } });
              }
            }
            if (mode === "exact" && typeof expTool.title === "string" && expTool.title.length > 0) {
              if (actTool.title !== expTool.title) {
                failures.push(`tool(${expTool.name}).title expected ${JSON.stringify(expTool.title)}, got ${JSON.stringify(actTool.title)}`);
                toolDiffs.push({ name: expTool.name, title: { expected: expTool.title, actual: actTool.title } });
              }
            }
            if (expTool.inputSchema && isPlainObjectSafe(expTool.inputSchema)) {
              const schemaIssues = compareMcpInputSchema(
                expTool.inputSchema,
                actTool.inputSchema,
                `tool(${expTool.name}).inputSchema`,
                mode
              );
              if (schemaIssues.length > 0) {
                for (const issue of schemaIssues.slice(0, 8)) failures.push(issue);
                toolDiffs.push({ name: expTool.name, inputSchemaIssues: schemaIssues });
              }
            }
            if (mode === "exact" && expTool.outputSchema && isPlainObjectSafe(expTool.outputSchema)) {
              const outIssues = compareMcpInputSchema(
                expTool.outputSchema,
                actTool.outputSchema,
                `tool(${expTool.name}).outputSchema`,
                mode
              );
              if (outIssues.length > 0) {
                for (const issue of outIssues.slice(0, 8)) failures.push(issue);
                toolDiffs.push({ name: expTool.name, outputSchemaIssues: outIssues });
              }
            }
            if (expTool.inputSchemaSubset !== undefined) {
              const subDiffs = diffJsonSubset(expTool.inputSchemaSubset, actTool.inputSchema);
              if (subDiffs.length > 0) {
                for (const d of subDiffs.slice(0, 6)) {
                  failures.push(`tool(${expTool.name}).inputSchemaSubset mismatch at ${d.path}`);
                }
                toolDiffs.push({ name: expTool.name, inputSchemaSubset: subDiffs });
              }
            }
          }
          if (toolDiffs.length > 0) diff.tools = toolDiffs;
        }
      }
    } else if (op === "list_resources") {
      const listRes = await client.listResources();
      opDurationMs = listRes.durationMs;
      candidateOutputForHash = listRes.resources;

      if (!listRes.supported) {
        failures.push("resources/list is not supported by candidate MCP server (-32601 Method not found)");
      } else {
        const actualByUri = new Map<string, (typeof listRes.resources)[number]>();
        const duplicateResourceUris: string[] = [];
        for (const res of listRes.resources) {
          if (actualByUri.has(res.uri)) {
            if (!duplicateResourceUris.includes(res.uri)) duplicateResourceUris.push(res.uri);
          } else {
            actualByUri.set(res.uri, res);
          }
        }
        if (mode === "exact" && duplicateResourceUris.length > 0) {
          const sortedDups = [...duplicateResourceUris].sort();
          failures.push(`resources/list returned duplicate resource URIs: ${sortedDups.join(", ")}`);
          diff.duplicateResourceUris = sortedDups;
        }
        const actualUris = [...actualByUri.keys()];

        if (Array.isArray(expected.exactResourceUris)) {
          const { missing, extra } = compareStringSets(expected.exactResourceUris, actualUris, mode);
          if (missing.length > 0) failures.push(`resources/list missing expected URIs: ${missing.join(", ")}`);
          if (extra.length > 0) failures.push(`resources/list returned unexpected extra URIs: ${extra.join(", ")}`);
          if (missing.length > 0 || extra.length > 0) {
            diff.exactResourceUris = { expected: [...expected.exactResourceUris].sort(), actual: actualUris.sort(), missing, extra };
          }
        }

        if (Array.isArray(expected.resources)) {
          const resDiffs: Array<Record<string, unknown>> = [];
          for (const expRes of expected.resources) {
            const actRes = actualByUri.get(expRes.uri);
            if (!actRes) {
              failures.push(`resources/list missing resource "${expRes.uri}"`);
              resDiffs.push({ uri: expRes.uri, missing: true });
              continue;
            }
            if (expRes.name !== undefined && actRes.name !== expRes.name) {
              failures.push(`resource "${expRes.uri}" name expected ${JSON.stringify(expRes.name)}, got ${JSON.stringify(actRes.name)}`);
              resDiffs.push({ uri: expRes.uri, field: "name", expected: expRes.name, actual: actRes.name });
            }
            if (expRes.mimeType !== undefined && actRes.mimeType !== expRes.mimeType) {
              failures.push(`resource "${expRes.uri}" mimeType expected ${JSON.stringify(expRes.mimeType)}, got ${JSON.stringify(actRes.mimeType)}`);
              resDiffs.push({ uri: expRes.uri, field: "mimeType", expected: expRes.mimeType, actual: actRes.mimeType });
            }
          }
          if (resDiffs.length > 0) diff.resources = resDiffs;
        }
      }
    } else if (op === "list_prompts") {
      const listRes = await client.listPrompts();
      opDurationMs = listRes.durationMs;
      candidateOutputForHash = listRes.prompts;

      if (!listRes.supported) {
        failures.push("prompts/list is not supported by candidate MCP server (-32601 Method not found)");
      } else {
        const actualByName = new Map<string, (typeof listRes.prompts)[number]>();
        const duplicatePromptNames: string[] = [];
        for (const prompt of listRes.prompts) {
          if (actualByName.has(prompt.name)) {
            if (!duplicatePromptNames.includes(prompt.name)) duplicatePromptNames.push(prompt.name);
          } else {
            actualByName.set(prompt.name, prompt);
          }
        }
        if (mode === "exact" && duplicatePromptNames.length > 0) {
          const sortedDups = [...duplicatePromptNames].sort();
          failures.push(`prompts/list returned duplicate prompt names: ${sortedDups.join(", ")}`);
          diff.duplicatePromptNames = sortedDups;
        }
        const actualNames = [...actualByName.keys()];

        if (Array.isArray(expected.exactPromptNames)) {
          const { missing, extra } = compareStringSets(expected.exactPromptNames, actualNames, mode);
          if (missing.length > 0) failures.push(`prompts/list missing expected prompts: ${missing.join(", ")}`);
          if (extra.length > 0) failures.push(`prompts/list returned unexpected extra prompts: ${extra.join(", ")}`);
          if (missing.length > 0 || extra.length > 0) {
            diff.exactPromptNames = { expected: [...expected.exactPromptNames].sort(), actual: actualNames.sort(), missing, extra };
          }
        }

        if (Array.isArray(expected.prompts)) {
          const promptDiffs: Array<Record<string, unknown>> = [];
          for (const expPrompt of expected.prompts) {
            const actPrompt = actualByName.get(expPrompt.name);
            if (!actPrompt) {
              failures.push(`prompts/list missing prompt "${expPrompt.name}"`);
              promptDiffs.push({ name: expPrompt.name, missing: true });
              continue;
            }
            if (Array.isArray(expPrompt.requiredArgs)) {
              const actReq = (actPrompt.arguments || [])
                .filter((a) => a.required === true)
                .map((a) => a.name);
              const { missing, extra } = compareStringSets(expPrompt.requiredArgs, actReq, mode);
              if (missing.length > 0 || extra.length > 0) {
                failures.push(
                  `prompt "${expPrompt.name}" requiredArgs mismatch${missing.length ? ` (missing: ${missing.join(", ")})` : ""}${extra.length ? ` (extra: ${extra.join(", ")})` : ""}`
                );
                promptDiffs.push({ name: expPrompt.name, requiredArgs: { missing, extra } });
              }
            }
          }
          if (promptDiffs.length > 0) diff.prompts = promptDiffs;
        }
      }
    } else if (op === "rpc") {
      if (!methodName) {
        throw new VibecodeError("CONFIG_INVALID", "mcp_protocol rpc op requires a non-empty input.method.");
      }
      const rpcRes = await client.request(
        methodName,
        input.params,
        input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : undefined
      );
      opDurationMs = rpcRes.durationMs;
      candidateOutputForHash = rpcRes.error ? { error: rpcRes.error } : { result: rpcRes.result };

      const hasRpcError = Boolean(rpcRes.error);
      const resultObj = isPlainObjectSafe(rpcRes.result) ? rpcRes.result : null;
      const isToolError = Boolean(resultObj && resultObj.isError === true);

      if (expected.allowToolOrRpcError === true) {
        if (!hasRpcError && !isToolError) {
          failures.push(`${methodName} expected JSON-RPC error or tool result with isError: true`);
          diff.error = { expected: "rpcError or tool isError=true", actual: rpcRes.result };
        } else if (hasRpcError && expected.rpcErrorCode !== undefined) {
          if (!checkRpcCodeMatch(rpcRes.error!.code, expected.rpcErrorCode)) {
            failures.push(
              `${methodName} rpcErrorCode expected ${JSON.stringify(expected.rpcErrorCode)}, got ${rpcRes.error!.code}`
            );
            diff.rpcErrorCode = { expected: expected.rpcErrorCode, actual: rpcRes.error!.code };
          }
        }
      } else if (expected.expectRpcError === true) {
        if (!hasRpcError) {
          failures.push(`${methodName} expected JSON-RPC error, but returned a result`);
          diff.error = { expected: "rpcError", actual: rpcRes.result };
        } else if (
          expected.rpcErrorCode !== undefined &&
          !checkRpcCodeMatch(rpcRes.error!.code, expected.rpcErrorCode)
        ) {
          failures.push(
            `${methodName} rpcErrorCode expected ${JSON.stringify(expected.rpcErrorCode)}, got ${rpcRes.error!.code}`
          );
          diff.rpcErrorCode = { expected: expected.rpcErrorCode, actual: rpcRes.error!.code };
        }
      } else if (hasRpcError) {
        failures.push(`${methodName} returned JSON-RPC error ${rpcRes.error!.code}: ${rpcRes.error!.message}`);
        diff.error = rpcRes.error;
      }

      if (expected.expectToolIsError !== undefined) {
        if (expected.expectToolIsError === true && !isToolError) {
          failures.push(`${methodName} expected tool result isError: true`);
        } else if (expected.expectToolIsError === false && isToolError) {
          failures.push(`${methodName} unexpectedly returned tool result isError: true`);
        }
      }

      if (!hasRpcError) {
        if (expected.jsonSchema) {
          const schemaErrors = validateJsonSchema(rpcRes.result, expected.jsonSchema, "$");
          if (schemaErrors.length > 0) {
            for (const err of schemaErrors.slice(0, 10)) {
              failures.push(`jsonSchema ${err.path}: ${err.message}`);
            }
            diff.jsonSchema = schemaErrors;
          }
        }

        if (expected.jsonSubset !== undefined) {
          const normExpectedSubset =
            normModes.length > 0 ? normalizeJsonLeaves(expected.jsonSubset, normModes) : expected.jsonSubset;
          const normActualResult =
            normModes.length > 0 ? normalizeJsonLeaves(rpcRes.result, normModes) : rpcRes.result;
          const subsetDiffs = diffJsonSubset(normExpectedSubset, normActualResult);
          if (subsetDiffs.length > 0) {
            for (const d of subsetDiffs.slice(0, 10)) {
              failures.push(`jsonSubset mismatch at ${d.path}`);
            }
            diff.jsonSubset = subsetDiffs;
          }
        }

        if (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0) {
          const pathDiffs: Array<Record<string, unknown>> = [];
          for (const assertion of expected.jsonPaths) {
            const q = queryJsonPath(rpcRes.result, assertion.path);
            if (q.blocked) {
              failures.push(`jsonPath ${assertion.path}: forbidden prototype key path`);
              pathDiffs.push({ path: assertion.path, blocked: true });
              continue;
            }
            if (!q.found) {
              failures.push(`jsonPath ${assertion.path}: not found`);
              pathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: undefined });
              continue;
            }
            if (Object.prototype.hasOwnProperty.call(assertion, "equals")) {
              const actualNorm = normModes.length > 0 ? normalizeJsonLeaves(q.value, normModes) : q.value;
              const expectedNorm = normModes.length > 0 ? normalizeJsonLeaves(assertion.equals, normModes) : assertion.equals;
              if (stableStringify(actualNorm) !== stableStringify(expectedNorm)) {
                failures.push(
                  `jsonPath ${assertion.path}: expected ${JSON.stringify(assertion.equals)}, got ${JSON.stringify(q.value)}`
                );
                pathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: q.value });
              }
            } else if (Object.prototype.hasOwnProperty.call(assertion, "matches")) {
              let re: RegExp;
              try {
                re = new RegExp(assertion.matches ?? "");
              } catch (err: unknown) {
                failures.push(`jsonPath ${assertion.path}: invalid matches regex: ${errorMessage(err)}`);
                pathDiffs.push({ path: assertion.path, matches: assertion.matches, actual: q.value });
                continue;
              }
              const actualStr =
                normModes.length > 0 && typeof q.value === "string"
                  ? normalizeText(q.value, normModes)
                  : String(q.value);
              if (!re.test(actualStr)) {
                failures.push(
                  `jsonPath ${assertion.path}: value ${JSON.stringify(q.value)} did not match /${assertion.matches}/`
                );
                pathDiffs.push({ path: assertion.path, matches: assertion.matches, actual: q.value });
              }
            }
          }
          if (pathDiffs.length > 0) diff.jsonPaths = pathDiffs;
        }

        if (expected.textExact !== undefined || (Array.isArray(expected.textContains) && expected.textContains.length > 0)) {
          const rawText = extractMcpText(rpcRes.result);
          if (rawText === null) {
            failures.push(`${methodName} response has no text content for text assertion`);
          } else {
            const actualText = normalizeText(rawText, normModes);
            if (expected.textExact !== undefined) {
              const expectedText = normalizeText(expected.textExact, normModes);
              if (actualText !== expectedText) {
                failures.push(`${methodName} textExact mismatch`);
                diff.textExact = { expected: expectedText, actual: actualText };
              }
            }
            if (Array.isArray(expected.textContains)) {
              for (const needle of expected.textContains) {
                const normNeedle = normalizeText(needle, normModes);
                if (!actualText.includes(needle) && !actualText.includes(normNeedle)) {
                  failures.push(`${methodName} text missing ${JSON.stringify(needle)}`);
                }
              }
            }
          }
        }
      }
    } else if (op === "raw") {
      if (typeof input.rawFrame !== "string") {
        throw new VibecodeError("CONFIG_INVALID", "mcp_protocol raw op requires string input.rawFrame.");
      }
      const rawFrameTimeoutMs = input.rawTimeoutMs ?? input.timeoutMs;
      const rawRes = await client.sendRawFrame(
        input.rawFrame,
        rawFrameTimeoutMs !== undefined ? { timeoutMs: rawFrameTimeoutMs } : undefined
      );
      opDurationMs = rawRes.durationMs;
      candidateOutputForHash = rawRes.error
        ? { error: rawRes.error }
        : rawRes.result !== undefined
          ? { result: rawRes.result }
          : { closedEarly: rawRes.closedEarly, timedOut: rawRes.timedOut };

      const isSilentDrop = rawRes.timedOut && !rawRes.closedEarly && !rawRes.error && rawRes.result === undefined;
      if (rawRes.closedEarly) {
        failures.push("MCP server closed stdout/exited early after raw frame");
      }
      if (expected.allowSilentDrop === false && isSilentDrop) {
        failures.push("raw frame timed out without response (silent drop disallowed)");
        diff.timeout = { expected: "response", timedOut: true };
      }
      if (expected.expectRpcError === true) {
        if (!rawRes.error && !(expected.allowSilentDrop === true && isSilentDrop)) {
          failures.push("expected JSON-RPC error response to raw frame");
          diff.error = { expected: "rpcError", timedOut: rawRes.timedOut, closedEarly: rawRes.closedEarly };
        } else if (
          rawRes.error &&
          expected.rpcErrorCode !== undefined &&
          !checkRpcCodeMatch(rawRes.error.code, expected.rpcErrorCode)
        ) {
          failures.push(
            `raw frame rpcErrorCode expected ${JSON.stringify(expected.rpcErrorCode)}, got ${rawRes.error.code}`
          );
          diff.rpcErrorCode = { expected: expected.rpcErrorCode, actual: rawRes.error.code };
        }
      } else if (expected.expectRpcError === false && rawRes.error) {
        failures.push(`raw frame returned unexpected JSON-RPC error ${rawRes.error.code}: ${rawRes.error.message}`);
        diff.error = rawRes.error;
      }

      if (rawRes.result !== undefined && expected.jsonSchema) {
        const schemaErrors = validateJsonSchema(rawRes.result, expected.jsonSchema, "$");
        if (schemaErrors.length > 0) {
          for (const err of schemaErrors.slice(0, 10)) failures.push(`jsonSchema ${err.path}: ${err.message}`);
          diff.jsonSchema = schemaErrors;
        }
      }
      if (rawRes.result !== undefined && expected.jsonSubset !== undefined) {
        const normExpectedSubset =
          normModes.length > 0 ? normalizeJsonLeaves(expected.jsonSubset, normModes) : expected.jsonSubset;
        const normActualResult =
          normModes.length > 0 ? normalizeJsonLeaves(rawRes.result, normModes) : rawRes.result;
        const subsetDiffs = diffJsonSubset(normExpectedSubset, normActualResult);
        if (subsetDiffs.length > 0) {
          for (const d of subsetDiffs.slice(0, 10)) failures.push(`jsonSubset mismatch at ${d.path}`);
          diff.jsonSubset = subsetDiffs;
        }
      }
    } else {
      throw new VibecodeError("CONFIG_INVALID", `Unsupported mcp_protocol op "${String(op)}".`);
    }

    if (typeof expected.maxLatencyMs === "number" && Number.isFinite(expected.maxLatencyMs) && opDurationMs > expected.maxLatencyMs) {
      failures.push(`latency ${opDurationMs}ms exceeded maxLatencyMs ${expected.maxLatencyMs}ms`);
    }

    if (expected.mustSurviveAfter === true) {
      let survived = false;
      try {
        const pingRes = await client.ping();
        survived = pingRes.ok;
      } catch {
        survived = false;
      }
      if (!survived) {
        failures.push("MCP server failed to survive after operation (post-operation ping failed)");
      }
    }

    const hygiene = client.getStdoutHygiene();
    if (hygiene.prototypePollutionAttempted) {
      failures.push("protocol security violation: forbidden prototype key in JSON-RPC payload");
    }
    if (expected.requireCleanStdout !== false && !hygiene.clean) {
      failures.push("stdout pollution: server emitted non-JSON-RPC bytes on stdout");
      diff.stdoutHygiene = {
        garbageLines: hygiene.garbageLines,
        garbageBytes: hygiene.garbageBytes,
        samples: hygiene.samples.slice(0, 5)
      };
    }

    const stderrTail = client.getStderrTail();
    const stderrBytes = Buffer.byteLength(stderrTail, "utf8");
    const candidateOutputHash =
      candidateOutputForHash !== undefined ? sha256Stable(candidateOutputForHash) : undefined;

    const status = failures.length === 0 ? "pass" : "fail";
    const metrics: Record<string, unknown> = {
      op,
      ...(methodName ? { method: methodName } : {}),
      durationMs: opDurationMs,
      stdoutGarbageLines: hygiene.garbageLines,
      stderrBytes,
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    };

    const scrubbedFailures = failures.map((f) => scrubOutcomeText(f, vars, secrets));
    const scrubbedDiff = Object.keys(diff).length > 0 ? scrubOutcomeDeep(diff, vars, secrets) : undefined;
    const scrubbedMetrics = scrubOutcomeDeep(metrics, vars, secrets);

    if (usingPooled && failures.length > 0 && op === "rpc") {
      // Optimistic pool mismatch (e.g. stateful MCP server): retry once on an isolated fresh session.
      return verifyInvariant(invariant, ctx, { ...deps, getPooledMcpClient: undefined, dropPooledMcpClient: undefined });
    }

    return {
      status,
      score: status === "pass" ? 1 : 0,
      failures: scrubbedFailures,
      ...(scrubbedDiff ? { diff: scrubbedDiff } : {}),
      metrics: scrubbedMetrics
    };
  } catch (err: unknown) {
    if (usingPooled && deps.dropPooledMcpClient) {
      await deps.dropPooledMcpClient(poolKey);
      return verifyInvariant(invariant, ctx, { ...deps, getPooledMcpClient: undefined, dropPooledMcpClient: undefined });
    }
    throw scrubThrownError(err, vars, secrets);
  } finally {
    if (client && !usingPooled) {
      await client.close();
    }
  }
}

export const verifyMcpProtocol = verifyInvariant;
