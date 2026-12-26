import { msg } from "@namarr/core/i18n";
import { MemoryCache, type ProviderCache } from "../cache.ts";
import { ProviderError, ProviderHttp } from "../http.ts";
import { containsApiKey, hasControl, isSafeAsciiField, isValueKeyFree, isWellFormedUnicode, looksLikeJson } from "./credentials.ts";
import { destinationContainsCredential as destinationHasCredential, parseDestination } from "./destination.ts";

export const SEERR_CONTRACT_REVISION = "seerr-v1@3.5.2";
export const SEERR_MIN_START_INTERVAL_MS = 200;
export const SEERR_MAX_CONCURRENT = 2;
export const SEERR_ATTEMPT_TIMEOUT_MS = 10_000;
export const SEERR_MAX_ATTEMPTS = 3;
export const SEERR_CACHE_TTL_SECONDS = {
  search: 24 * 60 * 60,
  details: 7 * 24 * 60 * 60,
  completedSeason: 7 * 24 * 60 * 60,
  ongoingSeason: 6 * 60 * 60,
  absence: 60 * 60,
} as const;

export type SeerrErrorCategory = "setup" | "access" | "redirect" | "timeout" | "network" | "invalid-data" | "rate-limit" | "upstream";

export const SEERR_ERRORS: Readonly<Record<SeerrErrorCategory, string>> = {
  setup: msg("seerr_error_setup"),
  access: msg("seerr_error_access"),
  redirect: msg("seerr_error_redirect"),
  timeout: msg("seerr_error_timeout"),
  network: msg("seerr_error_network"),
  "invalid-data": msg("seerr_error_invalid"),
  "rate-limit": msg("seerr_error_rate_limit"),
  upstream: msg("seerr_error_upstream"),
};

export class SeerrError extends ProviderError {
  constructor(
    readonly category: SeerrErrorCategory,
    status?: number,
  ) {
    super(`Seerr: ${SEERR_ERRORS[category]}`, status);
    this.name = "SeerrError";
  }
}

export type SeerrQueryValue = string | number | boolean | undefined;
export type SeerrQuery = Record<string, SeerrQueryValue>;
export type SeerrRequestOptions = {
  query?: SeerrQuery;
  /** Optional hard bound for a buffered image response. */
  maxBytes?: number;
};

export type SeerrCacheScope = {
  operation: string;
  kind: string;
  query?: string;
  id?: string;
  page?: number;
  season?: number;
  language?: string;
  order?: string;
  responseVersion?: string;
  parameters?: Record<string, SeerrQueryValue>;
};

export type SeerrClientOptions = {
  baseUrl: string;
  /** Direct provider use. Server configuration normally supplies protectedHeaders instead. */
  apiKey?: string;
  /** A server-owned callback; the key is validated and retained only in a private field. */
  protectedHeaders?: () => Headers;
  cache?: ProviderCache;
  fetch?: typeof fetch;
  now?: () => number;
  contractRevision?: string;
  defaultLanguage?: string;
};

export type SeerrStatus = {
  version: string;
  commitTag?: string;
  restartRequired?: boolean;
};

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const SENSITIVE_QUERY_KEYS = new Set(["api_key", "apikey", "authorization", "key", "token", "x-api-key"]);
const MISSING = { namarrSeerrConfirmedAbsence: true } as const;
const FETCH_IMPL = Symbol("namarrSeerrFetchImpl");
const MAX_BYTES = Symbol("namarrSeerrMaxBytes");

function invalidSetup(): never {
  throw new SeerrError("setup");
}

function invalidData(): never {
  throw new SeerrError("invalid-data");
}

function asSeerrError(error: unknown, category: SeerrErrorCategory = "upstream"): SeerrError {
  return error instanceof SeerrError ? error : new SeerrError(category);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function hasForbiddenEscapeSyntax(value: string): boolean {
  return (
    value.includes("%") ||
    value.includes("\\") ||
    value.includes("{") ||
    value.includes("}") ||
    value.includes("[") ||
    value.includes("]") ||
    value.includes('"')
  );
}

function destinationPath(value: string): string {
  const scheme = value.indexOf("://");
  if (scheme < 0) return value;
  const pathStart = value.indexOf("/", scheme + 3);
  return pathStart < 0 ? "" : value.slice(pathStart);
}

function hasForbiddenDestinationSyntax(value: string): boolean {
  if (value.includes("%") || value.includes("\\") || value.includes("{") || value.includes("}") || value.includes('"')) return true;
  const path = destinationPath(value);
  return path.includes("[") || path.includes("]");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function isSafePrimitiveString(value: unknown, allowEmpty = true): value is string {
  if (
    typeof value !== "string" ||
    !isWellFormedUnicode(value) ||
    hasControl(value) ||
    (!allowEmpty && value.length === 0) ||
    looksLikeJson(value) ||
    hasForbiddenEscapeSyntax(value)
  )
    return false;
  return true;
}

function isQueryPrimitive(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value === "string") return isSafePrimitiveString(value);
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "boolean";
}

const CACHE_SCOPE_FIELDS = new Set([
  "operation",
  "kind",
  "query",
  "id",
  "page",
  "season",
  "language",
  "order",
  "responseVersion",
  "parameters",
]);

function validateCacheScope(scope: SeerrCacheScope): void {
  try {
    if (!isPlainRecord(scope)) invalidSetup();
    for (const name of Object.getOwnPropertyNames(scope)) {
      if (!CACHE_SCOPE_FIELDS.has(name)) invalidSetup();
      const descriptor = Object.getOwnPropertyDescriptor(scope, name);
      if (!descriptor?.enumerable || !("value" in descriptor)) invalidSetup();
    }
    if (Object.getOwnPropertySymbols(scope).length) invalidSetup();
    if (
      !isSafeAsciiField(scope.operation) ||
      !isSafeAsciiField(scope.kind) ||
      !isSafePrimitiveString(scope.operation, false) ||
      !isSafePrimitiveString(scope.kind, false)
    )
      invalidSetup();
    const query = scope.query;
    if (query !== undefined && !isSafePrimitiveString(query, true)) invalidSetup();
    for (const field of ["id", "language", "order", "responseVersion"] as const) {
      const value = scope[field];
      if (value !== undefined && (!isSafeAsciiField(value) || !isSafePrimitiveString(value, true))) invalidSetup();
    }
    for (const field of ["page", "season"] as const) {
      const value = scope[field];
      if (value !== undefined && (!Number.isSafeInteger(value) || (field === "page" ? value < 1 : value < 0))) invalidSetup();
    }
    if (scope.parameters !== undefined) {
      if (!isPlainRecord(scope.parameters)) invalidSetup();
      for (const name of Object.getOwnPropertyNames(scope.parameters)) {
        const descriptor = Object.getOwnPropertyDescriptor(scope.parameters, name);
        if (!descriptor?.enumerable || !("value" in descriptor)) invalidSetup();
        if (!isSafeAsciiField(name) || !isSafePrimitiveString(name, false) || !isQueryPrimitive(scope.parameters[name])) invalidSetup();
      }
      if (Object.getOwnPropertySymbols(scope.parameters).length) invalidSetup();
    }
  } catch {
    invalidSetup();
  }
}

function assertValueKeyFree(value: unknown, apiKey: string, contractRevision?: string): void {
  if (!isValueKeyFree(value, apiKey, contractRevision)) invalidData();
}

function cloneKeyFree<T>(value: T, apiKey: string, contractRevision?: string): T {
  assertValueKeyFree(value, apiKey, contractRevision);
  return clone(value);
}

function isMissing(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && (value as { namarrSeerrConfirmedAbsence?: boolean }).namarrSeerrConfirmedAbsence === true
  );
}

export function normalizeSeerrKey(raw: string): string {
  if (typeof raw !== "string" || !isWellFormedUnicode(raw)) invalidSetup();
  const value = raw.replace(/(?:\r\n|\n|\r)$/, "");
  if (!value || value.trim() !== value || hasControl(value)) invalidSetup();
  try {
    const headers = new Headers();
    headers.set("X-Api-Key", value);
    if (headers.get("X-Api-Key") !== value) invalidSetup();
  } catch {
    invalidSetup();
  }
  return value;
}

function destinationIsUsable(baseUrl: string, apiKey: string, rawInput = baseUrl): boolean {
  if (containsApiKey(rawInput, apiKey)) return false;
  if (!parseDestination(baseUrl) || !parseDestination(rawInput)) return false;
  return !destinationHasCredential(baseUrl, [apiKey], containsApiKey) && !destinationHasCredential(rawInput, [apiKey], containsApiKey);
}

/** The client and server share the same fixed-destination parser and representation checks. */
export function normalizeSeerrBaseUrl(input: string): string {
  const destination = parseDestination(input);
  if (!destination) invalidSetup();
  return destination.url;
}

function routeFor(path: string): { path: string; authenticated: boolean; kind: string } {
  if (typeof path !== "string") invalidSetup();
  if (!path.startsWith("/") || path.includes("?") || path.includes("#") || path.includes("\\") || hasControl(path) || path.includes("//"))
    invalidSetup();
  if (path === "/api/v1/status") return { path, authenticated: false, kind: "status" };
  if (path === "/api/v1/search") return { path, authenticated: true, kind: "search" };
  if (/^\/api\/v1\/movie\/[1-9][0-9]*$/.test(path)) return { path, authenticated: true, kind: "movie" };
  if (/^\/api\/v1\/tv\/[1-9][0-9]*$/.test(path)) return { path, authenticated: true, kind: "series" };
  if (/^\/api\/v1\/tv\/[1-9][0-9]*\/season\/(?:0|[1-9][0-9]*)$/.test(path)) return { path, authenticated: true, kind: "season" };
  if (/^\/imageproxy\/tmdb\/t\/p\/w185\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(path) && !path.includes(".."))
    return { path, authenticated: false, kind: "image" };
  invalidSetup();
}

function queryValue(value: SeerrQueryValue): string | undefined {
  if (value === undefined) return undefined;
  if (!isQueryPrimitive(value)) invalidSetup();
  const text = String(value);
  if (!text || !isSafePrimitiveString(text, true)) invalidSetup();
  return text;
}

function backoff(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 2000);
}

function sleep(milliseconds: number): Promise<void> {
  return milliseconds > 0 ? new Promise((resolve) => setTimeout(resolve, milliseconds)) : Promise.resolve();
}

/** Null means a valid Retry-After longer than ten seconds; undefined means use bounded backoff. */
function retryDelay(header: string | null, now: () => number, attempt: number): number | null {
  if (header === null || header.trim() === "") return backoff(attempt);
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now());
  return backoff(attempt);
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is already rejected; cancellation must not expose a second error.
  }
}

/** Read a response without ever buffering more than the caller's explicit bound. */
async function readResponseBytes(response: Response, maxBytes?: number): Promise<ArrayBuffer | Uint8Array> {
  if (maxBytes === undefined) return response.arrayBuffer();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new SeerrError("setup");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelBody(response);
    throw new SeerrError("invalid-data", 413);
  }
  if (!response.body) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > maxBytes) throw new SeerrError("invalid-data", 413);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new SeerrError("invalid-data", 413);
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // The original validation/network error is the useful one.
    }
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Buffer inside the scheduled fetch attempt. Consequently the two ProviderHttp slots cover body
 * reads as well as headers, and callers only read an in-memory response afterwards.
 */
function bufferingFetch(startGate: () => Promise<void>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const scopedInit = init as (RequestInit & { [FETCH_IMPL]?: typeof fetch; [MAX_BYTES]?: number }) | undefined;
    const fetchImpl = scopedInit?.[FETCH_IMPL] ?? globalThis.fetch;
    const maxBytes = scopedInit?.[MAX_BYTES];
    const cleanInit: RequestInit = { ...init };
    delete (cleanInit as RequestInit & { [FETCH_IMPL]?: typeof fetch; [MAX_BYTES]?: number })[FETCH_IMPL];
    delete (cleanInit as RequestInit & { [FETCH_IMPL]?: typeof fetch; [MAX_BYTES]?: number })[MAX_BYTES];
    // Bottleneck spaces job launch times; this second guard covers its asynchronous queue hops so
    // the actual synthetic/network fetch starts can never be less than 200 ms apart.
    await startGate();
    if (typeof fetchImpl !== "function") throw new SeerrError("setup");
    const url = input instanceof Request ? input.url : String(input);
    const controller = new AbortController();
    let timedOut = false;
    let response: Response | undefined;
    let rejectTimeout: (error: SeerrError) => void = () => {};
    const timeout = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectTimeout(new SeerrError("timeout"));
    }, SEERR_ATTEMPT_TIMEOUT_MS);
    const deadline = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, timeout]);
    try {
      response = await deadline(fetchImpl(input, { ...cleanInit, method: "GET", redirect: "manual", signal: controller.signal }));
      if (response.status >= 300 && response.status < 400) {
        await cancelBody(response);
        throw new SeerrError("redirect");
      }
      if (response.url && response.url !== url) {
        await cancelBody(response);
        throw new SeerrError("redirect");
      }
      const bytes = await deadline(readResponseBytes(response, maxBytes));
      const headers = new Headers();
      for (const name of ["content-type", "retry-after", "cache-control"]) {
        const value = response.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const body = response.status === 204 || response.status === 205 ? null : bytes;
      return new Response(body instanceof Uint8Array ? (body.buffer as ArrayBuffer) : body, { status: response.status, headers });
    } catch (error) {
      if (response) await cancelBody(response);
      if (timedOut || (error instanceof SeerrError && error.category === "timeout")) throw new SeerrError("timeout");
      if (error instanceof SeerrError) throw error;
      throw new SeerrError("network");
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

type SharedRuntime = {
  http: ProviderHttp;
  inFlight: Map<string, Promise<unknown>>;
};

// One scheduler and one in-flight map per normalized configured instance. Fetch adapters are
// request-scoped below, so synthetic clients can share the scheduler without sharing responses.
let runtimeRegistry = new Map<string, SharedRuntime>();

/** Reset only for isolated tests; production code should keep one client per configured instance. */
export function resetSeerrClientRegistry(): void {
  runtimeRegistry = new Map();
}

function sharedRuntime(baseUrl: string): SharedRuntime {
  let runtime = runtimeRegistry.get(baseUrl);
  if (!runtime) {
    let lastStart = Number.NEGATIVE_INFINITY;
    const startGate = async () => {
      for (;;) {
        const wait = lastStart + SEERR_MIN_START_INTERVAL_MS - Date.now();
        if (wait <= 0) {
          lastStart = Date.now();
          return;
        }
        await sleep(wait);
      }
    };
    runtime = {
      http: new ProviderHttp("seerr", {
        fetch: bufferingFetch(startGate),
        minTime: SEERR_MIN_START_INTERVAL_MS,
        maxConcurrent: SEERR_MAX_CONCURRENT,
        // Seerr has its own retry policy; the shared helper must not retry behind its back.
        retryStatuses: [],
        retries: 0,
      }),
      inFlight: new Map(),
    };
    runtimeRegistry.set(baseUrl, runtime);
  }
  return runtime;
}

function projectStatus(raw: unknown): SeerrStatus {
  if (typeof raw !== "object" || raw === null) invalidData();
  const value = raw as Record<string, unknown>;
  if (typeof value.version !== "string" || !value.version) invalidData();
  if (value.commitTag !== undefined && typeof value.commitTag !== "string") invalidData();
  if (value.restartRequired !== undefined && typeof value.restartRequired !== "boolean") invalidData();
  return {
    version: value.version,
    ...(value.commitTag !== undefined ? { commitTag: value.commitTag } : {}),
    ...(value.restartRequired !== undefined ? { restartRequired: value.restartRequired } : {}),
  };
}

function httpError(status: number): SeerrError {
  if (status === 401 || status === 403) return new SeerrError("access", status);
  if (status === 429) return new SeerrError("rate-limit", status);
  if (status === 400 || status === 422) return new SeerrError("invalid-data", status);
  return new SeerrError("upstream", status);
}

/** Read-only transport. Callers project each response before caching it. */
export class SeerrClient {
  readonly onAnswer: ProviderHttp["onAnswer"] = (listener) => this.#runtime.http.onAnswer(listener);
  readonly name = "seerr";
  readonly baseUrl: string;
  readonly contractRevision: string;
  #apiKey: string;
  #destinationInput: string;
  #defaultLanguage: string;
  #cache: ProviderCache;
  #now: () => number;
  #fetchImpl: typeof fetch;
  #runtime: SharedRuntime;

  constructor(options: SeerrClientOptions) {
    if (options.apiKey !== undefined && options.protectedHeaders !== undefined) invalidSetup();
    let apiKey: string;
    if (options.protectedHeaders) {
      let headers: Headers;
      try {
        headers = options.protectedHeaders();
      } catch {
        invalidSetup();
      }
      apiKey = normalizeSeerrKey(headers.get("X-Api-Key") ?? "");
    } else if (options.apiKey !== undefined) {
      apiKey = normalizeSeerrKey(options.apiKey);
    } else {
      invalidSetup();
    }
    this.#apiKey = apiKey;
    // Check the original input before URL or IDNA normalization can hide key material.
    if (typeof options.baseUrl !== "string" || containsApiKey(options.baseUrl, apiKey)) invalidSetup();
    this.#destinationInput = options.baseUrl;
    this.baseUrl = normalizeSeerrBaseUrl(options.baseUrl);
    this.contractRevision = options.contractRevision ?? SEERR_CONTRACT_REVISION;
    if (
      typeof this.contractRevision !== "string" ||
      !this.contractRevision ||
      !isWellFormedUnicode(this.contractRevision) ||
      hasControl(this.contractRevision)
    )
      invalidSetup();
    this.#defaultLanguage = options.defaultLanguage ?? "en";
    if (
      typeof this.#defaultLanguage !== "string" ||
      !this.#defaultLanguage ||
      !isWellFormedUnicode(this.#defaultLanguage) ||
      hasControl(this.#defaultLanguage)
    )
      invalidSetup();
    if (!destinationIsUsable(this.baseUrl, apiKey, this.#destinationInput)) invalidSetup();
    this.#now = options.now ?? Date.now;
    this.#cache = options.cache ?? new MemoryCache(this.#now);
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetchImpl !== "function") invalidSetup();
    this.#runtime = sharedRuntime(this.baseUrl);
  }

  toJSON(): { baseUrl?: string; contractRevision?: string } {
    // Never serialize a destination or contract field that contains the selected key. Omitting
    // the projection is safer than throwing or emitting a credential-bearing object.
    const projection = { baseUrl: this.baseUrl, contractRevision: this.contractRevision };
    if (
      !destinationIsUsable(this.baseUrl, this.#apiKey, this.#destinationInput) ||
      !isSafeAsciiField(this.contractRevision) ||
      !isSafeAsciiField(this.#defaultLanguage) ||
      !isSafePrimitiveString(this.contractRevision, false) ||
      !isSafePrimitiveString(this.#defaultLanguage, false) ||
      !isValueKeyFree(projection, this.#apiKey) ||
      !isValueKeyFree(this.#defaultLanguage, this.#apiKey)
    )
      return {};
    return projection;
  }

  /** Public, uncached status projection. No startup probe is performed by constructing a client. */
  async status(): Promise<SeerrStatus> {
    const value = await this.getJson<SeerrStatus>("/api/v1/status", {
      query: { checkUpdateAvailable: "false" },
      project: projectStatus,
    });
    if (value === undefined) invalidData();
    return value;
  }

  private queryFor(kind: string, path: string, query: SeerrQuery | undefined): URLSearchParams {
    if (query !== undefined && !isPlainRecord(query)) invalidSetup();
    const supplied = query ?? {};
    for (const [key, value] of Object.entries(supplied)) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || containsApiKey(key, this.#apiKey)) invalidSetup();
      const text = queryValue(value);
      if (text && containsApiKey(text, this.#apiKey)) invalidSetup();
    }
    const values: Record<string, string> = {};
    if (kind === "status") {
      for (const key of Object.keys(supplied)) if (key !== "checkUpdateAvailable") invalidSetup();
      const check = queryValue(supplied.checkUpdateAvailable);
      if (check !== undefined && check !== "false") invalidSetup();
      values.checkUpdateAvailable = "false";
    } else if (kind === "image") {
      if (Object.keys(supplied).length) invalidSetup();
    } else if (kind === "search") {
      for (const key of Object.keys(supplied)) if (!["query", "page", "language"].includes(key)) invalidSetup();
      const search = queryValue(supplied.query);
      if (!search) invalidSetup();
      values.query = search;
      const page = queryValue(supplied.page) ?? "1";
      if (!/^[1-9][0-9]*$/.test(page)) invalidSetup();
      values.page = page;
      values.language = queryValue(supplied.language) ?? this.#defaultLanguage;
    } else {
      for (const key of Object.keys(supplied)) if (key !== "language") invalidSetup();
      values.language = queryValue(supplied.language) ?? this.#defaultLanguage;
    }
    // Keep this argument in the validation path: it documents that paths never carry a query.
    if (path.includes("?")) invalidSetup();
    const params = new URLSearchParams();
    for (const key of Object.keys(values).sort()) params.set(key, values[key]!);
    return params;
  }

  private async scheduledRequest(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; attempt < SEERR_MAX_ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await this.#runtime.http.request(url, init);
      } catch (error) {
        const failure = asSeerrError(error, "network");
        if (failure.category === "timeout" && attempt + 1 < SEERR_MAX_ATTEMPTS) {
          await sleep(backoff(attempt));
          continue;
        }
        throw failure;
      }
      if (!RETRYABLE_STATUSES.has(response.status) || attempt + 1 >= SEERR_MAX_ATTEMPTS) return response;
      const delay = retryDelay(response.headers.get("retry-after"), this.#now, attempt);
      // A valid, over-long Retry-After ends the attempt sequence instead of retrying early.
      if (delay === null || delay > SEERR_ATTEMPT_TIMEOUT_MS) return response;
      await sleep(delay);
    }
    throw new SeerrError("upstream");
  }

  /** Execute one allowlisted GET. Metadata gets X-Api-Key; status and images never do. */
  async request(path: string, options: SeerrRequestOptions = {}): Promise<Response> {
    if (!destinationIsUsable(this.baseUrl, this.#apiKey, this.#destinationInput)) invalidSetup();
    const route = routeFor(path);
    const params = this.queryFor(route.kind, path, options.query);
    // Seerr rejects raw reserved characters, including form-encoded spaces (+) and literal asterisks.
    const query = params.toString().replaceAll("+", "%20").replaceAll("*", "%2A");
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    // URLSearchParams correctly percent-encodes query values (including Seerr's `imdb:` prefix).
    // Validate the destination and path separately; the full URL still undergoes the credential checks below.
    const queryStart = url.indexOf("?");
    const destinationAndPath = queryStart < 0 ? url : url.slice(0, queryStart);
    if (hasForbiddenDestinationSyntax(destinationAndPath)) invalidSetup();
    // This check is deliberately outside the authenticated-route branch: public status and image
    // destinations must not disclose the selected key either.
    if (
      destinationHasCredential(url, [this.#apiKey], containsApiKey) ||
      containsApiKey(path, this.#apiKey) ||
      containsApiKey(this.baseUrl, this.#apiKey) ||
      containsApiKey(url, this.#apiKey)
    )
      invalidSetup();
    const headers = new Headers({ accept: route.kind === "image" ? "image/*" : "application/json" });
    if (route.authenticated) headers.set("X-Api-Key", this.#apiKey);
    return this.scheduledRequest(url, {
      method: "GET",
      headers,
      redirect: "manual",
      [FETCH_IMPL]: this.#fetchImpl,
      ...(options.maxBytes !== undefined ? { [MAX_BYTES]: options.maxBytes } : {}),
    } as RequestInit & { [FETCH_IMPL]: typeof fetch; [MAX_BYTES]?: number });
  }

  /** Fetch and project JSON without caching. `allowAbsence` is only for a confirmed 404. */
  async getJson<T>(
    path: string,
    options: SeerrRequestOptions & { project: (raw: unknown) => T; allowAbsence?: boolean },
  ): Promise<T | undefined> {
    const response = await this.request(path, options);
    if (response.status === 404 && options.allowAbsence) return undefined;
    if (!response.ok) throw httpError(response.status);
    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error) {
      throw asSeerrError(error, "invalid-data");
    }
    try {
      return options.project(raw);
    } catch (error) {
      throw asSeerrError(error, "invalid-data");
    }
  }

  /** Stable, credential-free key scope, including instance, contract and effective parameters. */
  cacheKey(scope: SeerrCacheScope): string {
    validateCacheScope(scope);
    if (
      !destinationIsUsable(this.baseUrl, this.#apiKey, this.#destinationInput) ||
      !isSafeAsciiField(this.contractRevision) ||
      !isSafeAsciiField(this.#defaultLanguage) ||
      !isSafePrimitiveString(this.contractRevision, false) ||
      !isSafePrimitiveString(this.#defaultLanguage, false)
    )
      invalidSetup();
    const entries: [string, string | number | boolean | undefined][] = [
      ["contract", this.contractRevision],
      ["instance", this.baseUrl],
      ["operation", scope.operation],
      ["kind", scope.kind],
      ["query", scope.query],
      ["id", scope.id],
      ["page", scope.page],
      ["season", scope.season],
      ["language", (scope.language ?? this.#defaultLanguage).toLowerCase()],
      ["order", scope.order],
      ["responseVersion", scope.responseVersion ?? this.contractRevision],
    ];
    if (scope.parameters) {
      for (const [key, value] of Object.entries(scope.parameters)) {
        if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || containsApiKey(key, this.#apiKey)) invalidSetup();
        const text = queryValue(value);
        if (text && containsApiKey(text, this.#apiKey)) invalidSetup();
        entries.push([`parameter:${key}`, text]);
      }
    }
    // Validate both sides of every entry. Parameter names are just as capable of disclosing a key
    // as values, and numeric/boolean fields must not provide a short-key bypass either.
    for (const [name, value] of entries) {
      if (containsApiKey(name, this.#apiKey)) invalidSetup();
      if (value !== undefined && containsApiKey(String(value), this.#apiKey)) invalidSetup();
    }
    const sorted = entries
      .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const entryObject = Object.fromEntries(sorted);
    if (!isValueKeyFree(entryObject, this.#apiKey)) invalidSetup();
    const serialized = JSON.stringify(entryObject);
    if (!isValueKeyFree(serialized, this.#apiKey)) invalidSetup();
    return serialized;
  }

  /**
   * Share one projected in-flight load per scope. Undefined from the loader means confirmed
   * absence and is capped at one hour; thrown loads and invalid projections are never cached.
   */
  async cached<T, R>(scope: SeerrCacheScope, ttlSeconds: number, load: () => Promise<T>, project: (raw: T) => R): Promise<R | undefined> {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0) invalidSetup();
    if (!destinationIsUsable(this.baseUrl, this.#apiKey, this.#destinationInput)) invalidSetup();
    const key = this.cacheKey(scope);
    const existing = this.#runtime.inFlight.get(key);
    if (existing) return (existing as Promise<R | undefined>).then((value) => cloneKeyFree(value, this.#apiKey, this.contractRevision));

    const promise = (async (): Promise<R | undefined> => {
      let hit: unknown;
      try {
        hit = await this.#cache.get(this.name, key);
      } catch (error) {
        throw asSeerrError(error);
      }
      if (isMissing(hit)) return undefined;
      if (hit !== undefined) return cloneKeyFree(hit, this.#apiKey, this.contractRevision) as R;

      let raw: T;
      try {
        raw = await load();
      } catch (error) {
        throw asSeerrError(error);
      }
      if (raw === undefined) {
        try {
          await this.#cache.set(this.name, key, MISSING, Math.min(ttlSeconds, SEERR_CACHE_TTL_SECONDS.absence));
        } catch (error) {
          throw asSeerrError(error);
        }
        return undefined;
      }
      let projected: R;
      try {
        projected = project(raw);
        if (projected === undefined) invalidData();
        assertValueKeyFree(projected, this.#apiKey, this.contractRevision);
        clone(projected);
      } catch (error) {
        throw asSeerrError(error, "invalid-data");
      }
      try {
        await this.#cache.set(this.name, key, clone(projected), ttlSeconds);
      } catch (error) {
        throw asSeerrError(error);
      }
      return cloneKeyFree(projected, this.#apiKey, this.contractRevision);
    })();
    this.#runtime.inFlight.set(key, promise);
    const release = () => {
      if (this.#runtime.inFlight.get(key) === promise) this.#runtime.inFlight.delete(key);
    };
    void promise.then(release, release);
    return promise.then((value) => cloneKeyFree(value, this.#apiKey, this.contractRevision));
  }
}

/** A season is long-lived only with positive evidence, never merely because it was requested. */
export function seasonCacheTtl(evidence: { seriesEnded?: boolean; laterSeasonAired?: boolean } = {}): number {
  return evidence.seriesEnded === true || evidence.laterSeasonAired === true
    ? SEERR_CACHE_TTL_SECONDS.completedSeason
    : SEERR_CACHE_TTL_SECONDS.ongoingSeason;
}
