import { VibecodeError, errorMessage } from "./errors.js";
import { validateHttpUrlNoSsrf } from "./net-security.js";
import {
  HEADER_VALUE_UNSAFE_RE,
  HTTP_HEADER_NAME_RE,
  isForbiddenObjectKey,
  isSensitiveHeaderName,
  parseSafeHttpBaseUrl,
  resolveSafeTargetUrl
} from "./security.js";

export const DEFAULT_HTTP_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_SAME_ORIGIN_REDIRECTS = 5;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key"
]);

export type RedirectPolicy = "manual" | "same-origin";

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  maxBodyBytes?: number;
  onOverflow?: "throw" | "truncate";
  redirectPolicy?: RedirectPolicy;
  maxRedirects?: number;
  allowCrossOrigin?: boolean;
  signal?: AbortSignal;
}

export interface SafeFetchResult {
  status: number;
  url: string;
  headers: Record<string, string>;
  setCookies: string[];
  text: string;
  json: unknown;
  truncated: boolean;
}

export interface SafeFetchResponseResult {
  response: Response;
  finalUrl: string;
  headers: Record<string, string>;
  cleanup(): void;
}

function normalizeHeaders(rawHeaders: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const key of Object.keys(rawHeaders)) {
    if (isForbiddenObjectKey(key)) continue;
    const trimmedKey = key.trim();
    if (!trimmedKey || !HTTP_HEADER_NAME_RE.test(trimmedKey)) continue;
    const desc = Object.getOwnPropertyDescriptor(rawHeaders, key);
    if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
    const valStr = String(desc.value);
    if (HEADER_VALUE_UNSAFE_RE.test(valStr)) continue;
    out[trimmedKey] = valStr;
  }
  return out;
}

function extractResponseHeaders(res: Response): Record<string, string> {
  const headersObj: Record<string, string> = {};
  if (typeof res.headers?.entries === "function") {
    for (const [k, v] of res.headers.entries()) {
      const lk = k.toLowerCase();
      if (!lk || isForbiddenObjectKey(lk)) continue;
      headersObj[lk] = v;
    }
  }
  return headersObj;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
}

function stripCrossOriginSensitiveHeaders(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_CROSS_ORIGIN_HEADERS.has(lower) || isSensitiveHeaderName(key)) {
      delete headers[key];
    }
  }
}

export async function readBoundedResponseText(
  res: Response,
  maxBodyBytes = DEFAULT_HTTP_MAX_BODY_BYTES,
  options: { onOverflow?: "throw" | "truncate"; signal?: AbortSignal; abortController?: AbortController } = {}
): Promise<{ text: string; truncated: boolean }> {
  const limit =
    typeof maxBodyBytes === "number" && Number.isFinite(maxBodyBytes) && maxBodyBytes >= 0
      ? Math.floor(maxBodyBytes)
      : DEFAULT_HTTP_MAX_BODY_BYTES;
  const onOverflow = options.onOverflow ?? "throw";

  if (!res.body) {
    const raw = await res.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength <= limit) {
      return { text: raw, truncated: false };
    }
    if (onOverflow === "truncate") {
      return { text: buf.subarray(0, limit).toString("utf8"), truncated: true };
    }
    throw new VibecodeError("CONTRACT_INVALID", `Response body exceeded maximum allowed size (${limit} bytes).`);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      if (options.signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new VibecodeError("EXEC_TIMEOUT", "HTTP response read aborted.");
      }
      const { done, value } = await reader.read();
      if (done || !value) break;
      if (total + value.byteLength > limit) {
        if (onOverflow === "truncate") {
          const remaining = Math.max(0, limit - total);
          if (remaining > 0) {
            chunks.push(remaining === value.byteLength ? value : value.subarray(0, remaining));
            total += remaining;
          }
          truncated = true;
          options.abortController?.abort();
          await reader.cancel().catch(() => {});
          break;
        }
        options.abortController?.abort();
        await reader.cancel().catch(() => {});
        throw new VibecodeError("CONTRACT_INVALID", `Response body exceeded maximum allowed size (${limit} bytes).`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err: unknown) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  const text = chunks.length === 0 ? "" : Buffer.concat(chunks, total).toString("utf8");
  return { text, truncated };
}

async function safeFetchResponseInternal(
  url: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResponseResult & { controller: AbortController }> {
  let currentUrl = validateHttpUrlNoSsrf(url, { label: "URL" });
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_HTTP_TIMEOUT_MS;
  const redirectPolicy: RedirectPolicy = options.redirectPolicy ?? "same-origin";
  const maxRedirects =
    typeof options.maxRedirects === "number" && Number.isFinite(options.maxRedirects) && options.maxRedirects >= 0
      ? Math.floor(options.maxRedirects)
      : DEFAULT_MAX_SAME_ORIGIN_REDIRECTS;
  const allowCrossOrigin = options.allowCrossOrigin === true;

  let currentMethod = (options.method ?? "GET").toUpperCase();
  const canHaveBody = currentMethod !== "GET" && currentMethod !== "HEAD";
  let currentBody: BodyInit | undefined =
    !canHaveBody || options.body === undefined || options.body === null
      ? undefined
      : typeof options.body === "string" || options.body instanceof Uint8Array || options.body instanceof ArrayBuffer
        ? (options.body as BodyInit)
        : JSON.stringify(options.body);
  const currentHeaders = normalizeHeaders(options.headers);

  const ctrl = new AbortController();
  const extSignal = options.signal;
  let onExternalAbort: (() => void) | null = null;
  if (extSignal) {
    if (extSignal.aborted) {
      ctrl.abort(extSignal.reason);
    } else {
      onExternalAbort = () => ctrl.abort(extSignal.reason);
      extSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    if (extSignal && onExternalAbort) {
      extSignal.removeEventListener("abort", onExternalAbort);
    }
  };

  try {
    for (let hop = 0; ; hop++) {
      const fetchInit: RequestInit = {
        method: currentMethod,
        redirect: "manual",
        signal: ctrl.signal,
        ...(Object.keys(currentHeaders).length > 0 ? { headers: currentHeaders } : {}),
        ...(currentBody !== undefined ? { body: currentBody } : {})
      };
      const res = await fetch(currentUrl.toString(), fetchInit);

      if (redirectPolicy === "same-origin" && REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        if (location) {
          await res.body?.cancel().catch(() => {});
          if (hop >= maxRedirects) {
            throw new VibecodeError("CONTRACT_INVALID", `Exceeded maximum redirect count (${maxRedirects}).`);
          }
          let nextUrl: URL;
          try {
            nextUrl = resolveSafeTargetUrl(location, currentUrl, { allowCrossOrigin });
          } catch (err: unknown) {
            throw new VibecodeError("CONTRACT_INVALID", errorMessage(err));
          }
          validateHttpUrlNoSsrf(nextUrl.toString(), { label: "Redirect URL" });
          if (allowCrossOrigin && nextUrl.origin !== currentUrl.origin) {
            stripCrossOriginSensitiveHeaders(currentHeaders);
          }
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
            currentMethod = "GET";
            currentBody = undefined;
            deleteHeaderCaseInsensitive(currentHeaders, "content-type");
            deleteHeaderCaseInsensitive(currentHeaders, "content-length");
          }
          currentUrl = nextUrl;
          continue;
        }
      }

      return {
        response: res,
        finalUrl: currentUrl.toString(),
        headers: extractResponseHeaders(res),
        cleanup,
        controller: ctrl
      };
    }
  } catch (err: unknown) {
    cleanup();
    throw err;
  }
}

export async function safeFetchResponse(url: string, options: SafeFetchOptions = {}): Promise<SafeFetchResponseResult> {
  const { response, finalUrl, headers, cleanup } = await safeFetchResponseInternal(url, options);
  return { response, finalUrl, headers, cleanup };
}

export async function safeFetchBounded(url: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const { response, finalUrl, headers, cleanup, controller } = await safeFetchResponseInternal(url, options);
  try {
    const { text, truncated } = await readBoundedResponseText(response, options.maxBodyBytes, {
      onOverflow: options.onOverflow,
      signal: controller.signal,
      abortController: controller
    });
    let json: unknown = null;
    if (!truncated && text) {
      try {
        json = JSON.parse(text);
      } catch {
        // non-JSON response body
      }
    }
    const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const setCookies =
      typeof getSetCookie === "function"
        ? getSetCookie.call(response.headers)
        : headers["set-cookie"]
          ? [headers["set-cookie"]]
          : [];
    return {
      status: response.status,
      url: finalUrl,
      headers,
      setCookies,
      text,
      json,
      truncated
    };
  } finally {
    cleanup();
  }
}

export function sanitizeHttpBaseUrl(rawBase: string | undefined): string {
  if (!rawBase || !rawBase.trim()) return "";
  try {
    const parsed = parseSafeHttpBaseUrl(rawBase.trim());
    parsed.username = "";
    parsed.password = "";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return "";
  }
}

export function buildSafeProbeUrl(
  baseUrl: string,
  pathname: string,
  query?: Record<string, string> | ReadonlyArray<[string, string]>
): string {
  const baseObj = parseSafeHttpBaseUrl(baseUrl);
  baseObj.username = "";
  baseObj.password = "";
  const basePath = baseObj.pathname.replace(/\/+$/, "");
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const url = new URL(baseObj.origin);
  url.pathname = `${basePath}${cleanPath}` || "/";
  if (query) {
    if (Array.isArray(query)) {
      for (const [k, v] of query) {
        if (k && !isForbiddenObjectKey(k)) {
          url.searchParams.append(k, String(v));
        }
      }
    } else {
      for (const [k, v] of Object.entries(query as Record<string, string>)) {
        if (k && !isForbiddenObjectKey(k)) {
          url.searchParams.set(k, String(v));
        }
      }
    }
  }
  return validateHttpUrlNoSsrf(url.toString(), { label: "Probe URL" }).toString();
}

export function slugifyId(text: string, fallback = "root", camelCaseSplit = false): string {
  const raw = String(text || "");
  const pre = camelCaseSplit ? raw.replace(/([a-z0-9])([A-Z])/g, "$1-$2") : raw;
  const s = pre
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

export function allocateUniqueId(
  base: string,
  used: Set<string>,
  options: { prefix?: string; camelCaseSplit?: boolean } = {}
): string {
  const rawPrefix = options.prefix === undefined ? "inv-" : options.prefix;
  const normPrefix = rawPrefix ? (rawPrefix.endsWith("-") ? rawPrefix : `${rawPrefix}-`) : "";
  const fallback = normPrefix ? normPrefix.slice(0, -1) : "id";
  let id = slugifyId(base, fallback, options.camelCaseSplit === true);
  if (normPrefix && !id.startsWith(normPrefix)) {
    id = `${normPrefix}${id}`;
  }
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let n = 2;
  while (used.has(`${id}-${n}`)) n += 1;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}
