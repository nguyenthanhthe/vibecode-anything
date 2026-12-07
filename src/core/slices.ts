import { VibecodeError } from "./errors.js";
import { assertValidContract } from "./schema.js";
import type {
  ContractSlice,
  ContractV02,
  InvariantResult,
  ParityReport,
  SliceStatus,
  SliceSummary,
  SliceSummaryItem
} from "./types.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type SliceRule = {
  id: string;
  title: string;
  match: (domain: string, type: string) => boolean;
  dependsOn?: string[];
};

const SLICE_RULES: SliceRule[] = [
  {
    id: "cli-core",
    title: "CLI Commands & Behavior",
    match: (domain, type) => domain === "cli" && type === "command"
  },
  {
    id: "web-routes",
    title: "Web Routes & Landmarks",
    match: (domain, type) => domain === "web" && type === "web_route"
  },
  {
    id: "web-flows",
    title: "Interactive Web Flows & Network",
    match: (domain, type) => domain === "web" && (type === "web_flow" || type === "web_network"),
    dependsOn: ["web-routes"]
  },
  {
    id: "api-endpoints",
    title: "HTTP API Endpoints",
    match: (domain, type) => domain === "api" && type === "http"
  },
  {
    id: "repo-exports",
    title: "Repository Exports",
    match: (domain, type) => domain === "repo" && type === "repo_exports"
  },
  {
    id: "image-layout",
    title: "Image Dimensions & Layout",
    match: (domain, type) => domain === "image" && type === "image_layout"
  },
  {
    id: "image-perceptual",
    title: "Image Perceptual Similarity",
    match: (domain, type) => domain === "image" && type === "image_perceptual",
    dependsOn: ["image-layout"]
  },
  {
    id: "video-timeline",
    title: "Video State Timeline & Motion",
    match: (domain, type) => domain === "video" && type === "video_timeline"
  },
  {
    id: "mcp-protocol",
    title: "MCP Protocol & Capabilities",
    match: (domain, type) => domain === "mcp" && type === "mcp_protocol"
  },
  {
    id: "stream-endpoints",
    title: "Live Streams & WebSockets",
    match: (domain, type) => domain === "stream" && (type === "http_stream" || type === "ws_protocol")
  }
];

/** Build deterministic slices from the invariant domains/types in a contract. */
export function deriveDefaultSlices(contract: ContractV02): ContractSlice[] {
  const severityById = new Map<string, string>();
  for (const inv of contract.invariants || []) {
    severityById.set(inv.id, inv.severity);
  }

  const hardFirst = (a: string, b: string): number => {
    const aHard = severityById.get(a) === "hard" ? 0 : 1;
    const bHard = severityById.get(b) === "hard" ? 0 : 1;
    return aHard - bHard;
  };

  const slices: ContractSlice[] = [];
  const byId = new Map<string, ContractSlice>();
  for (const rule of SLICE_RULES) {
    const matches = (contract.invariants || [])
      .filter((inv) => rule.match(inv.domain, inv.type))
      .map((inv) => inv.id)
      .sort(hardFirst);
    if (matches.length === 0) continue;
    const slice: ContractSlice = {
      id: rule.id,
      title: rule.title,
      invariantIds: matches,
      status: "pending"
    };
    const deps = rule.dependsOn;
    if (deps && slices.some((s) => deps.includes(s.id))) {
      slice.dependsOn = [...deps];
    }
    slices.push(slice);
    byId.set(slice.id, slice);
  }

  const usedIds = new Set(slices.flatMap((s) => s.invariantIds));
  for (const inv of contract.invariants || []) {
    if (usedIds.has(inv.id)) continue;
    const id = `${inv.domain}-${inv.type}`;
    let slice = byId.get(id);
    if (!slice) {
      slice = {
        id,
        title: `${inv.domain} ${inv.type.replace(/_/g, " ")}`,
        invariantIds: [],
        status: "pending"
      };
      slices.push(slice);
      byId.set(id, slice);
    }
    slice.invariantIds.push(inv.id);
  }
  for (const slice of slices) {
    slice.invariantIds.sort(hardFirst);
  }
  return slices;
}

/** Return persisted slices when present, otherwise derived defaults. */
export function getContractSlices(contract: ContractV02): ContractSlice[] {
  if (Array.isArray(contract.slices) && contract.slices.length > 0) {
    return clone(contract.slices);
  }
  return deriveDefaultSlices(contract);
}

function parseSliceIds(sliceIds: string | string[] | undefined): string[] {
  const raw = Array.isArray(sliceIds)
    ? sliceIds
    : typeof sliceIds === "string"
      ? sliceIds.split(",")
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const id = String(value).trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Resolve slice IDs (single, comma-separated, or array) to slices and invariant IDs. */
export function resolveSliceInvariants(
  contract: ContractV02,
  sliceIds: string | string[]
): { slices: ContractSlice[]; invariantIds: string[] } {
  const requested = parseSliceIds(sliceIds);
  if (requested.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "At least one slice id is required");
  }
  const available = getContractSlices(contract);
  const byId = new Map(available.map((slice) => [slice.id, slice]));
  const unknown = requested.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    const valid = available.map((slice) => slice.id);
    throw new VibecodeError(
      "NOT_FOUND",
      `Unknown slice id(s): ${unknown.join(", ")}. Valid slice ids: ${valid.length > 0 ? valid.join(", ") : "(none)"}`,
      { details: { unknown, valid } }
    );
  }
  const slices = requested.map((id) => clone(byId.get(id)!));
  const invariantIds: string[] = [];
  const seen = new Set<string>();
  for (const slice of slices) {
    for (const id of slice.invariantIds) {
      if (!seen.has(id)) {
        seen.add(id);
        invariantIds.push(id);
      }
    }
  }
  return { slices, invariantIds };
}

function clampScore(value: number): number {
  const bounded = Math.min(1, Math.max(0, value));
  return Math.round(bounded * 10000) / 10000;
}

/**
 * Apply a parity report to slice progress. Untargeted slices are only touched when
 * one of their invariants was actually evaluated in the report.
 */
export function updateSliceProgress(
  contract: ContractV02,
  report: ParityReport,
  options: { sliceIds?: string[]; timestamp?: string } = {}
): ContractV02 {
  const results = new Map<string, InvariantResult>();
  for (const result of report.results || []) {
    results.set(result.id, result);
  }
  const targeted = options.sliceIds && options.sliceIds.length > 0 ? new Set(options.sliceIds) : null;
  const timestamp = options.timestamp ?? report.timestamp ?? new Date().toISOString();
  const updated = getContractSlices(contract);

  const nextSlices = updated.map((slice) => {
    const isTargeted = targeted !== null && targeted.has(slice.id);
    const evaluated = slice.invariantIds
      .map((id) => results.get(id))
      .filter((entry): entry is InvariantResult => entry !== undefined);
    const hasEvaluated = evaluated.length > 0;

    if (!hasEvaluated) {
      if (isTargeted) {
        const next: ContractSlice = { ...slice, status: "skipped" };
        delete next.lastScore;
        return next;
      }
      return slice;
    }

    const anyFailure = evaluated.some((result) => result.status === "fail" || result.status === "error");
    const allSkipped = evaluated.every((result) => result.status === "skipped");
    const allEvaluated = evaluated.length === slice.invariantIds.length;
    const nonSkipped = evaluated.filter((result) => result.status !== "skipped");
    const allPassOrWarn = nonSkipped.every((result) => result.status === "pass" || result.status === "warn");

    let status: ContractSlice["status"];
    if (allSkipped) {
      status = "skipped";
    } else if (anyFailure) {
      status = "failed";
    } else if (allEvaluated && allPassOrWarn) {
      status = "passed";
    } else {
      status = "in_progress";
    }

    const next: ContractSlice = { ...slice, status, lastVerifiedAt: timestamp };
    if (nonSkipped.length === 0) {
      delete next.lastScore;
    } else {
      const scores = nonSkipped.map((result) => (typeof result.score === "number" ? result.score : 0));
      next.lastScore = clampScore(scores.reduce((sum, value) => sum + value, 0) / scores.length);
    }
    return next;
  });

  const nextContract = clone(contract);
  nextContract.slices = nextSlices;
  return nextContract;
}

/** Summarize slice progress and identify the next actionable slice. */
export function summarizeSlices(contract: ContractV02): SliceSummary {
  const slices = getContractSlices(contract);
  const summary: SliceSummary = {
    total: slices.length,
    passed: 0,
    failed: 0,
    inProgress: 0,
    pending: 0,
    skipped: 0,
    completionRatio: 0,
    nextSlice: null,
    slices: []
  };

  const items: SliceSummaryItem[] = slices.map((slice) => {
    switch (slice.status) {
      case "passed": summary.passed += 1; break;
      case "failed": summary.failed += 1; break;
      case "in_progress": summary.inProgress += 1; break;
      case "skipped": summary.skipped += 1; break;
      default: summary.pending += 1; break;
    }
    return {
      id: slice.id,
      title: slice.title,
      status: slice.status,
      invariantCount: slice.invariantIds.length,
      dependsOn: slice.dependsOn ? [...slice.dependsOn] : [],
      ...(slice.lastVerifiedAt ? { lastVerifiedAt: slice.lastVerifiedAt } : {}),
      ...(slice.lastScore !== undefined ? { lastScore: slice.lastScore } : {})
    };
  });

  summary.completionRatio = summary.total > 0 ? summary.passed / summary.total : 0;
  const notPassed = slices.filter((slice) => slice.status !== "passed");
  const byId = new Map(slices.map((candidate) => [candidate.id, candidate]));
  const ready = notPassed.find((slice) => {
    const deps = slice.dependsOn || [];
    return deps.every((dep) => byId.get(dep)?.status === "passed");
  });
  summary.nextSlice = (ready || notPassed[0])?.id ?? null;
  summary.slices = items;
  return summary;
}

/** Insert or replace a slice, validating references and dependencies. */
export function addOrUpdateSlice(
  contract: ContractV02,
  slice: Omit<ContractSlice, "status"> & { status?: SliceStatus }
): ContractV02 {
  const next = clone(contract);
  const slices = getContractSlices(next);
  const incoming: ContractSlice = {
    id: slice.id,
    title: slice.title,
    invariantIds: [...slice.invariantIds],
    status: slice.status ?? "pending",
    ...(slice.description !== undefined ? { description: slice.description } : {}),
    ...(slice.dependsOn !== undefined ? { dependsOn: [...slice.dependsOn] } : {}),
    ...(slice.lastVerifiedAt !== undefined ? { lastVerifiedAt: slice.lastVerifiedAt } : {}),
    ...(slice.lastScore !== undefined ? { lastScore: slice.lastScore } : {}),
    ...(slice.notes !== undefined ? { notes: slice.notes } : {})
  };
  const index = slices.findIndex((entry) => entry.id === incoming.id);
  if (index >= 0) slices[index] = incoming;
  else slices.push(incoming);
  next.slices = slices;
  assertValidContract(next);
  return next;
}
