import { isIP } from "node:net";
import { domainToASCII, domainToUnicode } from "node:url";

export type DestinationTransport = "https" | "internal-http";

export type ParsedDestination = {
  url: string;
  basePath: string;
  hostname: string;
  transport: DestinationTransport;
};

export type DestinationKeyMatcher = (value: string, key: string) => boolean;

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function looksLikeJson(value: string): boolean {
  const trimmed = value.trimStart();
  return value.includes("\\") || trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"');
}

function destinationPath(value: string): string {
  const scheme = value.indexOf("://");
  if (scheme < 0) return value;
  const pathStart = value.indexOf("/", scheme + 3);
  return pathStart < 0 ? "" : value.slice(pathStart);
}

function hasForbiddenRawSyntax(value: string): boolean {
  if (value.includes("%") || value.includes("\\") || value.includes("{") || value.includes("}") || value.includes('"')) return true;
  if (value.includes("?") || value.includes("#")) return true;
  const path = destinationPath(value);
  return path.includes("[") || path.includes("]");
}

function hasForbiddenPathSyntax(value: string): boolean {
  return (
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("{") ||
    value.includes("}") ||
    value.includes('"') ||
    value.includes("[") ||
    value.includes("]")
  );
}

function hasTraversal(value: string): boolean {
  return value.split("/").some((segment) => segment === "." || segment === "..");
}

function hasApiSuffix(value: string): boolean {
  return /(?:^|\/)api\/v1(?:\/|$)/i.test(value);
}

function ipv4Value(host: string): number | undefined {
  if (isIP(host) !== 4) return undefined;
  return host.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

function privateIpv4(value: number): boolean {
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function privateIpv6(host: string): boolean {
  const value = host.toLowerCase().split("%")[0]!;
  if (value === "::" || value === "::1") return true;
  const first = value.split(":")[0];
  if (first && /^[0-9a-f]{1,4}$/.test(first)) {
    const bits = Number.parseInt(first, 16);
    if ((bits & 0xfe00) === 0xfc00 || (bits & 0xffc0) === 0xfe80) return true;
  }
  const mapped = value.match(/^::ffff:(.+)$/);
  if (mapped) {
    const ipv4 = ipv4Value(mapped[1]!);
    if (ipv4 !== undefined) return privateIpv4(ipv4);
  }
  return false;
}

/** Cleartext is limited to the same explicit internal Docker/LAN destinations as before. */
export function isInternalDestinationHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const ipv4 = ipv4Value(host);
  if (ipv4 !== undefined) return privateIpv4(ipv4);
  if (isIP(host) === 6) return privateIpv6(host);
  const name = host.replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost") || name === "host.docker.internal") return true;
  if (!name.includes(".")) return true;
  return [".local", ".internal", ".lan", ".home", ".docker"].some((suffix) => name.endsWith(suffix));
}

/** Case-fold credential material consistently across raw, decoded and normalized forms. */
export function credentialCaseFold(value: string): string {
  return value.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFC");
}

/** Decode punycode labels without evaluating or executing destination content. */
export function idnaDecodeLabels(value: string): string[] {
  const decoded = new Set<string>();
  for (const match of value.matchAll(/xn--[a-z0-9-]+/gi)) {
    try {
      const label = domainToUnicode(match[0]);
      if (label && label !== match[0]) decoded.add(label);
    } catch {
      // The containing destination fails closed through the representation parser.
    }
  }
  return [...decoded];
}

/**
 * Return raw, repeatedly percent-decoded, URL-normalized, Unicode-normalized and IDNA forms.
 * Undefined means malformed input or a decoding cycle; callers must fail closed.
 */
export function destinationRepresentations(input: string): string[] | undefined {
  if (typeof input !== "string" || !isWellFormedUnicode(input)) return undefined;
  try {
    const forms = new Set<string>();
    const add = (value: string): void => {
      if (!value) return;
      forms.add(value);
      forms.add(value.toLowerCase());
      forms.add(value.normalize("NFC"));
      forms.add(value.normalize("NFKC"));
    };
    const addHost = (host: string): void => {
      add(host);
      for (const candidate of [host, host.replace(/^\[|\]$/g, "")]) {
        try {
          const unicode = domainToUnicode(candidate);
          add(unicode);
          add(domainToASCII(unicode));
          add(domainToUnicode(domainToASCII(unicode)));
        } catch {
          // Invalid IDNA input is rejected by the parser or fails the key check closed.
        }
      }
      for (const label of idnaDecodeLabels(host)) add(label);
    };

    const seen = new Set<string>();
    let current = input;
    while (true) {
      if (seen.has(current) || seen.size > input.length + 1 || !isWellFormedUnicode(current)) return undefined;
      seen.add(current);
      add(current);
      for (const label of idnaDecodeLabels(current)) add(label);

      let parsed: URL | undefined;
      try {
        parsed = new URL(current);
      } catch {
        // Bare paths and other non-URL representations are still inspected as text.
      }
      if (parsed) {
        add(parsed.href);
        add(parsed.origin);
        add(parsed.pathname);
        add(parsed.search);
        add(parsed.hash);
        add(parsed.username);
        add(parsed.password);
        addHost(parsed.hostname);
        if (parsed.port) add(`${parsed.hostname}:${parsed.port}`);
      }

      let next: string;
      try {
        next = decodeURIComponent(current.replace(/\+/g, " "));
      } catch {
        return undefined;
      }
      if (next === current) return [...forms];
      current = next;
    }
  } catch {
    return undefined;
  }
}

/** Check every representation with the caller's existing iterative credential matcher. */
export function destinationContainsCredential(input: string, keys: (string | undefined)[], contains: DestinationKeyMatcher): boolean {
  const representations = destinationRepresentations(input);
  if (!representations) return true;
  for (const key of keys) {
    if (!key) continue;
    for (const representation of representations) {
      try {
        if (contains(representation, key)) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

/** Parse and normalize one fixed HTTP(S) destination, rejecting every unsafe representation. */
export function parseDestination(input: string): ParsedDestination | undefined {
  const representations = destinationRepresentations(input);
  if (!representations) return undefined;
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    !isWellFormedUnicode(input) ||
    /\s/.test(input) ||
    hasControl(input) ||
    hasForbiddenRawSyntax(input) ||
    looksLikeJson(input)
  )
    return undefined;

  const scheme = input.indexOf("://");
  if (scheme < 0) return undefined;
  const pathStart = input.indexOf("/", scheme + 3);
  const rawPath = pathStart < 0 ? "/" : input.slice(pathStart);
  if (rawPath.includes("//") || /%2f|%5c|%00/i.test(rawPath)) return undefined;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (hasForbiddenPathSyntax(decodedPath) || hasTraversal(decodedPath) || hasApiSuffix(decodedPath)) return undefined;

  // Inspect normalized and decoded representations as well as the raw input. URL parsers can
  // otherwise hide traversal, encoded delimiters, or a credential behind normalization.
  for (const representation of representations) {
    if (!isWellFormedUnicode(representation)) return undefined;
    let parsed: URL | undefined;
    try {
      parsed = new URL(representation);
    } catch {
      continue;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    let path = parsed.pathname;
    for (let round = 0; round < representations.length + 1; round++) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(path);
      } catch {
        return undefined;
      }
      if (hasForbiddenPathSyntax(path) || hasForbiddenPathSyntax(decoded) || hasTraversal(decoded) || hasApiSuffix(decoded)) {
        return undefined;
      }
      if (decoded === path) break;
      path = decoded;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  let normalizedPath: string;
  try {
    normalizedPath = decodeURIComponent(parsed.pathname).normalize("NFC").replace(/\/+$/, "");
  } catch {
    return undefined;
  }
  if (hasForbiddenPathSyntax(normalizedPath) || hasApiSuffix(normalizedPath) || hasApiSuffix(decodedPath) || hasTraversal(normalizedPath)) {
    return undefined;
  }
  const basePath = normalizedPath;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "0.0.0.0" || hostname === "::") return undefined;
  if (parsed.protocol === "http:" && !isInternalDestinationHost(hostname)) return undefined;
  return {
    url: `${parsed.origin}${basePath}`,
    basePath: basePath || "/",
    hostname,
    transport: parsed.protocol === "https:" ? "https" : "internal-http",
  };
}
