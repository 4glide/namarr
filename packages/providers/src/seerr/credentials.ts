import { credentialCaseFold, idnaDecodeLabels } from "./destination.ts";

export function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function apiKeyForms(apiKey: string): string[] {
  const forms = new Set<string>([apiKey]);
  const add = (form: string) => {
    if (form) forms.add(form);
  };
  try {
    add(encodeURIComponent(apiKey));
  } catch {
    // A lone surrogate cannot be encoded; the raw and decoded checks still apply.
  }
  try {
    add(encodeURI(apiKey));
  } catch {
    // See above.
  }
  try {
    const params = new URLSearchParams();
    params.set("key", apiKey);
    const serialized = params.toString();
    add(serialized.slice(serialized.indexOf("=") + 1));
  } catch {
    // See above.
  }
  try {
    const json = JSON.stringify(apiKey);
    add(json);
    add(json.slice(1, -1));
  } catch {
    // The raw and decoded checks still apply.
  }
  const fullyEncoded = Array.from(new TextEncoder().encode(apiKey), (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  add(fullyEncoded);
  return [...forms];
}

const JSON_SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function readUnicodeEscape(value: string, start: number): { code: number; end: number } {
  if (value[start] !== "\\" || value[start + 1]?.toLowerCase() !== "u") throw new Error("not a Unicode escape");
  if (value[start + 2] === "{") {
    const close = value.indexOf("}", start + 3);
    if (close < 0) throw new Error("unterminated Unicode escape");
    const hex = value.slice(start + 3, close);
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new Error("invalid Unicode escape");
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff) throw new Error("Unicode code point out of range");
    return { code, end: close };
  }
  const hex = value.slice(start + 2, start + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("invalid Unicode escape");
  return { code: Number.parseInt(hex, 16), end: start + 5 };
}

/** Decode JSON and JSON5-style Unicode escapes without evaluating input. */
function decodeJsonEscapes(value: string): string {
  let output = "";
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (character !== "\\") {
      output += character;
      continue;
    }
    const next = value[index + 1];
    if (next === undefined) {
      output += character;
      continue;
    }
    if (next.toLowerCase() === "u") {
      const first = readUnicodeEscape(value, index);
      const code = first.code;
      if (code >= 0xd800 && code <= 0xdbff) {
        const secondStart = first.end + 1;
        if (value[secondStart] !== "\\" || value[secondStart + 1]?.toLowerCase() !== "u") throw new Error("lone high surrogate");
        const second = readUnicodeEscape(value, secondStart);
        if (second.code < 0xdc00 || second.code > 0xdfff) throw new Error("invalid surrogate pair");
        output += String.fromCodePoint(0x10000 + ((code - 0xd800) << 10) + (second.code - 0xdc00));
        index = second.end;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) throw new Error("lone low surrogate");
      output += code <= 0xffff ? String.fromCharCode(code) : String.fromCodePoint(code);
      index = first.end;
      continue;
    }
    const simple = JSON_SIMPLE_ESCAPES[next];
    output += simple ?? `${character}${next}`;
    index++;
  }
  return output;
}

export function isWellFormedUnicode(value: string): boolean {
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

export function looksLikeJson(value: string): boolean {
  const trimmed = value.trimStart();
  return value.includes("\\") || trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"');
}

const SAFE_ASCII_FIELD = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

export function isSafeAsciiField(value: unknown): value is string {
  return typeof value === "string" && SAFE_ASCII_FIELD.test(value) && isWellFormedUnicode(value) && !hasControl(value);
}

/** Match a key using iterative, progress-bounded decoding and fail closed on cycles or malformed input. */
function containsApiKeyInString(value: string, apiKey: string, stack: ValueWorkItem[], jsonAncestors: Set<string>): boolean {
  if (!apiKey) return false;
  if (!isWellFormedUnicode(value) || !isWellFormedUnicode(apiKey)) return true;
  const forms = apiKeyForms(apiKey);
  let normalizedKey = apiKey;
  let compatibilityKey = apiKey;
  try {
    normalizedKey = apiKey.normalize("NFC");
    compatibilityKey = apiKey.normalize("NFKC");
  } catch {
    return true;
  }
  const foldedKey = credentialCaseFold(apiKey);
  const foldedForms = forms.map((form) => credentialCaseFold(form));
  const foldedNormalizedKey = credentialCaseFold(normalizedKey);
  const foldedCompatibilityKey = credentialCaseFold(compatibilityKey);
  const matches = (candidate: string): boolean => {
    try {
      const folded = credentialCaseFold(candidate);
      return folded.includes(foldedKey) || foldedForms.some((form) => folded.includes(form));
    } catch {
      return true;
    }
  };
  const matchesNormalized = (candidate: string): boolean => {
    try {
      const nfc = credentialCaseFold(candidate.normalize("NFC"));
      const nfkc = credentialCaseFold(candidate.normalize("NFKC"));
      return nfc.includes(foldedNormalizedKey) || nfkc.includes(foldedCompatibilityKey);
    } catch {
      return true;
    }
  };
  const seen = new Set<string>();
  let current = value;
  while (true) {
    if (seen.has(current)) return true;
    seen.add(current);
    if (seen.size > value.length + 1 || !isWellFormedUnicode(current)) return true;
    if (matches(current) || matchesNormalized(current)) return true;
    for (const decoded of idnaDecodeLabels(current)) {
      if (matches(decoded) || matchesNormalized(decoded)) return true;
    }
    if (looksLikeJson(current)) {
      try {
        const parsed: unknown = JSON.parse(current);
        if (typeof parsed === "string") {
          if (parsed === current) return true;
          current = parsed;
          continue;
        }
        stack.push({ value: parsed, jsonAncestors: new Set(jsonAncestors).add(current) });
        return false;
      } catch {
        // Decoding below may make the input valid; malformed JSON-like input will fail closed.
      }
    }
    let next = current;
    try {
      next = decodeJsonEscapes(current);
    } catch {
      return true;
    }
    if (next === current) {
      try {
        next = decodeURIComponent(current.replace(/\+/g, " "));
      } catch {
        return true;
      }
    }
    if (next === current && looksLikeJson(current)) {
      try {
        const parsed: unknown = JSON.parse(current);
        if (typeof parsed === "string") {
          if (parsed === current) return true;
          next = parsed;
        } else {
          stack.push({ value: parsed, jsonAncestors: new Set(jsonAncestors).add(current) });
          return false;
        }
      } catch {
        return true;
      }
    }
    if (next === current) return false;
    current = next;
  }
}

/** Inspect parsed objects/arrays as well as string forms through the iterative value walker. */
export function containsApiKey(value: string, apiKey: string): boolean {
  return valueContainsApiKey(value, apiKey);
}

const SENSITIVE_PROJECTION_FIELDS = new Set([
  "key",
  "apikey",
  "xapikey",
  "authorization",
  "token",
  "secret",
  "password",
  "credential",
  "credentials",
  "keyfile",
  "keypath",
  "fingerprint",
  "privatemarker",
  "mediainfo",
  "request",
  "headers",
  "user",
]);

function isSensitiveProjectionField(name: string): boolean {
  const seen = new Set<string>();
  let current = name;
  while (true) {
    if (seen.has(current)) return true;
    seen.add(current);
    if (seen.size > name.length + 1) return true;
    let next = current;
    try {
      next = decodeJsonEscapes(current);
    } catch {
      return true;
    }
    if (next === current) {
      try {
        next = decodeURIComponent(current.replace(/\+/g, " "));
      } catch {
        return true;
      }
    }
    if (next === current) break;
    current = next;
  }
  try {
    const normalized = current
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return SENSITIVE_PROJECTION_FIELDS.has(normalized);
  } catch {
    return true;
  }
}

type ValueWorkItem = { value: unknown; jsonAncestors: Set<string> };

/** Iterative raw/parsed JSON inspection with cycle detection and no recursion-depth cutoff. */
function valueContainsApiKey(value: unknown, apiKey: string): boolean {
  const stack: ValueWorkItem[] = [{ value, jsonAncestors: new Set() }];
  const seenObjects = new WeakSet<object>();
  try {
    while (stack.length) {
      const item = stack.pop()!;
      const current = item.value;
      if (typeof current === "string") {
        if (!isWellFormedUnicode(current) || item.jsonAncestors.has(current)) return true;
        const ancestors = new Set(item.jsonAncestors);
        ancestors.add(current);
        if (containsApiKeyInString(current, apiKey, stack, ancestors)) return true;
        continue;
      }
      if (current === null) continue;
      if (current === undefined) return true;
      if (typeof current === "number") {
        if (!Number.isFinite(current) || containsApiKey(String(current), apiKey)) return true;
        continue;
      }
      if (typeof current === "boolean") {
        if (containsApiKey(String(current), apiKey)) return true;
        continue;
      }
      if (typeof current !== "object") return true;
      if (seenObjects.has(current)) return true;
      seenObjects.add(current);
      if (Array.isArray(current)) {
        if (Object.getOwnPropertySymbols(current).length) return true;
        for (const name of Object.getOwnPropertyNames(current)) {
          if (name === "length") continue;
          if (!/^(0|[1-9][0-9]*)$/.test(name)) return true;
          const descriptor = Object.getOwnPropertyDescriptor(current, name);
          if (!descriptor?.enumerable || !("value" in descriptor)) return true;
        }
        for (let index = 0; index < current.length; index++) {
          if (!Object.hasOwn(current, String(index))) return true;
          stack.push({ value: current[index], jsonAncestors: item.jsonAncestors });
        }
        continue;
      }
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) return true;
      for (const name of Object.getOwnPropertyNames(current)) {
        if (!isSafeAsciiField(name) || isSensitiveProjectionField(name) || containsApiKeyInString(name, apiKey, stack, item.jsonAncestors))
          return true;
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (!descriptor?.enumerable || !("value" in descriptor)) return true;
        stack.push({ value: descriptor.value, jsonAncestors: item.jsonAncestors });
      }
      if (Object.getOwnPropertySymbols(current).length) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/** Check raw fields, serialized text, and the parsed JSON value independently. */
export function isValueKeyFree(value: unknown, apiKey: string, contractRevision?: string): boolean {
  if (value === undefined) return true;
  if (valueContainsApiKey(value, apiKey) || (contractRevision !== undefined && valueContainsApiKey(value, contractRevision))) return false;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (
    serialized === undefined ||
    containsApiKey(serialized, apiKey) ||
    (contractRevision !== undefined && containsApiKey(serialized, contractRevision))
  )
    return false;
  try {
    const parsed: unknown = JSON.parse(serialized);
    return !valueContainsApiKey(parsed, apiKey) && (contractRevision === undefined || !valueContainsApiKey(parsed, contractRevision));
  } catch {
    return false;
  }
}
