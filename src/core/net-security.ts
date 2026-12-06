import dns from "node:dns";
import net from "node:net";
import { VibecodeError } from "./errors.js";
import { STRICT_CONTROL_CHARS_RE, asciiLower } from "./security.js";

export const BLOCKED_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data"
]);

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function stripIpZoneAndBrackets(raw: string): string {
  let s = asciiLower(stripIpv6Brackets(raw));
  const pctIdx = s.indexOf("%");
  if (pctIdx >= 0) {
    s = s.slice(0, pctIdx);
  }
  return s.replace(/\.+$/, "");
}

export function parseDottedIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function parseIpv6Words(raw: string): number[] | null {
  if (!raw || !raw.includes(":")) return null;
  const dblIdx = raw.indexOf("::");
  if (dblIdx !== -1 && raw.indexOf("::", dblIdx + 2) !== -1) return null;

  const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingIpv4 && i === tokens.length - 1 && tok.includes(".")) {
        const ipv4 = parseDottedIpv4(tok);
        if (!ipv4) return null;
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  if (dblIdx === -1) {
    const words = parseSide(raw, true);
    return words && words.length === 8 ? words : null;
  }

  const leftStr = raw.slice(0, dblIdx);
  const rightStr = raw.slice(dblIdx + 2);
  const left = parseSide(leftStr, rightStr.length === 0);
  const right = parseSide(rightStr, true);
  if (!left || !right) return null;
  const fillCount = 8 - (left.length + right.length);
  if (fillCount < 1) return null;
  return [...left, ...new Array<number>(fillCount).fill(0), ...right];
}

export function isIpv6Unspecified(host: string): boolean {
  const cleaned = asciiLower(stripIpv6Brackets(host));
  if (!cleaned.includes(":")) return false;
  const words = parseIpv6Words(cleaned);
  return words !== null && words.every((w) => w === 0);
}

export function isNonCanonicalNumericIpv4Host(host: string): boolean {
  const cleaned = stripIpv6Brackets(host);
  if (!cleaned || cleaned.includes(":")) return false;
  const withoutTrailingDot = cleaned.endsWith(".") ? cleaned.slice(0, -1) : cleaned;
  if (!withoutTrailingDot) return false;
  const parts = withoutTrailingDot.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  const allNumericParts = parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p));
  if (!allNumericParts) return false;
  return parseDottedIpv4(cleaned) === null;
}

export function isBlockedMetadataHostname(host: string): boolean {
  const cleaned = stripIpZoneAndBrackets(host);
  return BLOCKED_METADATA_HOSTNAMES.has(cleaned) || cleaned.endsWith(".metadata.google.internal");
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

export function isLoopbackIp(rawIp: string): boolean {
  if (typeof rawIp !== "string") return false;
  const cleaned = asciiLower(stripIpv6Brackets(rawIp));
  if (!cleaned || cleaned.includes("%")) return false;

  const ipKind = net.isIP(cleaned);
  if (ipKind === 4) {
    const octets = parseDottedIpv4(cleaned);
    return octets !== null && octets[0] === 127;
  }
  if (ipKind === 6) {
    const words = parseIpv6Words(cleaned);
    if (!words) return false;
    // ::1
    if (
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 1
    ) {
      return true;
    }
    // IPv4-mapped ::ffff:127.0.0.0/8
    const isV4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff;
    if (isV4Mapped) {
      const a = (words[6] >> 8) & 0xff;
      return a === 127;
    }
    return false;
  }
  return false;
}

export function isBlockedMetadataOrLinkLocalIp(rawIp: string): boolean {
  if (typeof rawIp !== "string") return false;
  const cleaned = stripIpZoneAndBrackets(rawIp);
  if (!cleaned) return false;

  if (cleaned.includes(":")) {
    const words = parseIpv6Words(cleaned);
    if (!words) return false;
    // fe80::/10 link-local (fe80..febf)
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // AWS EC2 IPv6 metadata fd00:ec2::254
    if (
      words[0] === 0xfd00 &&
      words[1] === 0x0ec2 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 0x0254
    ) {
      return true;
    }
    // IPv4-mapped (::ffff:a.b.c.d)
    const isV4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff;
    // IPv4-translated (::ffff:0:a.b.c.d)
    const isV4Translated =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0xffff &&
      words[5] === 0;
    // IPv4-compatible (::a.b.c.d)
    const isV4Compat =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      (words[6] !== 0 || words[7] > 1);
    // NAT64 well-known prefix (64:ff9b::/96)
    const isNat64WellKnown =
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0;
    // NAT64 local-use prefix (64:ff9b:1::/48)
    const isNat64LocalUse =
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      words[2] === 0x0001;

    if (isV4Mapped || isV4Translated || isV4Compat || isNat64WellKnown || isNat64LocalUse) {
      const a = (words[6] >> 8) & 0xff;
      const b = words[6] & 0xff;
      const c = (words[7] >> 8) & 0xff;
      const d = words[7] & 0xff;
      return isBlockedIpv4Octets(a, b, c, d);
    }
    return false;
  }

  const direct = parseDottedIpv4(cleaned);
  if (direct) {
    return isBlockedIpv4Octets(direct[0], direct[1], direct[2], direct[3]);
  }

  if (!/[\s/?#@\\]/.test(cleaned)) {
    try {
      const normalized = new URL(`http://${cleaned}`).hostname.replace(/\.+$/, "");
      const normOctets = parseDottedIpv4(normalized);
      if (normOctets) {
        return isBlockedIpv4Octets(normOctets[0], normOctets[1], normOctets[2], normOctets[3]);
      }
    } catch {
      // ignore non-URL host forms
    }
  }

  return false;
}

export interface ValidateHttpUrlNoSsrfOptions {
  allowWs?: boolean;
  allowUserinfo?: boolean;
  stripSearchAndHash?: boolean;
  errorCode?: string;
  label?: string;
}

export function validateHttpUrlNoSsrf(rawUrl: string, options: ValidateHttpUrlNoSsrfOptions = {}): URL {
  const code = options.errorCode ?? "CONTRACT_INVALID";
  const label = options.label ?? "URL";
  if (typeof rawUrl !== "string") {
    throw new VibecodeError(code, `${label} must be a non-empty string.`);
  }
  if (STRICT_CONTROL_CHARS_RE.test(rawUrl)) {
    throw new VibecodeError(code, `${label} must not contain control characters.`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new VibecodeError(code, `${label} must not be empty.`);
  }
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\") ||
    /^(?:https?|wss?):\/\/\//i.test(trimmed) ||
    /^(?:https?|wss?):\\/i.test(trimmed)
  ) {
    throw new VibecodeError(code, `Malformed ${label}.`);
  }
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx >= 0) {
    const after = trimmed.slice(schemeIdx + 3);
    const pathStart = after.search(/[/?#]/);
    const authority = pathStart === -1 ? after : after.slice(0, pathStart);
    if (authority.includes("\\")) {
      throw new VibecodeError(code, `${label} authority must not contain backslashes.`);
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VibecodeError(code, `Invalid ${label}.`);
  }

  const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
  const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
  if (options.allowWs) {
    if (!isHttp && !isWs) {
      throw new VibecodeError(
        code,
        `Unsupported ${label} protocol "${parsed.protocol}" (only http:, https:, ws:, and wss: are allowed).`
      );
    }
  } else if (!isHttp) {
    throw new VibecodeError(
      code,
      `Unsupported ${label} protocol "${parsed.protocol}" (only http: and https: are allowed).`
    );
  }
  if (!parsed.hostname) {
    throw new VibecodeError(code, `${label} is missing a hostname.`);
  }
  if (!options.allowUserinfo && (parsed.username !== "" || parsed.password !== "")) {
    throw new VibecodeError(code, `${label} must not embed userinfo credentials.`);
  }

  if (isBlockedMetadataHostname(parsed.hostname)) {
    throw new VibecodeError(code, `${label} points to a blocked cloud metadata hostname.`);
  }
  if (isBlockedMetadataOrLinkLocalIp(parsed.hostname)) {
    throw new VibecodeError(code, `${label} points to a blocked metadata or link-local IP address.`);
  }

  if (options.stripSearchAndHash) {
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
  }
  return parsed;
}

export interface PinnedDnsLookupOptions {
  mode: "loopback-only" | "block-metadata";
  errorMessage?: string;
}

export function createPinnedDnsLookup(options: PinnedDnsLookupOptions): net.LookupFunction {
  const mode = options.mode;
  const isAllowedIp = (ip: string): boolean =>
    mode === "loopback-only" ? isLoopbackIp(ip) : !isBlockedMetadataOrLinkLocalIp(ip);
  const defaultMsg =
    mode === "loopback-only"
      ? "DNS lookup resolved to a non-loopback IP address."
      : "DNS lookup resolved to a blocked metadata or link-local IP address.";
  const msg = options.errorMessage ?? defaultMsg;

  return (hostname, lookupOptions, callback) => {
    const opts: dns.LookupOptions =
      typeof lookupOptions === "number"
        ? { family: lookupOptions }
        : (lookupOptions && typeof lookupOptions === "object" ? lookupOptions : {});

    dns.lookup(hostname, opts, (err, address, family) => {
      if (err) {
        if (opts.all) {
          callback(err, []);
        } else {
          callback(err, "", 0);
        }
        return;
      }

      if (Array.isArray(address)) {
        if (mode === "loopback-only" && address.length === 0) {
          const emptyErr = new Error(options.errorMessage ?? "DNS lookup returned no addresses.") as NodeJS.ErrnoException;
          emptyErr.code = "ERR_SSRF_BLOCKED";
          callback(emptyErr, []);
          return;
        }
        for (const entry of address) {
          if (!entry || typeof entry.address !== "string" || !isAllowedIp(entry.address)) {
            const blockedErr = new Error(msg) as NodeJS.ErrnoException;
            blockedErr.code = "ERR_SSRF_BLOCKED";
            callback(blockedErr, []);
            return;
          }
        }
        callback(null, address, family);
        return;
      }

      if (typeof address !== "string" || !isAllowedIp(address)) {
        const blockedErr = new Error(msg) as NodeJS.ErrnoException;
        blockedErr.code = "ERR_SSRF_BLOCKED";
        callback(blockedErr, "", 0);
        return;
      }

      callback(null, address, family);
    });
  };
}
