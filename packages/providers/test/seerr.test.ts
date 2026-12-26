import { readFileSync } from "node:fs";
import type { MetadataProvider } from "@namarr/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryCache, type ProviderCache } from "../src/cache.ts";
import { SeerrProvider as ExportedSeerrProvider } from "../src/index.ts";
import {
  normalizeSeerrBaseUrl,
  resetSeerrClientRegistry,
  SEERR_CACHE_TTL_SECONDS,
  type SeerrCacheScope,
  SeerrClient,
  SeerrError,
  seasonCacheTtl,
} from "../src/seerr/client.ts";
import { SeerrMapper } from "../src/seerr/mapping.ts";
import { SeerrProvider } from "../src/seerr/provider.ts";

const KEY = "W1-SYNTHETIC-KEY-9f27c1";
const PRIVATE = "W1-PRIVATE-RESPONSE-51bd82";
type Call = { url: string; method: string; headers: Headers; init: RequestInit; at: number };
type Handler = (url: string, init: RequestInit, call: number) => Response | Promise<Response>;

function recorder(handler: Handler) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), init: init ?? {}, at: Date.now() });
    return handler(url, init ?? {}, calls.length);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.runAllTimersAsync();
  const result = await outcome;
  if (!result.ok) throw result.error;
  return result.value;
}

async function settleError(promise: Promise<unknown>): Promise<unknown> {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.runAllTimersAsync();
  const result = await outcome;
  if (result.ok) throw new Error("expected rejection");
  return result.error;
}

async function advanceUntil(predicate: () => boolean, limitMs = 2_000): Promise<void> {
  for (let elapsed = 0; elapsed < limitMs && !predicate(); elapsed += 10) await vi.advanceTimersByTimeAsync(10);
  if (!predicate()) throw new Error("controlled clock did not reach the expected state");
}

function scope(extra: Partial<SeerrCacheScope> = {}): SeerrCacheScope {
  return { operation: "details", kind: "movie", id: "42", language: "de-DE", ...extra };
}

function seerrFixture<T>(name: "search" | "movie" | "tv" | "season"): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/seerr/${name}.json`, import.meta.url), "utf8")) as T;
}

let mappingHarnessId = 0;
function mappingHarness(handler: Handler, cache?: ProviderCache) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const recorded = recorder(handler);
  const client = new SeerrClient({
    baseUrl: `https://seerr-w2-${++mappingHarnessId}.test`,
    apiKey: KEY,
    cache,
    fetch: recorded.fetchImpl,
    defaultLanguage: "de-DE",
  });
  return { ...recorded, cache, client, mapper: new SeerrMapper(client) };
}

function providerHarness(handler: Handler, options: { language?: string; cache?: ProviderCache } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const recorded = recorder(handler);
  const cache = options.cache ?? new MemoryCache();
  const client = new SeerrClient({
    baseUrl: `https://seerr-w3-${++mappingHarnessId}.test`,
    apiKey: KEY,
    cache,
    fetch: recorded.fetchImpl,
    defaultLanguage: "en-US",
  });
  const provider = new SeerrProvider(client, { language: options.language ?? "de-DE" });
  return { ...recorded, cache, client, provider };
}

function w3Tv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...seerrFixture<Record<string, unknown>>("tv"),
    id: 42,
    name: "Serie Deutsch",
    originalName: "Series Original",
    originalLanguage: "ja",
    status: "returning Series",
    seasons: [
      { seasonNumber: 0, episodeCount: 2 },
      { seasonNumber: 1, episodeCount: 5 },
    ],
    ...overrides,
  };
}

function w3Season(): { seasonNumber: number; episodes: Record<string, unknown>[] } {
  return seerrFixture<{ seasonNumber: number; episodes: Record<string, unknown>[] }>("season");
}

function recordingCache() {
  const values = new Map<string, unknown>();
  const writes: { key: string; value: unknown; ttl: number }[] = [];
  const cache: ProviderCache = {
    get: async (_provider, key) => values.get(key),
    set: async (_provider, key, value, ttl) => {
      values.set(key, value);
      writes.push({ key, value, ttl });
    },
  };
  return { cache, values, writes };
}

function projected(raw: unknown): { id: number; title: string } {
  const value = raw as Record<string, unknown>;
  return { id: value.id as number, title: value.title as string };
}

function unicodeEscape(value: string, braces = false): string {
  return value
    .split("")
    .map((character) =>
      braces ? `\\u{${character.charCodeAt(0).toString(16)}}` : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
    .join("");
}

function unicodeVariants(value: string): string[] {
  const unicode = unicodeEscape(value);
  return [
    unicode,
    unicodeEscape(value, true),
    value.replace(/"/g, "\\u0022"),
    unicode.split("\\").join("\\\\"),
    encodeURIComponent(unicode),
    JSON.stringify({ revision: unicode }),
    JSON.stringify(JSON.stringify({ revision: unicode })),
  ];
}

function deepValue(depth: number, value: unknown): unknown {
  let current = value;
  for (let index = 0; index < depth; index++) current = { nested: current };
  return current;
}

afterEach(() => {
  vi.useRealTimers();
  resetSeerrClientRegistry();
  vi.restoreAllMocks();
});

describe("Seerr: festes Ziel und lesender Zugriff", () => {
  it("verwendet den Basispfad einmal und sendet den Schlüssel nur bei geschützten Metadatenabfragen", async () => {
    const { calls, fetchImpl } = recorder(() => json({ id: 42, title: "ok" }));
    const client = new SeerrClient({ baseUrl: "https://seerr-one.test/base/", apiKey: KEY, fetch: fetchImpl });

    await client.request("/api/v1/movie/42", { query: { language: "de-DE" } });
    await client.request("/api/v1/status");
    await client.request("/imageproxy/tmdb/t/p/w185/poster.jpg");

    expect(calls.map((call) => call.url)).toEqual([
      "https://seerr-one.test/base/api/v1/movie/42?language=de-DE",
      "https://seerr-one.test/base/api/v1/status?checkUpdateAvailable=false",
      "https://seerr-one.test/base/imageproxy/tmdb/t/p/w185/poster.jpg",
    ]);
    expect(calls[0]!.headers.get("X-Api-Key")).toBe(KEY);
    expect(calls[1]!.headers.get("X-Api-Key")).toBeNull();
    expect(calls[2]!.headers.get("X-Api-Key")).toBeNull();
    expect(calls.every((call) => call.method === "GET" && call.init.redirect === "manual")).toBe(true);
    expect(calls[0]!.url.split("/base").length - 1).toBe(1);
    expect(calls[0]!.url).not.toContain(KEY);
    expect(JSON.stringify(client)).not.toContain(KEY);
  });

  it("verwirft unsichere Ziele und erlaubt unverschlüsseltes HTTP nur für interne Adressen", () => {
    const invalid = [
      "https://user:pass@seerr.example.test/base",
      "https://seerr.example.test/base?query=1",
      "https://seerr.example.test/base#fragment",
      "https://seerr.example.test/api/v1",
      "https://seerr.example.test/base/../other",
      "https://seerr.example.test/base/%2e%2e/other",
      "https://seerr.example.test/%61pi/v1",
      "http://public.example.test",
      "http://0.0.0.0",
      "ftp://seerr.example.test",
    ];
    for (const value of invalid) expect(() => normalizeSeerrBaseUrl(value)).toThrow(SeerrError);
    for (const value of ["https://seerr.example.test/base", "http://seerr:8686/base", "http://192.168.1.20:8686", "http://[fd00::1]:8686"])
      expect(() => normalizeSeerrBaseUrl(value)).not.toThrow();
  });

  it("lehnt fremde Pfade, Methoden, Zugangsdaten in Parametern und Weiterleitungen vor einem zweiten Aufruf ab", async () => {
    const { calls, fetchImpl } = recorder((url) =>
      url.includes("redirect") ? new Response(null, { status: 302, headers: { location: "https://other.invalid/" } }) : json({ id: 42 }),
    );
    const client = new SeerrClient({ baseUrl: "https://seerr-two.test", apiKey: KEY, fetch: fetchImpl });
    const badPaths = [
      "/api/v1/movie/42/extra",
      "/api/v1/movie/42?language=en",
      "/api/v1/tv/42/season/-1",
      "/imageproxy/tmdb/t/p/w185/../private",
      "/api/v1/unknown",
    ];
    for (const path of badPaths) await expect(client.request(path)).rejects.toMatchObject({ category: "setup" });
    await expect(client.request("/api/v1/search", { query: { query: "Dune", api_key: KEY } })).rejects.toMatchObject({
      category: "setup",
    });
    await expect(
      client.request("/api/v1/movie/42", { method: "POST", headers: { authorization: "invented" } } as never),
    ).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.get("authorization")).toBeNull();

    // Use a separate instance so the redirect response cannot be hidden by the previous route.
    const redirect = recorder(() => new Response(null, { status: 302, headers: { location: "https://other.invalid/" } }));
    const redirectClient = new SeerrClient({ baseUrl: "https://seerr-redirect.test", apiKey: KEY, fetch: redirect.fetchImpl });
    await expect(redirectClient.request("/api/v1/movie/42")).rejects.toMatchObject({ category: "redirect" });
    expect(redirect.calls).toHaveLength(1);
  });

  it("verwirft Schlüssel in öffentlichen Adressen und JSON-Daten", async () => {
    const { calls, fetchImpl } = recorder(() => json({ version: "3.5.2" }));
    expect(() => new SeerrClient({ baseUrl: `https://public-key.test/${KEY}`, apiKey: KEY, fetch: fetchImpl })).toThrow(SeerrError);
    expect(calls).toHaveLength(0);

    const imageClient = new SeerrClient({ baseUrl: "https://public-image.test", apiKey: KEY, fetch: fetchImpl });
    await expect(imageClient.request(`/imageproxy/tmdb/t/p/w185/${KEY}`)).rejects.toMatchObject({ category: "setup" });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(imageClient)).not.toContain(KEY);
  });

  it("erkennt JSON-kodierte Schlüssel in öffentlichen Daten und Cache-Schlüsseln", () => {
    const keys = ['W1-SECURITY-QUOTE-"marker"-9f27c1', "W1-SECURITY-QUOTE-\\marker\\-9f27c1"];
    for (const key of keys) {
      const client = new SeerrClient({
        baseUrl: "https://json-projection.test",
        apiKey: key,
        contractRevision: `prefix-${key}-suffix`,
        fetch: vi.fn() as unknown as typeof fetch,
      });
      const serialized = JSON.stringify(client);
      const parsed = JSON.parse(serialized) as { baseUrl?: string; contractRevision?: string };
      expect(parsed.baseUrl === undefined || !parsed.baseUrl.includes(key)).toBe(true);
      expect(parsed.contractRevision === undefined || !parsed.contractRevision.includes(key)).toBe(true);
      expect(serialized).not.toContain("prefix-W1-SECURITY-QUOTE");
      expect(() => client.cacheKey(scope({ responseVersion: key }))).toThrow(SeerrError);
    }
  });

  it("erkennt Unicode-kodierte Schlüssel in Ausgaben und Cache-Werten", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    for (const revision of unicodeVariants(key)) {
      const client = new SeerrClient({
        baseUrl: "https://unicode-projection.test",
        apiKey: key,
        contractRevision: revision,
        fetch: vi.fn() as unknown as typeof fetch,
      });
      expect(JSON.parse(JSON.stringify(client))).toEqual({});
      expect(() => client.cacheKey(scope({ responseVersion: revision }))).toThrow(SeerrError);
    }

    const cache = new MemoryCache();
    const client = new SeerrClient({
      baseUrl: "https://unicode-cache.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    for (const [index, revision] of unicodeVariants(key).entries()) {
      const cacheScope = scope({ id: String(index + 1) });
      const raw = { id: 42, revision };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
    }
  });

  it("erkennt einfach und doppelt prozentkodierte Revisionen in Ausgaben und Cache-Schlüsseln", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const revisions = [encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))];
    for (const revision of revisions) {
      const client = new SeerrClient({
        baseUrl: "https://percent-revision.test",
        apiKey: key,
        contractRevision: revision,
        fetch: vi.fn() as unknown as typeof fetch,
      });
      expect(JSON.parse(JSON.stringify(client))).toEqual({});
      expect(() => client.cacheKey(scope())).toThrow(SeerrError);
    }

    const cache = new MemoryCache();
    const client = new SeerrClient({
      baseUrl: "https://percent-cache.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const cachedRevisions = [unicodeEscape(key), `{${key}}`, encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))];
    for (const [index, revision] of cachedRevisions.entries()) {
      const cacheScope = scope({ id: String(index + 1) });
      const raw = { id: 42, value: revision };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
    }
  });

  it("verwirft ungültige Ziele und verschachtelte kodierte JSON-Objekte als Revision", async () => {
    const invalidDestinations = [
      "https://safe-route.test/%252e%252e%252f",
      "https://safe-route.test/%252e%252e%252fapi%252fv1",
      "https://safe-route.test/%7Bjson%7D",
      "https://safe-route.test/%5Bjson%5D",
      "https://safe-route.test/{json}",
      "https://safe-route.test/[json]",
    ];
    for (const baseUrl of invalidDestinations) {
      expect(() => new SeerrClient({ baseUrl, apiKey: KEY, fetch: vi.fn() as unknown as typeof fetch })).toThrow(SeerrError);
    }

    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const cache = new MemoryCache();
    const client = new SeerrClient({ baseUrl: "https://json-depth.test", apiKey: key, cache, fetch: vi.fn() as unknown as typeof fetch });
    for (const depth of [0, 64]) {
      for (const revision of [encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))]) {
        const cacheScope = scope({ id: `depth-${depth}-${revision.length}` });
        const raw = deepValue(depth, { revision });
        await expect(
          client.cached(
            cacheScope,
            60,
            async () => raw,
            (value) => value,
          ),
        ).rejects.toMatchObject({ category: "invalid-data" });
        expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
      }
    }
    const safe = deepValue(64, { id: 42, title: "ok" });
    const value = await client.cached(
      scope(),
      60,
      async () => safe,
      (input) => input,
    );
    expect(value).toEqual(safe);
    const stored = await cache.get("seerr", client.cacheKey(scope()));
    expect(stored).toEqual(safe);
    expect(JSON.stringify(stored)).not.toContain(key);
  });

  it("blockiert prozentkodierte JSON-Zugangsdaten beim Lesen und Schreiben des Cache", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const cache = new MemoryCache();
    const client = new SeerrClient({
      baseUrl: "https://encoded-json-object.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const payloads = [
      encodeURIComponent(JSON.stringify({ nested: unicodeEscape(key) })),
      encodeURIComponent(encodeURIComponent(JSON.stringify({ nested: unicodeEscape(key) }))),
    ];
    for (const depth of [0, 64]) {
      for (const [index, payload] of payloads.entries()) {
        const cacheScope = scope({ id: `encoded-json-${depth}-${index}` });
        const raw = deepValue(depth, { id: 42, revision: payload });
        await expect(
          client.cached(
            cacheScope,
            60,
            async () => raw,
            (value) => value,
          ),
        ).rejects.toMatchObject({ category: "invalid-data" });
        expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
      }
    }

    const hitScope = scope({ id: "encoded-json-hit" });
    await cache.set("seerr", client.cacheKey(hitScope), { revision: payloads[0]! }, 60);
    await expect(
      client.cached(
        hitScope,
        60,
        async () => ({ id: 42 }),
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
  });

  it("lehnt Adressen mit IDNA-normalisierten Schlüsseln beim Erstellen des Clients ab", () => {
    const key = "w1-é-key";
    const cache = new MemoryCache();
    const fetchImpl = vi.fn();
    for (const baseUrl of [`https://${key}.test/base`, "https://xn--w1--key-dya.test/base"]) {
      expect(() => new SeerrClient({ baseUrl, apiKey: key, cache, fetch: fetchImpl as unknown as typeof fetch })).toThrow(SeerrError);
    }
    const rawKey = "W1-é-key";
    expect(
      () =>
        new SeerrClient({
          baseUrl: `https://${rawKey}.test/base`,
          apiKey: rawKey,
          cache,
          fetch: fetchImpl as unknown as typeof fetch,
        }),
    ).toThrow(SeerrError);
    expect(fetchImpl).not.toHaveBeenCalled();
    const safeUnicodeClient = new SeerrClient({
      baseUrl: "https://safe.test/café",
      apiKey: "unrelated-key",
      cache,
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(safeUnicodeClient.baseUrl).toBe("https://safe.test/café");
  });

  it("schützt auch kurze Schlüssel in Klartext und kodierter Form", async () => {
    const shortKey = "abc";
    const { calls, fetchImpl } = recorder(() => json({ version: "3.5.2" }));
    const client = new SeerrClient({ baseUrl: "https://short-key.test", apiKey: shortKey, fetch: fetchImpl });
    await client.request("/api/v1/status");
    expect(calls).toHaveLength(1);
    await expect(client.request("/api/v1/search", { query: { query: "prefix-abc-suffix" } })).rejects.toMatchObject({
      category: "setup",
    });
    await expect(client.request("/api/v1/search", { query: { query: "prefix-%61%62%63-suffix" } })).rejects.toMatchObject({
      category: "setup",
    });
    await expect(client.request("/imageproxy/tmdb/t/p/w185/abc.jpg")).rejects.toMatchObject({ category: "setup" });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(client)).not.toContain(shortKey);

    expect(() => normalizeSeerrBaseUrl("https://short-key.test/%61%62%63")).toThrow(SeerrError);
    expect(() => new SeerrClient({ baseUrl: "https://short-key.test/%61%62%63", apiKey: shortKey, fetch: fetchImpl })).toThrow(SeerrError);
    expect(calls).toHaveLength(1);
  });

  it("lehnt ungültige Ziele, einzelne Surrogate und zusammengesetzte Anfragewerte ab", async () => {
    for (const value of [
      "https://safe-route.test/%",
      "https://safe-route.test/%0",
      "https://safe-route.test/%GG",
      "https://safe-route.test/\uD800",
      "https://safe-route.test/\uDC00",
    ])
      expect(() => normalizeSeerrBaseUrl(value)).toThrow(SeerrError);

    const { calls, fetchImpl } = recorder(() => json({ version: "3.5.2" }));
    const client = new SeerrClient({ baseUrl: "https://safe-route.test", apiKey: KEY, fetch: fetchImpl });
    await expect(client.request("/api/v1/status", { query: null as never })).rejects.toMatchObject({ category: "setup" });
    await expect(client.request("/api/v1/status", { query: [] as never })).rejects.toMatchObject({ category: "setup" });
    await expect(client.request("/api/v1/movie/42", { query: { nested: { value: true } } as never })).rejects.toMatchObject({
      category: "setup",
    });
    expect(calls).toHaveLength(0);
  });

  it("behält die TLS-Prüfung bei und wiederholt den simulierten Zertifikatsfehler nicht", async () => {
    const { calls, fetchImpl } = recorder(() => {
      throw new TypeError("synthetic certificate failure");
    });
    const client = new SeerrClient({ baseUrl: "https://seerr-tls.test", apiKey: KEY, fetch: fetchImpl });
    await expect(client.request("/api/v1/status")).rejects.toMatchObject({ category: "network" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init).not.toHaveProperty("dispatcher");
    expect(calls[0]!.init).not.toHaveProperty("rejectUnauthorized");
  });
});

describe("Seerr: gleichzeitige Anfragen und vorübergehende Fehler", () => {
  it("bündelt laufende identische Anfragen, kopiert Ergebnisse und versucht es nach Fehlern erneut", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const current = 0;
    const clock = () => current;
    const cache = new MemoryCache(clock);
    let fail = true;
    const { calls, fetchImpl } = recorder(() => {
      if (fail) throw new TypeError("synthetic network failure");
      return json({ id: 42, title: "ok", privateMarker: PRIVATE, user: { name: "private" } });
    });
    const client = new SeerrClient({ baseUrl: "https://seerr-share.test", apiKey: KEY, cache, fetch: fetchImpl, now: clock });
    const otherClient = new SeerrClient({ baseUrl: "https://seerr-share.test", apiKey: KEY, cache, fetch: fetchImpl, now: clock });
    const load = (target: SeerrClient) =>
      target.getJson("/api/v1/movie/42", {
        query: { language: "de-DE" },
        project: (raw) => raw,
      });
    const first = client.cached(scope(), SEERR_CACHE_TTL_SECONDS.details, () => load(client), projected);
    const second = otherClient.cached(scope(), SEERR_CACHE_TTL_SECONDS.details, () => load(otherClient), projected);
    const error = await settleError(Promise.all([first, second]));
    expect(error).toMatchObject({ category: "network" });
    expect(calls).toHaveLength(1);

    fail = false;
    const [a, b] = await settle(
      Promise.all([
        client.cached(scope(), SEERR_CACHE_TTL_SECONDS.details, () => load(client), projected),
        otherClient.cached(scope(), SEERR_CACHE_TTL_SECONDS.details, () => load(otherClient), projected),
      ]),
    );
    expect(a).toEqual({ id: 42, title: "ok" });
    expect(b).toEqual(a);
    expect(a).not.toBe(b);
    expect(calls).toHaveLength(2);
    const cached = await cache.get("seerr", client.cacheKey(scope()));
    expect(cached).toEqual({ id: 42, title: "ok" });
    expect(JSON.stringify(cached)).not.toContain(KEY);
    expect(JSON.stringify(cached)).not.toContain(PRIVATE);
    expect(JSON.stringify(cached)).not.toContain("private");
  });

  it("liest höchstens zwei Antworten gleichzeitig und hält 200 ms Startabstand ein", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const starts: number[] = [];
    const releases: (() => void)[] = [];
    let active = 0;
    let maximum = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      starts.push(Date.now());
      active++;
      maximum = Math.max(maximum, active);
      const id = url.match(/movie\/(\d+)/)?.[1] ?? "0";
      return {
        // The first response fails permanently; its slot must still be released for later work.
        status: starts.length === 1 ? 500 : 200,
        url,
        headers: new Headers({ "content-type": "application/json" }),
        body: null,
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((resolve) => {
            releases.push(() => {
              active--;
              resolve(new TextEncoder().encode(JSON.stringify({ id: Number(id) })).buffer);
            });
          }),
      } as unknown as Response;
    }) as typeof fetch;
    const client = new SeerrClient({ baseUrl: "https://seerr-schedule.test", apiKey: KEY, fetch: fetchImpl, now: Date.now });
    const otherLanguageClient = new SeerrClient({ baseUrl: "https://seerr-schedule.test", apiKey: KEY, fetch: fetchImpl, now: Date.now });
    const requests = [1, 2, 3, 4].map((id) =>
      (id % 2 ? client : otherLanguageClient).request(`/api/v1/movie/${id}`, { query: { language: id % 2 ? "de-DE" : "en-US" } }),
    );
    const all = Promise.all(requests);
    await advanceUntil(() => starts.length >= 2);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(200);
    expect(maximum).toBe(2);
    expect(releases).toHaveLength(2);

    releases.shift()!();
    await advanceUntil(() => starts.length >= 3);
    expect(starts).toHaveLength(3);
    releases.shift()!();
    await advanceUntil(() => starts.length >= 4);
    expect(starts).toHaveLength(4);
    while (releases.length) releases.shift()!();
    const responses = await settle(all);
    expect(responses[0]!.status).toBe(500);
    expect(responses.slice(1).every((response) => response.status === 200)).toBe(true);
    expect(maximum).toBe(2);
    expect(starts.every((start, index) => index === 0 || start - starts[index - 1]! >= 200)).toBe(true);
  });

  it("bricht das Lesen nach zehn Sekunden ab und führt höchstens drei Versuche aus", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const starts: number[] = [];
    let bodyReads = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      starts.push(Date.now());
      const url = input instanceof Request ? input.url : String(input);
      return {
        status: 200,
        url,
        headers: new Headers(),
        body: null,
        arrayBuffer: () => {
          bodyReads++;
          return new Promise<ArrayBuffer>(() => {});
        },
      } as unknown as Response;
    }) as typeof fetch;
    const client = new SeerrClient({ baseUrl: "https://seerr-timeout.test", apiKey: KEY, fetch: fetchImpl, now: Date.now });
    const request = client.request("/api/v1/movie/42");
    let settled = false;
    const outcome = request.then(
      () => {
        settled = true;
        return { ok: true as const };
      },
      (error: unknown) => {
        settled = true;
        return { ok: false as const, error };
      },
    );
    await advanceUntil(() => bodyReads === 1, 100);
    await vi.advanceTimersByTimeAsync(10_000);
    await advanceUntil(() => starts.length >= 2, 1_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await advanceUntil(() => starts.length >= 3, 1_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await advanceUntil(() => settled, 1_000);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ category: "timeout" });
    expect(starts).toHaveLength(3);
    expect(bodyReads).toBe(3);
    expect(starts.every((start, index) => index === 0 || start - starts[index - 1]! >= 200)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(starts).toHaveLength(3);
  });

  it("beachtet Retry-After, begrenzt Wartezeiten und wiederholt dauerhafte Fehler nicht", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let mode = "retry";
    const { calls, fetchImpl } = recorder(() => {
      if (mode === "retry") return calls.length === 1 ? json({}, 503, { "retry-after": "1" }) : json({ ok: true });
      if (mode === "long") return json({}, 503, { "retry-after": "30" });
      if (mode === "persistent") return json({}, 503);
      if (mode === "auth") return json({}, 401);
      return json({}, 500);
    });
    const client = new SeerrClient({ baseUrl: "https://seerr-retry.test", apiKey: KEY, fetch: fetchImpl, now: Date.now });
    const first = await settle(client.request("/api/v1/movie/42"));
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(200);

    mode = "long";
    const long = await settle(client.request("/api/v1/movie/43"));
    expect(long.status).toBe(503);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls).toHaveLength(3);

    mode = "persistent";
    const persistent = await settle(client.request("/api/v1/movie/44"));
    expect(persistent.status).toBe(503);
    expect(calls).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(6);

    mode = "auth";
    const auth = await settle(client.request("/api/v1/movie/45"));
    expect(auth.status).toBe(401);
    expect(calls).toHaveLength(7);
    mode = "permanent";
    const permanent = await settle(client.request("/api/v1/movie/46"));
    expect(permanent.status).toBe(500);
    expect(calls).toHaveLength(8);
  });

  it("berechnet die Wartezeit auch bei einem HTTP-Datum in Retry-After", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-01-01T00:00:00Z"));
    const { calls, fetchImpl } = recorder(() =>
      calls.length === 1 ? json({}, 503, { "retry-after": new Date(Date.now() + 5000).toUTCString() }) : json({ ok: true }),
    );
    const client = new SeerrClient({ baseUrl: "https://seerr-retry-date.test", apiKey: KEY, fetch: fetchImpl, now: Date.now });
    const response = await settle(client.request("/api/v1/movie/42"));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(5000);
  });
});

describe("Seerr: Cache für ausgewählte Antwortfelder", () => {
  it("erkennt Zugangsdaten in Namen und Werten von Cache-Schlüsseln", () => {
    const cache = new MemoryCache();
    const client = new SeerrClient({ baseUrl: "https://cache-key.test", apiKey: KEY, cache, fetch: vi.fn() as unknown as typeof fetch });
    expect(() => client.cacheKey(scope({ parameters: { [KEY]: "safe" } }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ parameters: { safe: KEY } }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ operation: KEY }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ kind: KEY }))).toThrow(SeerrError);

    expect(
      () =>
        new SeerrClient({
          baseUrl: `https://cache-key.test/${KEY}`,
          apiKey: KEY,
          cache,
          fetch: vi.fn() as unknown as typeof fetch,
        }),
    ).toThrow(SeerrError);
    const contractClient = new SeerrClient({
      baseUrl: "https://cache-key.test",
      apiKey: KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
      contractRevision: KEY,
    });
    expect(() => contractClient.cacheKey(scope())).toThrow(SeerrError);

    const shortClient = new SeerrClient({
      baseUrl: "https://short-cache-key.test",
      apiKey: "abc",
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    expect(() => shortClient.cacheKey(scope({ parameters: { "prefix-abc-suffix": "safe" } }))).toThrow(SeerrError);
    expect(() => shortClient.cacheKey(scope({ parameters: { safe: "prefix-abc-suffix" } }))).toThrow(SeerrError);
  });

  it("speichert keine Antwortdaten mit dem verwendeten Schlüssel", async () => {
    const cache = new MemoryCache();
    const client = new SeerrClient({
      baseUrl: "https://projected-key.test",
      apiKey: KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const cacheScope = scope();
    const raw = { id: 42, title: "ok", apiKey: KEY };
    await expect(
      client.cached(
        cacheScope,
        60,
        async () => raw,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();

    const value = await client.cached(
      cacheScope,
      60,
      async () => raw,
      (input) => ({ id: input.id, title: input.title }),
    );
    expect(value).toEqual({ id: 42, title: "ok" });
    const stored = await cache.get("seerr", client.cacheKey(cacheScope));
    expect(stored).toEqual({ id: 42, title: "ok" });
    expect(JSON.stringify(stored)).not.toContain(KEY);
  });

  it("erkennt JSON-kodierte Schlüssel auch bei unverändert übernommenen Daten", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const cache = new MemoryCache();
    const client = new SeerrClient({ baseUrl: "https://json-cache.test", apiKey: key, cache, fetch: vi.fn() as unknown as typeof fetch });
    const cacheScope = scope();
    const raw = { id: 42, encoded: JSON.stringify({ secret: key }), doubleEncoded: JSON.stringify(JSON.stringify({ secret: key })) };
    await expect(
      client.cached(
        cacheScope,
        60,
        async () => raw,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
  });

  it("verwirft sensible Feldnamen auch bei unbedenklichen Werten", async () => {
    const cache = new MemoryCache();
    const client = new SeerrClient({
      baseUrl: "https://sensitive-fields.test",
      apiKey: KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const fields = [
      "secret",
      unicodeEscape("secret"),
      unicodeEscape("secret", true),
      encodeURIComponent(unicodeEscape("secret")),
      "{secret}",
      encodeURIComponent(encodeURIComponent("secret")),
    ];
    for (const [index, field] of fields.entries()) {
      const cacheScope = scope({ id: `sensitive-${index}` });
      const raw = { id: 42, [field]: "safe" };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({
        category: "invalid-data",
      });
      expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
    }
  });

  it("lehnt tief verschachtelte Zugangsdaten und ungeeignete Cache-Eingaben ab", async () => {
    const cache = new MemoryCache();
    const client = new SeerrClient({ baseUrl: "https://deep-cache.test", apiKey: KEY, cache, fetch: vi.fn() as unknown as typeof fetch });
    const cacheScope = scope();
    const malicious = deepValue(16, { secret: KEY });
    await expect(
      client.cached(
        cacheScope,
        60,
        async () => malicious,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();

    const safe = deepValue(16, { id: 42, title: "ok" });
    const value = await client.cached(
      cacheScope,
      60,
      async () => safe,
      (input) => input,
    );
    expect(value).toEqual(safe);
    const stored = await cache.get("seerr", client.cacheKey(cacheScope));
    expect(stored).toEqual(safe);
    expect(JSON.stringify(stored)).not.toContain(KEY);

    expect(() => client.cacheKey(scope({ parameters: { nested: { secret: "safe" } } as never }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ parameters: { nested: JSON.stringify({ secret: "safe" }) } as never }))).toThrow(SeerrError);
    const jsonRevisionClient = new SeerrClient({
      baseUrl: "https://deep-cache.test",
      apiKey: KEY,
      contractRevision: JSON.stringify({ nested: true }),
      fetch: vi.fn() as unknown as typeof fetch,
    });
    expect(JSON.parse(JSON.stringify(jsonRevisionClient))).toEqual({});
    expect(() => jsonRevisionClient.cacheKey(scope())).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ page: Number.NaN }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ page: 1.5 }))).toThrow(SeerrError);
    expect(() => client.cacheKey(scope({ unknown: true } as never))).toThrow(SeerrError);
    expect(
      () =>
        new SeerrClient({
          baseUrl: "https://deep-cache.test",
          apiKey: KEY,
          contractRevision: { nested: true } as never,
          fetch: vi.fn() as unknown as typeof fetch,
        }),
    ).toThrow(SeerrError);
  });

  it("trennt Medienart, Staffel, Sprache, Instanz, API-Stand und Basispfad auch über Neustarts hinweg", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const current = 0;
    const clock = () => current;
    const cache = new MemoryCache(clock);
    const { calls, fetchImpl } = recorder((url) => json({ id: 42, title: url, privateMarker: PRIVATE, user: { private: true } }));
    const options = { apiKey: KEY, cache, fetch: fetchImpl, now: clock };
    const a = new SeerrClient({ ...options, baseUrl: "https://cache-a.test/root" });
    const restarted = new SeerrClient({ ...options, baseUrl: "https://cache-a.test/root" });
    const otherInstance = new SeerrClient({ ...options, baseUrl: "https://cache-b.test/root" });
    const otherBase = new SeerrClient({ ...options, baseUrl: "https://cache-a.test/other" });
    const otherContract = new SeerrClient({ ...options, baseUrl: "https://cache-a.test/root", contractRevision: "other-contract" });
    const load = (client: SeerrClient, path: string, cacheScope: SeerrCacheScope, language = "de-DE") =>
      client.cached(
        cacheScope,
        SEERR_CACHE_TTL_SECONDS.details,
        () => client.getJson(path, { query: { language }, project: (raw) => raw }),
        projected,
      );

    await settle(load(a, "/api/v1/movie/42", scope()));
    await settle(load(restarted, "/api/v1/movie/42", scope()));
    expect(calls).toHaveLength(1);
    await settle(load(a, "/api/v1/tv/42", scope({ kind: "series" })));
    await settle(load(a, "/api/v1/tv/42/season/0", scope({ kind: "season", season: 0 })));
    await settle(load(a, "/api/v1/movie/42", scope({ language: "en-US" }), "en-US"));
    await settle(load(otherInstance, "/api/v1/movie/42", scope()));
    await settle(load(otherBase, "/api/v1/movie/42", scope()));
    await settle(load(otherContract, "/api/v1/movie/42", scope()));
    expect(calls).toHaveLength(7);
    const key = a.cacheKey(scope());
    expect(key).toContain("cache-a.test/root");
    expect(key).toContain("de-de");
    expect(key).not.toContain(KEY);
    const stored = await cache.get("seerr", key);
    expect(stored).toEqual({ id: 42, title: expect.stringContaining("cache-a.test/root") });
    expect(JSON.stringify(stored)).not.toContain(PRIVATE);
    expect(JSON.stringify(stored)).not.toContain("user");
  });

  it("berücksichtigt ohne Sprachangabe die wirksame Standardsprache", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const cache = new MemoryCache(() => Date.now());
    const { calls, fetchImpl } = recorder(() => json({ id: 42, title: "ok" }));
    const german = new SeerrClient({
      baseUrl: "https://cache-default.test",
      apiKey: KEY,
      cache,
      fetch: fetchImpl,
      defaultLanguage: "de-DE",
    });
    const english = new SeerrClient({
      baseUrl: "https://cache-default.test",
      apiKey: KEY,
      cache,
      fetch: fetchImpl,
      defaultLanguage: "en-US",
    });
    const implicitScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42" };
    const load = (client: SeerrClient) =>
      client.cached(implicitScope, 60, () => client.getJson("/api/v1/movie/42", { project: (raw) => raw }), projected);
    await settle(load(german));
    await settle(load(english));
    expect(calls).toHaveLength(2);
    expect(german.cacheKey(implicitScope)).not.toBe(english.cacheKey(implicitScope));
  });

  it("beachtet die Gültigkeitsdauer von Suchen, Details, Staffeln und fehlenden Treffern", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let current = 0;
    const clock = () => current;
    const setNow = (value: number) => {
      current = value;
      vi.setSystemTime(value);
    };
    const cache = new MemoryCache(clock);
    let absence = true;
    const { calls, fetchImpl } = recorder((url) =>
      absence && url.includes("/movie/404") ? json({}, 404) : json({ id: 42, title: "found" }),
    );
    const client = new SeerrClient({ baseUrl: "https://cache-expiry.test", apiKey: KEY, cache, fetch: fetchImpl, now: clock });
    const searchScope = scope({ operation: "search", kind: "search", query: "Dune", page: 1, id: undefined });
    const detailScope = scope({ operation: "details", kind: "movie", id: "42" });
    const ongoingScope = scope({ operation: "season", kind: "season", id: "42", season: 1 });
    const completeScope = scope({ operation: "season", kind: "season", id: "42", season: 2 });
    const absentScope = scope({ operation: "details", kind: "movie", id: "404" });
    const load = (path: string, cacheScope: SeerrCacheScope, ttl: number, allowAbsence = false) =>
      client.cached(
        cacheScope,
        ttl,
        () =>
          client.getJson(path, {
            query: cacheScope.operation === "search" ? { query: "Dune", page: 1, language: "de-DE" } : { language: "de-DE" },
            project: (raw) => raw,
            allowAbsence,
          }),
        projected,
      );

    await settle(load("/api/v1/search", searchScope, SEERR_CACHE_TTL_SECONDS.search));
    setNow(SEERR_CACHE_TTL_SECONDS.search * 1000 - 1);
    await settle(load("/api/v1/search", searchScope, SEERR_CACHE_TTL_SECONDS.search));
    expect(calls).toHaveLength(1);
    setNow(SEERR_CACHE_TTL_SECONDS.search * 1000);
    await settle(load("/api/v1/search", searchScope, SEERR_CACHE_TTL_SECONDS.search));
    expect(calls).toHaveLength(2);

    setNow(0);
    await settle(load("/api/v1/movie/42", detailScope, SEERR_CACHE_TTL_SECONDS.details));
    setNow(SEERR_CACHE_TTL_SECONDS.details * 1000 - 1);
    await settle(load("/api/v1/movie/42", detailScope, SEERR_CACHE_TTL_SECONDS.details));
    expect(calls).toHaveLength(3);
    setNow(SEERR_CACHE_TTL_SECONDS.details * 1000);
    await settle(load("/api/v1/movie/42", detailScope, SEERR_CACHE_TTL_SECONDS.details));
    expect(calls).toHaveLength(4);

    setNow(0);
    await settle(load("/api/v1/tv/42/season/1", ongoingScope, seasonCacheTtl()));
    setNow(SEERR_CACHE_TTL_SECONDS.ongoingSeason * 1000);
    await settle(load("/api/v1/tv/42/season/1", ongoingScope, seasonCacheTtl()));
    expect(calls).toHaveLength(6);
    setNow(0);
    await settle(load("/api/v1/tv/42/season/2", completeScope, seasonCacheTtl({ seriesEnded: true })));
    setNow(SEERR_CACHE_TTL_SECONDS.completedSeason * 1000 - 1);
    await settle(load("/api/v1/tv/42/season/2", completeScope, seasonCacheTtl({ seriesEnded: true })));
    expect(calls).toHaveLength(7);
    expect(seasonCacheTtl({ laterSeasonAired: true })).toBe(SEERR_CACHE_TTL_SECONDS.completedSeason);

    setNow(0);
    absence = true;
    await settle(load("/api/v1/movie/404", absentScope, SEERR_CACHE_TTL_SECONDS.details, true));
    expect(calls).toHaveLength(8);
    setNow(SEERR_CACHE_TTL_SECONDS.absence * 1000 - 1);
    await settle(load("/api/v1/movie/404", absentScope, SEERR_CACHE_TTL_SECONDS.details, true));
    expect(calls).toHaveLength(8);
    absence = false;
    setNow(SEERR_CACHE_TTL_SECONDS.absence * 1000);
    await settle(load("/api/v1/movie/404", absentScope, SEERR_CACHE_TTL_SECONDS.details, true));
    expect(calls).toHaveLength(9);
  });

  it("wertet Zugriffs-, Netzwerk-, Antwort- und Serverfehler nicht als fehlende Treffer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const cache = new MemoryCache(() => Date.now());
    let mode = "auth";
    const { calls, fetchImpl } = recorder(() => {
      if (mode === "auth") return json({}, 401);
      if (mode === "server") return json({}, 500);
      if (mode === "invalid") return new Response("not-json", { status: 200 });
      if (mode === "success") return json({ id: 42, title: "recovered" });
      throw new TypeError("synthetic network failure");
    });
    const client = new SeerrClient({ baseUrl: "https://cache-errors.test", apiKey: KEY, cache, fetch: fetchImpl, now: Date.now });
    for (const [index, nextMode] of ["auth", "server", "invalid", "network"].entries()) {
      mode = nextMode;
      const cacheScope = scope({ id: String(index + 1) });
      const load = () => client.getJson(`/api/v1/movie/${index + 1}`, { project: (raw) => raw });
      const error = await settleError(client.cached(cacheScope, 60, load, projected));
      expect(error).toBeInstanceOf(SeerrError);
      expect(calls).toHaveLength(index * 2 + 1);
      expect(await cache.get("seerr", client.cacheKey(cacheScope))).toBeUndefined();
      mode = "success";
      const recovered = await settle(client.cached(cacheScope, 60, load, projected));
      expect(recovered).toEqual({ id: 42, title: "recovered" });
      expect(calls).toHaveLength(index * 2 + 2);
    }
  });
});

describe("Seerr: Katalog und externe Kennungen", () => {
  it.each([
    ["The Dark Knight", "The%20Dark%20Knight"],
    ["M*A*S*H", "M%2AA%2AS%2AH"],
    ["A+B & C", "A%2BB%20%26%20C"],
  ])("kodiert den Filmtitel %s ohne reservierte Zeichen für Seerr", async (title, encoded) => {
    const { provider, calls } = providerHarness(() => json({ page: 1, totalPages: 1, totalResults: 0, results: [] }));
    await settle(provider.searchMovie(title));
    expect(new URL(calls[0]!.url).search).toBe(`?language=de-DE&page=1&query=${encoded}`);
  });

  type SearchFixture = {
    page: number;
    totalPages: number;
    totalResults: number;
    results: Record<string, unknown>[];
  };

  it.each(['"Film" und seine Geschichte', "[Focus]", "100% Action"])(
    "behält die ganze Trefferliste bei Satzzeichen im Nebentreffer %s",
    async (title) => {
      const fixture = seerrFixture<SearchFixture>("search");
      const movie = fixture.results[0]!;
      fixture.results = [movie, { ...movie, id: 42, title, originalTitle: title }];
      fixture.totalResults = 2;
      fixture.totalPages = 1;
      const { mapper } = mappingHarness(() => json(fixture));
      const results = await settle(mapper.search("movie", "Dune", { language: "de-DE" }));
      expect(results.map((result) => result.title)).toEqual([movie.title, title]);
    },
  );

  it("blockiert kodierte Schlüssel auch neben einem wörtlichen Prozentzeichen", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    fixture.results[0]!.title = `100% [${encodeURIComponent(unicodeEscape(KEY))}]`;
    const { mapper } = mappingHarness(() => json(fixture));
    expect(await settleError(mapper.search("movie", "Dune", { language: "de-DE" }))).toMatchObject({ category: "invalid-data" });
  });

  it("behält Filme beider Jahrgänge und filtert gemischte Ergebnisse ohne Jahresfilter", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    fixture.results[0]!.apiKey = KEY;
    const { calls, mapper } = mappingHarness(() => json(fixture));

    const results = await settle(mapper.search("movie", "Dune", { year: 2021, language: "de-DE" }));

    expect(results.map((result) => ({ id: result.id, year: result.year }))).toEqual([
      { id: "438631", year: 2021 },
      { id: "438632", year: 1984 },
    ]);
    expect(results.every((result) => result.provider === "seerr" && result.kind === "movie" && result.ids === undefined)).toBe(true);
    expect(results[0]!.poster).toBe("/api/seerr-poster?file=poster.jpg");
    expect(results[1]!.poster).toBeUndefined();
    expect(calls).toHaveLength(1);
    const request = new URL(calls[0]!.url);
    expect(request.pathname).toBe("/api/v1/search");
    expect(request.searchParams.get("query")).toBe("Dune");
    expect(request.searchParams.get("language")).toBe("de-DE");
    expect(request.searchParams.get("page")).toBe("1");
    expect(request.searchParams.get("year")).toBeNull();
    expect(request.searchParams.get("first_air_date_year")).toBeNull();
    expect(JSON.stringify(results)).not.toContain("W2-PRIVATE");
    expect(JSON.stringify(results)).not.toContain(KEY);
  });

  it("entfernt Duplikate in Quellreihenfolge und endet nach zehn Treffern aus zwei Seiten", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const person = fixture.results.find((hit) => hit.mediaType === "person")!;
    const collection = fixture.results.find((hit) => hit.mediaType === "collection")!;
    const adult = fixture.results.find((hit) => hit.id === 101)!;
    const tv = fixture.results.find((hit) => hit.mediaType === "tv")!;
    const adultTv = { ...tv, id: 777, name: "Adult Series", adult: true };
    const series = Array.from({ length: 12 }, (_, index) => ({
      ...tv,
      id: 1000 + index,
      name: `Series ${index + 1}`,
      originalName: `Series Original ${index + 1}`,
    }));
    const pageOne = { ...fixture, page: 1, totalPages: 2, totalResults: 15, results: [person, collection, adult, adultTv] };
    const pageTwo = { ...fixture, page: 2, totalPages: 2, totalResults: 15, results: [tv, ...series, tv] };
    const { calls, mapper } = mappingHarness((url) => json(new URL(url).searchParams.get("page") === "1" ? pageOne : pageTwo));

    const results = await settle(mapper.search("series", "Series", { language: "de-DE" }));

    expect(results.map((result) => result.id)).toEqual(["42", ...series.slice(0, 9).map((hit) => String(hit.id))]);
    expect(results).toHaveLength(10);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);
  });

  it("trennt Kennungen nach Medienart und übernimmt nur unterstützte Detailfelder", async () => {
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const tv = seerrFixture<Record<string, unknown>>("tv");
    const movie42 = { ...movie, id: 42, title: "Dune Deutsch", originalTitle: "Dune Original", apiKey: KEY };
    const tv42 = { ...tv, id: 42, name: "Serie Deutsch", originalName: "Series Original", apiKey: KEY };
    const { calls, mapper } = mappingHarness((url) => json(url.includes("/api/v1/movie/42") ? movie42 : tv42));

    const movieResult = await settle(mapper.details("movie", "42", { language: "de-DE" }));
    const seriesResult = await settle(mapper.details("series", "42", { language: "de-DE" }));

    expect(movieResult).toMatchObject({
      provider: "seerr",
      id: "42",
      kind: "movie",
      title: "Dune Deutsch",
      originalTitle: "Dune Original",
      year: 2021,
      rating: 8.2,
      poster: "/api/seerr-poster?file=poster.jpg",
      ids: { tmdb: "42", imdb: "tt0000001", tvdb: "424242" },
    });
    expect(seriesResult).toMatchObject({
      provider: "seerr",
      id: "42",
      kind: "series",
      title: "Serie Deutsch",
      originalTitle: "Series Original",
      year: 1999,
      rating: 8.6,
      episodeCount: 86,
      poster: "/api/seerr-poster?file=tv-poster.jpg",
      ids: { tmdb: "42", imdb: "tt0141842", tvdb: "72073" },
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/movie/42", "/api/v1/tv/42"]);
    const output = JSON.stringify([movieResult, seriesResult]);
    for (const marker of [KEY, "W2-PRIVATE", "mediaInfo", "request", "user", "privateMarker"]) {
      expect(output).not.toContain(marker);
    }
  });

  it("fragt einen TMDB-Film nur über die Filmdetails ab", async () => {
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const { calls, mapper } = mappingHarness((url) =>
      json(url.includes("/api/v1/movie/438631") ? movie : {}, url.includes("/api/v1/movie/438631") ? 200 : 404),
    );

    const found = await settle(mapper.findById("movie", { tmdb: "438631" }, { language: "de-DE" }));

    expect(found).toMatchObject({ provider: "seerr", id: "438631", kind: "movie", ids: { tmdb: "438631" } });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe("/api/v1/movie/438631");
  });

  it("bestätigt Serien über IMDb und TVDB und ignoriert Personen", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const tv = seerrFixture<Record<string, unknown>>("tv");
    const person = fixture.results.find((hit) => hit.mediaType === "person")!;
    const tvHit = {
      ...fixture.results.find((hit) => hit.mediaType === "tv")!,
      id: 1399,
      name: "Die Sopranos",
      originalName: "The Sopranos",
      firstAirDate: "1999-01-10",
    };

    for (const source of ["imdb", "tvdb"] as const) {
      const id = source === "imdb" ? "tt0141842" : "72073";
      const search = { ...fixture, totalPages: 1, totalResults: 2, results: [tvHit, person] };
      const { calls, mapper } = mappingHarness((url) => {
        const request = new URL(url);
        if (request.pathname === "/api/v1/search") {
          expect(request.searchParams.get("query")).toBe(`${source}:${id}`);
          return json(search);
        }
        return json(request.pathname === "/api/v1/tv/1399" ? tv : {}, request.pathname === "/api/v1/tv/1399" ? 200 : 404);
      });
      const ids = source === "imdb" ? { imdb: id } : { tvdb: id };
      const found = await settle(mapper.findById("series", ids, { language: "de-DE" }));

      expect(found).toMatchObject({
        provider: "seerr",
        id: "1399",
        kind: "series",
        ids: { tmdb: "1399", imdb: "tt0141842", tvdb: "72073" },
      });
      expect(calls).toHaveLength(2);
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/search", "/api/v1/tv/1399"]);
    }
  });

  it("nutzt bei Filmen ersatzweise die übergeordnete IMDb-ID und erkennt Widersprüche", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const movieHit = fixture.results.find((hit) => hit.id === 438631)!;
    const tvHit = fixture.results.find((hit) => hit.mediaType === "tv")!;
    const person = fixture.results.find((hit) => hit.mediaType === "person")!;
    const search = { ...fixture, totalPages: 1, totalResults: 3, results: [movieHit, tvHit, person] };
    const conflict = { ...movie, externalIds: { tvdbId: 424242, imdbId: "tt9999999" } };
    let conflicting = false;
    const { calls, mapper } = mappingHarness((url) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/search") return json(search);
      return json(request.pathname === "/api/v1/movie/438631" ? (conflicting ? conflict : movie) : {}, 200);
    });

    const found = await settle(mapper.findById("movie", { imdb: "tt0000001" }, { language: "de-DE" }));
    expect(found).toMatchObject({ id: "438631", kind: "movie", ids: { tmdb: "438631", imdb: "tt0000001" } });
    expect(new URL(calls[0]!.url).searchParams.get("query")).toBe("imdb:tt0000001");

    conflicting = true;
    const rejected = await settle(mapper.findById("movie", { imdb: "tt0000001" }, { language: "en-US" }));
    expect(rejected).toBeUndefined();
    expect(calls).toHaveLength(4);
  });

  it("lehnt ungültige, widersprüchliche und mehrdeutige ID-Treffer ab", async () => {
    const invalid = mappingHarness(() => json({}));
    expect(await settle(invalid.mapper.findById("movie", { tmdb: "0" }))).toBeUndefined();
    expect(await settle(invalid.mapper.findById("movie", { imdb: "not-an-imdb-id" }))).toBeUndefined();
    expect(invalid.calls).toHaveLength(0);

    const fixture = seerrFixture<SearchFixture>("search");
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const conflict = { ...movie, externalIds: { tvdbId: 424242, imdbId: "tt9999999" } };
    const conflicting = mappingHarness((url) => json(url.includes("/api/v1/movie/438631") ? conflict : {}, 200));
    expect(
      await settle(conflicting.mapper.findById("movie", { tmdb: "438631", imdb: "tt0000001" }, { language: "de-DE" })),
    ).toBeUndefined();
    expect(conflicting.calls).toHaveLength(1);

    const tv = seerrFixture<Record<string, unknown>>("tv");
    const tvHit = { ...fixture.results.find((hit) => hit.mediaType === "tv")!, id: 1399, name: "Die Sopranos" };
    const secondTv = { ...tv, id: 42, name: "Other Series" };
    const secondHit = { ...tvHit, id: 42, name: "Other Series" };
    const multipleSearch = { ...fixture, totalPages: 1, totalResults: 2, results: [tvHit, secondHit] };
    const multiple = mappingHarness((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/search") return json(multipleSearch);
      if (path === "/api/v1/tv/1399") return json(tv);
      if (path === "/api/v1/tv/42") return json(secondTv);
      return json({}, 404);
    });
    expect(await settle(multiple.mapper.findById("series", { imdb: "tt0141842" }, { language: "de-DE" }))).toBeUndefined();
    expect(multiple.calls).toHaveLength(3);
  });

  it("erlaubt bei fehlender ID weiterhin die Titelsuche", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const tvHit = fixture.results.find((hit) => hit.mediaType === "tv")!;
    const { calls, mapper } = mappingHarness((url) => {
      const query = new URL(url).searchParams.get("query");
      if (query === "tvdb:72073") return json({ ...fixture, totalPages: 1, totalResults: 0, results: [] });
      if (query === "Synthetic Series") return json({ ...fixture, totalPages: 1, totalResults: 1, results: [tvHit] });
      return json({}, 404);
    });

    expect(await settle(mapper.findById("series", { tvdb: "72073" }, { language: "de-DE" }))).toBeUndefined();
    const ranked = await settle(mapper.search("series", "Synthetic Series", { language: "de-DE" }));
    expect(ranked.map((result) => result.id)).toEqual(["42"]);
    expect(calls).toHaveLength(2);
  });

  it("verwirft einen ID-Treffer bei unbekannter Zahl weiterer Ergebnisse", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const tv = seerrFixture<Record<string, unknown>>("tv");
    const firstHit = { ...fixture.results.find((hit) => hit.mediaType === "tv")!, id: 1399, name: "Die Sopranos" };
    const secondHit = { ...firstHit, id: 42, name: "Other Series" };
    const secondTv = { ...tv, id: 42, name: "Other Series", externalIds: { tvdbId: 72073 } };
    const { calls, mapper } = mappingHarness((url) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/search") {
        const page = Number(request.searchParams.get("page"));
        return json({ page, results: page === 1 ? [firstHit] : [secondHit] });
      }
      if (request.pathname === "/api/v1/tv/1399") return json(tv);
      if (request.pathname === "/api/v1/tv/42") return json(secondTv);
      return json({}, 404);
    });

    expect(await settle(mapper.findById("series", { imdb: "tt0141842" }, { language: "de-DE" }))).toBeUndefined();
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/search", "/api/v1/search"]);
  });

  it("übernimmt bei ungeklärten Folgeseiten mit Personen oder Sammlungen keinen Detailtreffer", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const tv = seerrFixture<Record<string, unknown>>("tv");
    const firstHit = { ...fixture.results.find((hit) => hit.mediaType === "tv")!, id: 1399, name: "Die Sopranos" };
    const filteredLaterPages = [
      fixture.results.find((hit) => hit.mediaType === "person")!,
      fixture.results.find((hit) => hit.mediaType === "collection")!,
    ];

    for (const laterHit of filteredLaterPages) {
      const { calls, mapper } = mappingHarness((url) => {
        const request = new URL(url);
        if (request.pathname === "/api/v1/search") {
          const page = Number(request.searchParams.get("page"));
          return json({ page, results: page === 1 ? [firstHit] : [laterHit] });
        }
        if (request.pathname === "/api/v1/tv/1399") return json(tv);
        return json({}, 404);
      }, new MemoryCache());
      const ids = { imdb: "tt0141842" };

      expect(await settle(mapper.findById("series", ids, { language: "de-DE" }))).toBeUndefined();
      // The cached projection must retain the raw nonempty page as well.
      expect(await settle(mapper.findById("series", ids, { language: "de-DE" }))).toBeUndefined();
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/search", "/api/v1/search"]);
    }
  });

  it("behandelt leere Seiten und eindeutige Treffer auf der letzten Seite korrekt", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const tv = seerrFixture<Record<string, unknown>>("tv");
    const firstHit = { ...fixture.results.find((hit) => hit.mediaType === "tv")!, id: 1399, name: "Die Sopranos" };
    const person = fixture.results.find((hit) => hit.mediaType === "person")!;
    const harness = (laterPage: Record<string, unknown>) =>
      mappingHarness((url) => {
        const request = new URL(url);
        if (request.pathname === "/api/v1/search") {
          const page = Number(request.searchParams.get("page"));
          return json(page === 1 ? { page, results: [firstHit] } : laterPage);
        }
        if (request.pathname === "/api/v1/tv/1399") return json(tv);
        return json({}, 404);
      });
    const ids = { imdb: "tt0141842" };

    const empty = harness({ page: 2, results: [] });
    expect(await settle(empty.mapper.findById("series", ids, { language: "de-DE" }))).toMatchObject({
      id: "1399",
      kind: "series",
      ids: { tmdb: "1399", imdb: "tt0141842", tvdb: "72073" },
    });
    expect(empty.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/search", "/api/v1/search", "/api/v1/tv/1399"]);

    const knownLastPage = harness({ page: 2, totalPages: 2, results: [person] });
    expect(await settle(knownLastPage.mapper.findById("series", ids, { language: "de-DE" }))).toMatchObject({
      id: "1399",
      kind: "series",
      ids: { tmdb: "1399", imdb: "tt0141842", tvdb: "72073" },
    });
    expect(knownLastPage.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/search", "/api/v1/search", "/api/v1/tv/1399"]);
  });

  it("unterscheidet eine fehlerhafte Suche von leeren Ergebnissen und erlaubt einen neuen Versuch", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    let mode = "malformed";
    const { calls, mapper } = mappingHarness(() =>
      mode === "malformed" ? json({ page: 1, totalPages: 1 }) : json({ ...fixture, totalPages: 1, totalResults: 0, results: [] }),
    );

    const error = await settleError(mapper.search("movie", "Dune", { language: "de-DE" }));
    expect(error).toBeInstanceOf(SeerrError);
    expect(error).toMatchObject({ category: "invalid-data" });
    expect(String(error)).not.toContain(KEY);
    expect(String(error)).not.toContain("W2-PRIVATE");

    mode = "success";
    expect(await settle(mapper.search("movie", "Dune", { language: "de-DE" }))).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("verwirft abweichende Detailkennungen ohne Cache-Eintrag und fragt erneut ab", async () => {
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const movie42 = { ...movie, id: 42 };
    let mode = "mismatch";
    const { calls, mapper } = mappingHarness(() => json(mode === "mismatch" ? movie : movie42));

    const error = await settleError(mapper.details("movie", "42", { language: "de-DE" }));
    expect(error).toMatchObject({ category: "invalid-data" });
    mode = "success";
    expect(await settle(mapper.details("movie", "42", { language: "de-DE" }))).toMatchObject({ id: "42", kind: "movie" });
    expect(calls).toHaveLength(2);
  });

  it("meldet Fehler ohne private Details und erlaubt spätere erfolgreiche Aufrufe", async () => {
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const movie42 = { ...movie, id: 42 };
    let mode = "terminal";
    const { calls, mapper } = mappingHarness(() =>
      mode === "terminal" ? json({ message: "W2-PRIVATE-UPSTREAM-51bd82" }, 500) : json(movie42),
    );

    const error = await settleError(mapper.details("movie", "42", { language: "de-DE" }));
    expect(error).toBeInstanceOf(SeerrError);
    expect(error).toMatchObject({ category: "upstream", status: 500 });
    expect(String(error)).not.toContain(KEY);
    expect(String(error)).not.toContain("W2-PRIVATE");
    mode = "success";
    expect(await settle(mapper.details("movie", "42", { language: "de-DE" }))).toMatchObject({ id: "42" });
    expect(calls).toHaveLength(2);
  });

  it("speichert nur benötigte Felder und verwendet gültige Cache-Einträge erneut", async () => {
    const fixture = seerrFixture<SearchFixture>("search");
    const movie = seerrFixture<Record<string, unknown>>("movie");
    fixture.results[0]!.apiKey = KEY;
    movie.apiKey = KEY;
    const values = new Map<string, unknown>();
    const writes: { key: string; value: unknown }[] = [];
    const cache: ProviderCache = {
      get: async (_provider, key) => values.get(key),
      set: async (_provider, key, value) => {
        values.set(key, value);
        writes.push({ key, value });
      },
    };
    const { calls, mapper } = mappingHarness((url) => json(url.includes("/api/v1/search") ? fixture : movie), cache);

    await settle(mapper.search("movie", "Dune", { language: "de-DE" }));
    await settle(mapper.details("movie", "438631", { language: "de-DE" }));
    expect(calls).toHaveLength(2);
    await settle(mapper.search("movie", "Dune", { language: "de-DE" }));
    await settle(mapper.details("movie", "438631", { language: "de-DE" }));
    expect(calls).toHaveLength(2);
    expect(writes).toHaveLength(2);
    expect(writes[0]!.key).toContain("search");
    expect(writes[0]!.key).toContain("Dune");
    expect(writes[0]!.key).toContain("de-de");
    expect(writes[1]!.key).toContain("438631");
    const serialized = JSON.stringify(writes);
    for (const marker of [KEY, "W2-PRIVATE", "mediaInfo", "request", "user", "privateMarker"]) {
      expect(serialized).not.toContain(marker);
    }
    const searchWrite = writes.find((write) => (write.value as { results?: unknown }).results !== undefined);
    expect(searchWrite).toBeDefined();
    expect(JSON.stringify(searchWrite!.value)).not.toContain("should-not-be-retained");
    expect(JSON.stringify(searchWrite!.value)).not.toContain('"ids"');
  });
});

describe("Seerr: Sprache und Episoden", () => {
  it("fragt Folgen mit dem Sprachcode ab und trennt deutsche und englische Titel im Cache", async () => {
    const { provider, calls } = providerHarness((url) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/tv/42") return json(w3Tv({ originalLanguage: "en" }));
      const season = w3Season();
      season.episodes[0]!.name = request.searchParams.get("language") === "de" ? "Eröffnung" : "Openings";
      return json(season);
    });
    const firstTitle = async (language: string) => (await settle(provider.episodes("42", { season: 1, language })))[0]?.title;
    expect(await firstTitle("en-US")).toBe("Openings");
    expect(await firstTitle("de-DE")).toBe("Eröffnung");
    expect(await firstTitle("en-US")).toBe("Openings");
    const seasons = calls.map(({ url }) => new URL(url)).filter((url) => url.pathname.includes("/season/"));
    expect(seasons.map((url) => url.searchParams.get("language"))).toEqual(["en", "de"]);
  });

  it("behält deutsche Film-, Serien- und Staffeltitel ohne weitere Anfrage", async () => {
    const movie = { ...seerrFixture<Record<string, unknown>>("movie"), id: 42, title: "Dune Deutsch" };
    const tv = w3Tv({ originalLanguage: "en" });
    const season = w3Season();
    season.episodes = season.episodes.map((row, index) => ({ ...row, name: `Deutsch ${index + 1}` }));
    const { calls, provider } = providerHarness((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/movie/42") return json(movie);
      if (path === "/api/v1/tv/42") return json(tv);
      if (path === "/api/v1/tv/42/season/1") return json(season);
      return json({}, 404);
    });

    const film = await settle(provider.details("movie", "42", { language: "de-DE" }));
    const series = await settle(provider.details("series", "42", { language: "de-DE" }));
    const episodes = await settle(provider.episodes("42", { season: 1, language: "de-DE" }));

    expect(film).toMatchObject({ id: "42", kind: "movie", title: "Dune Deutsch" });
    expect(series).toMatchObject({ id: "42", kind: "series", title: "Serie Deutsch" });
    expect(episodes.map((episode) => episode.title)).toEqual(["Deutsch 1", "Deutsch 2", "Deutsch 3", "Deutsch 4", "Deutsch 5"]);
    expect(calls.map((call) => new URL(call.url).searchParams.get("language"))).toEqual(["de-DE", "de-DE", "de"]);
    expect(calls.filter((call) => new URL(call.url).pathname.includes("/season/"))).toHaveLength(1);
  });

  it("verwendet den Originaltitel direkt und versucht sonst erst die Originalsprache, dann Englisch", async () => {
    const movie = seerrFixture<Record<string, unknown>>("movie");
    const original = providerHarness(() => json({ ...movie, id: 42, title: "", originalTitle: "Dune Original", originalLanguage: "en" }));
    const originalResult = await settle(original.provider.details("movie", "42", { language: "de-DE" }));
    expect(originalResult).toMatchObject({ id: "42", kind: "movie", title: "Dune Original", ids: { tmdb: "42" } });
    expect(original.calls).toHaveLength(1);

    const fallback = providerHarness((url) => {
      const language = new URL(url).searchParams.get("language");
      return json({
        ...movie,
        id: 42,
        title: language === "en" ? "English Dune" : "",
        originalTitle: "",
        originalLanguage: language === "de-DE" ? "ja" : language,
      });
    });
    const fallbackResult = await settle(fallback.provider.details("movie", "42", { language: "de-DE" }));
    expect(fallbackResult).toMatchObject({ id: "42", kind: "movie", title: "English Dune", ids: { tmdb: "42" } });
    const found = await settle(fallback.provider.findById("movie", { tmdb: "42" }, { language: "de-DE" }));
    expect(found).toMatchObject({ id: "42", kind: "movie", title: "English Dune", ids: { tmdb: "42" } });
    expect(fallback.calls.map((call) => new URL(call.url).searchParams.get("language"))).toEqual(["de-DE", "ja", "en"]);
  });

  it("ergänzt nur fehlende Folgentitel nach genauer Kennung zuerst in Originalsprache, dann auf Englisch", async () => {
    const initial = w3Season();
    const row = (index: number) => initial.episodes[index]!;
    const japanese = {
      ...initial,
      episodes: [
        { ...row(4), name: "" },
        { ...row(1), name: "日本語二" },
        { ...row(3), name: "日本語四" },
        { ...row(2), name: "Episode 3" },
        { ...row(0), name: "日本語一" },
      ],
    };
    const english = {
      ...initial,
      episodes: [
        { ...row(3), name: "English four" },
        { ...row(4), name: "English five", airDate: "1999-12-31" },
        { ...row(2), name: "English three" },
        { ...row(1), name: "English two" },
        { ...row(0), name: "English one" },
      ],
    };
    const details = w3Tv({ originalLanguage: "ja", seasons: [{ seasonNumber: 1, episodeCount: 5 }] });
    const { calls, provider } = providerHarness((url) => {
      const request = new URL(url);
      const language = request.searchParams.get("language");
      if (request.pathname === "/api/v1/tv/42") return json(details);
      if (request.pathname === "/api/v1/tv/42/season/1") {
        return json(language === "de" ? initial : language === "ja" ? japanese : english);
      }
      return json({}, 404);
    });

    const result = await settle(provider.episodes("42", { season: 1, language: "de-DE" }));

    expect(
      result.map((episode) => ({ season: episode.season, episode: episode.episode, title: episode.title, airDate: episode.airDate })),
    ).toEqual([
      { season: 1, episode: 1, title: "Der erste Schritt", airDate: "2024-01-01" },
      { season: 1, episode: 2, title: "日本語二", airDate: undefined },
      { season: 1, episode: 3, title: "English three", airDate: "2024-01-03" },
      { season: 1, episode: 4, title: "日本語四", airDate: undefined },
      { season: 1, episode: 5, title: "English five", airDate: "2024-01-05" },
    ]);
    expect(
      calls.filter((call) => new URL(call.url).pathname.includes("/season/")).map((call) => new URL(call.url).searchParams.get("language")),
    ).toEqual(["de", "ja", "en"]);
    expect(JSON.stringify(result)).not.toContain("Folge 2");
    expect(JSON.stringify(result)).not.toContain("W3-PRIVATE");
  });

  it("lässt Platzhalter weg und fragt dieselbe Sprache nur einmal ab", async () => {
    const initial = w3Season();
    initial.episodes = initial.episodes.map((row, index) => ({ ...row, name: index === 0 ? "Folge 1" : String(index + 1) }));
    const english = {
      ...initial,
      episodes: initial.episodes.map((row, index) => ({ ...row, name: `Episode ${index + 1}` })),
    };
    const details = w3Tv({ originalLanguage: "de-DE", seasons: [{ seasonNumber: 1, episodeCount: 5 }] });
    const { calls, provider } = providerHarness((url) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/tv/42") return json(details);
      if (request.pathname === "/api/v1/tv/42/season/1") {
        return json(request.searchParams.get("language") === "de" ? initial : english);
      }
      return json({}, 404);
    });

    const result = await settle(provider.episodes("42", { season: 1, language: "de-DE" }));

    expect(result.map((episode) => episode.episode)).toEqual([1, 2, 3, 4, 5]);
    expect(result.every((episode) => episode.title === undefined)).toBe(true);
    expect(
      calls.filter((call) => new URL(call.url).pathname.includes("/season/")).map((call) => new URL(call.url).searchParams.get("language")),
    ).toEqual(["de", "en"]);
  });

  it("lädt nur Staffel null und bevorzugt geprüfte Specials gegenüber veralteten Übersichtsangaben", async () => {
    const special = w3Season();
    special.seasonNumber = 2;
    special.episodes = [
      { ...special.episodes[0]!, seasonNumber: 0, episodeNumber: 1, name: "Sonder eins", airDate: "2024-02-01" },
      { ...special.episodes[1]!, seasonNumber: 0, episodeNumber: 2, name: "Sonder zwei", airDate: "2024-02-02" },
    ];
    const details = w3Tv({
      originalLanguage: "en",
      status: "ended",
      seasons: [
        { seasonNumber: 0, episodeCount: 2 },
        { seasonNumber: 1, episodeCount: 5 },
        { seasonNumber: 2, episodeCount: 5 },
      ],
    });
    const { calls, provider } = providerHarness((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/tv/42") return json(details);
      if (path === "/api/v1/tv/42/season/0") return json(special);
      return json({}, 404);
    });

    const result = await settle(provider.episodes("42", { season: 0, language: "de-DE" }));

    expect(result).toEqual([
      { season: 0, episode: 1, title: "Sonder eins", airDate: "2024-02-01" },
      { season: 0, episode: 2, title: "Sonder zwei", airDate: "2024-02-02" },
    ]);
    expect(calls.filter((call) => new URL(call.url).pathname.includes("/season/")).map((call) => new URL(call.url).pathname)).toEqual([
      "/api/v1/tv/42/season/0",
    ]);
  });

  it("verwirft doppelte oder fremde Folgen ohne Cache-Eintrag und erlaubt eine neue Abfrage", async () => {
    for (const mode of ["duplicate", "foreign-season", "mismatched-show"] as const) {
      const valid = { ...w3Season(), apiKey: KEY };
      valid.episodes = valid.episodes.map((row, index) => ({ ...row, name: `Valid ${index + 1}` }));
      let invalidSeason: unknown;
      if (mode === "duplicate") invalidSeason = { ...valid, episodes: [valid.episodes[0], valid.episodes[0]] };
      else if (mode === "foreign-season") invalidSeason = { ...valid, episodes: [{ ...valid.episodes[0]!, seasonNumber: 2 }] };
      else invalidSeason = { ...valid, episodes: [{ ...valid.episodes[0]!, showId: 999 }] };
      let invalid = true;
      const recorded = recordingCache();
      const details = w3Tv({ originalLanguage: "de-DE", seasons: [{ seasonNumber: 1, episodeCount: 5 }] });
      const { calls, provider } = providerHarness(
        (url) => {
          const path = new URL(url).pathname;
          if (path === "/api/v1/tv/42") return json(details);
          if (path === "/api/v1/tv/42/season/1") return json(invalid ? invalidSeason : valid);
          return json({}, 404);
        },
        { cache: recorded.cache },
      );

      const error = await settleError(provider.episodes("42", { season: 1, language: "de-DE" }));
      expect(error).toBeInstanceOf(SeerrError);
      expect(error).toMatchObject({ category: "invalid-data" });
      expect(String(error)).not.toContain(KEY);
      expect(String(error)).not.toContain("W3-PRIVATE");
      const seasonWrites = recorded.writes.filter(({ key }) => {
        try {
          return (JSON.parse(key) as { operation?: string }).operation === "season";
        } catch {
          return false;
        }
      });
      expect(seasonWrites).toHaveLength(0);

      invalid = false;
      const recovered = await settle(provider.episodes("42", { season: 1, language: "de-DE" }));
      expect(recovered).toHaveLength(5);
      expect(calls.filter((call) => new URL(call.url).pathname.includes("/season/"))).toHaveLength(2);
      expect(JSON.stringify(recorded.writes)).not.toContain(KEY);
      expect(JSON.stringify(recorded.writes)).not.toContain("W3-PRIVATE");
    }
  });

  it("erklärt die fehlende Unterstützung für DVD- und absolute Reihenfolge ohne Netzwerkanfrage", async () => {
    const { calls, provider } = providerHarness(() => json({}));
    for (const order of ["dvd", "absolute"] as const) {
      const error = await settleError(provider.episodes("42", { order }));
      expect(error).toMatchObject({ category: "unsupported-order" });
      expect(String(error)).toContain("aired order");
      expect(String(error)).toContain("supporting source");
    }
    expect(calls).toHaveLength(0);
  });

  it("fragt jede Staffel nur einmal und nur bei einer vollständigen Folgenliste ab", async () => {
    const details = w3Tv({
      originalLanguage: "de-DE",
      seasons: [{ seasonNumber: 2 }, { seasonNumber: 0 }, { seasonNumber: 1 }, { seasonNumber: 1 }],
    });
    const { calls, provider } = providerHarness((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/tv/42") return json(details);
      if (/^\/api\/v1\/tv\/42\/season\//.test(path)) return json({ seasonNumber: 99, episodes: [] });
      return json({}, 404);
    });
    const compatible: MetadataProvider = provider;

    expect(compatible.name).toBe("seerr");
    expect(JSON.stringify(provider)).toBe('{"name":"seerr"}');
    expect(ExportedSeerrProvider).toBe(SeerrProvider);
    expect(await settle(provider.episodes("42", { language: "de-DE" }))).toEqual([]);
    expect(calls.filter((call) => new URL(call.url).pathname.includes("/season/")).map((call) => new URL(call.url).pathname)).toEqual([
      "/api/v1/tv/42/season/0",
      "/api/v1/tv/42/season/1",
      "/api/v1/tv/42/season/2",
    ]);
  });

  it("bestimmt die Gültigkeitsdauer für abgeschlossene, laufende und nachweislich fehlende Staffeln", async () => {
    const seasonWrite = (writes: { key: string; ttl: number }[]) =>
      writes.find(({ key }) => {
        try {
          return (JSON.parse(key) as { operation?: string }).operation === "season";
        } catch {
          return false;
        }
      });

    const ended = recordingCache();
    const endedHarness = providerHarness(
      (url) => {
        const path = new URL(url).pathname;
        if (path === "/api/v1/tv/42") return json(w3Tv({ originalLanguage: "de-DE", status: "ended" }));
        return json({ seasonNumber: 2, episodes: [] });
      },
      { cache: ended.cache },
    );
    await settle(endedHarness.provider.episodes("42", { season: 1, language: "de-DE" }));
    expect(seasonWrite(ended.writes)?.ttl).toBe(SEERR_CACHE_TTL_SECONDS.completedSeason);

    const ongoing = recordingCache();
    const ongoingHarness = providerHarness(
      (url) => {
        const path = new URL(url).pathname;
        if (path === "/api/v1/tv/42") {
          return json(
            w3Tv({
              originalLanguage: "de-DE",
              status: "returning Series",
              seasons: [{ seasonNumber: 1 }, { seasonNumber: 2, airDate: "2999-01-01" }],
            }),
          );
        }
        return json({ seasonNumber: 2, episodes: [] });
      },
      { cache: ongoing.cache },
    );
    await settle(ongoingHarness.provider.episodes("42", { season: 1, language: "de-DE" }));
    expect(seasonWrite(ongoing.writes)?.ttl).toBe(SEERR_CACHE_TTL_SECONDS.ongoingSeason);

    const absent = recordingCache();
    const absentHarness = providerHarness(
      (url) => (new URL(url).pathname === "/api/v1/tv/42" ? json(w3Tv({ originalLanguage: "de-DE" })) : json({}, 404)),
      { cache: absent.cache },
    );
    expect(await settle(absentHarness.provider.episodes("42", { season: 1, language: "de-DE" }))).toEqual([]);
    expect(seasonWrite(absent.writes)?.ttl).toBeLessThanOrEqual(SEERR_CACHE_TTL_SECONDS.absence);
  });
});
