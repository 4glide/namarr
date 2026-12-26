import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Db, DEFAULT_SETTINGS, openDatabase, type Settings, SqliteProviderCache, setSettings } from "@namarr/db";
import { MemoryCache } from "@namarr/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { afterExecution, afterInbox, checkLibrary, checkNotification, type InboxSummary, type JobSummary } from "~/server/notify.server";
import { providerFactory } from "~/server/providers.server";
import {
  isSeerrDestinationCredentialFree,
  normalizeSeerrDestination,
  normalizeSeerrHeaderValue,
  type ParsedSeerrDestination,
  readSavedSeerrToken,
  resolveSeerrStartup,
  SeerrServerConfig,
  savedSeerrTokenPath,
  seerrClientOptions,
  seerrDestinationGuard,
  storeSavedSeerrToken,
} from "~/server/seerr.server";
import {
  resetSeerrClientRegistry,
  SEERR_CACHE_TTL_SECONDS,
  type SeerrCacheScope,
  SeerrClient,
} from "../../../packages/providers/src/seerr/client.ts";

const FILE_KEY = "W1-SERVER-FILE-KEY-63ac91";
const ROTATED_KEY = "W1-SERVER-ROTATED-KEY-27ef04";
const DIRECT_KEY = "W1-SERVER-DIRECT-KEY-84bd20";
const PRIVATE = "W1-SERVER-PRIVATE-RESPONSE-19c7";
const G6_KEY = "W6-G6-SYNTHETIC-CREDENTIAL-7f3a91";
const G6_PRIVATE = "W6-G6-PRIVATE-RESPONSE-52bc80";
const temporaryDirectories: string[] = [];
const databases: Db[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wp0001-w1-server-"));
  temporaryDirectories.push(directory);
  return directory;
}

function keyFile(contents: string): string {
  const file = path.join(temporaryDirectory(), "seerr-key");
  fs.writeFileSync(file, contents, { mode: 0o400 });
  return file;
}

function configuredEnv(extra: Record<string, unknown> = {}): Record<string, string | undefined> {
  // The settings member is deliberately an unknown browser-side object; the server env reader ignores it.
  return { NAMARR_SEERR_URL: "https://seerr-server.test/base", ...extra } as Record<string, string | undefined>;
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
  for (const database of databases.splice(0)) database.$client.close();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  resetSeerrClientRegistry();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Optionale Seerr-Konfiguration auf dem Server", () => {
  it("startet auch ohne vollständige Einrichtung, behält die Auswahl und sendet keine Testanfrage", () => {
    const probe = vi.fn();
    vi.stubGlobal("fetch", probe);
    const saved = { ...DEFAULT_SETTINGS, movieProvider: "tvdb" as const, seriesProvider: "tvmaze" as const };
    const absent = resolveSeerrStartup({});
    const keyOnly = resolveSeerrStartup({ NAMARR_SEERR_API_KEY: DIRECT_KEY });
    const invalid = resolveSeerrStartup(configuredEnv({ NAMARR_SEERR_URL: "http://public.example.test" }));
    expect(absent.status).toMatchObject({ available: false, state: "unconfigured" });
    expect(keyOnly.status).toMatchObject({ available: false, state: "unconfigured" });
    expect(invalid.status).toMatchObject({ available: false, state: "invalid" });
    expect(absent.config).toBeUndefined();
    expect(keyOnly.config).toBeUndefined();
    expect(invalid.config).toBeUndefined();
    expect(saved).toMatchObject({ movieProvider: "tvdb", seriesProvider: "tvmaze", language: "de-DE" });
    // The unrelated source callback remains usable when Seerr setup is absent or invalid.
    const unrelatedJob = vi.fn(() => "music-ok");
    expect(unrelatedJob()).toBe("music-ok");
    const unrelatedProvider = providerFactory(
      new MemoryCache(),
      false,
    )({
      ...DEFAULT_SETTINGS,
      tmdbApiKey: "unrelated-source-key",
      seriesProvider: "tvmaze",
    });
    expect(unrelatedProvider?.nameFor?.("movie")).toBe("tmdb");
    expect(unrelatedProvider?.nameFor?.("series")).toBe("tvmaze");
    expect(probe).not.toHaveBeenCalled();
  });

  it("lässt den Browser das laufende Ziel und den Schlüssel nicht überschreiben", () => {
    const startup = resolveSeerrStartup(
      configuredEnv({
        NAMARR_SEERR_API_KEY: DIRECT_KEY,
        settings: { destination: "https://attacker.invalid", apiKey: "browser-injected" },
      }),
    );
    const options = seerrClientOptions(startup);
    expect(options?.baseUrl).toBe("https://seerr-server.test/base");
    expect(options?.protectedHeaders().get("X-Api-Key")).toBe(DIRECT_KEY);
    expect(startup.status.destination).toBe("https://seerr-server.test/base");
    expect(startup.status).not.toHaveProperty("apiKey");
    expect(startup.status).not.toHaveProperty("keyFile");
    expect(JSON.stringify(startup)).not.toContain(DIRECT_KEY);
    expect(JSON.stringify(startup)).not.toContain("browser-injected");
    expect(normalizeSeerrDestination("https://seerr-server.test/base/")).toBe("https://seerr-server.test/base");
  });

  it("verbirgt auch kurze und kodierte Schlüssel beim Start und in öffentlichen JSON-Daten", () => {
    const shortKey = "abc";
    for (const destination of [`https://seerr-server.test/${shortKey}`, "https://seerr-server.test/%61%62%63"]) {
      const startup = resolveSeerrStartup({ NAMARR_SEERR_URL: destination, NAMARR_SEERR_API_KEY: shortKey });
      expect(startup.config).toBeUndefined();
      expect(startup.status.available).toBe(false);
      expect(startup.status.destination).toBeUndefined();
      expect(JSON.stringify(startup)).not.toContain(shortKey);
      expect(seerrClientOptions(startup)).toBeUndefined();
    }
    const safe = resolveSeerrStartup({ NAMARR_SEERR_URL: "https://seerr-server.test/base", NAMARR_SEERR_API_KEY: shortKey });
    expect(safe.status.available).toBe(true);
    expect(JSON.stringify(safe)).not.toContain(shortKey);
  });

  it("lehnt Schlüssel mit JSON-Escape-Sequenzen in öffentlichen Daten ab", () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const startup = resolveSeerrStartup({
      NAMARR_SEERR_URL: `https://seerr-server.test/${encodeURIComponent(key)}`,
      NAMARR_SEERR_API_KEY: key,
    });
    expect(startup.config).toBeUndefined();
    expect(startup.status.available).toBe(false);
    expect(startup.status.destination).toBeUndefined();
    const parsed = JSON.parse(JSON.stringify(startup)) as { status: { destination?: string } };
    expect(parsed.status.destination).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain("W1-SECURITY-QUOTE");
  });

  it("schließt Unicode-Escape-Sequenzen aus öffentlichen Daten und SQLite aus", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    for (const revision of unicodeVariants(key)) {
      const destination: ParsedSeerrDestination = {
        url: `https://seerr-server.test/${revision}`,
        basePath: `/${revision}`,
        transport: "https",
        hostname: "seerr-server.test",
      };
      const config = new SeerrServerConfig(destination, key);
      expect(config.publicProjection().available).toBe(false);
      expect(JSON.stringify(config)).not.toContain("W1-SECURITY-QUOTE");
    }

    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://unicode-sqlite.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    for (const [index, revision] of unicodeVariants(key).entries()) {
      const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: String(index + 1), language: "de-DE" };
      const raw = { id: 42, revision };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(rows()).toHaveLength(0);
    }

    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe", language: "de-DE" };
    const raw = { id: 42, secret: key };
    const value = await client.cached(
      cacheScope,
      60,
      async () => raw,
      (input) => ({ id: input.id, title: "ok" }),
    );
    expect(value).toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain("W1-SECURITY-QUOTE");
    expect(stored[0]!.response_json).not.toContain("W1-SECURITY-QUOTE");
    const expectKeyFree = (input: unknown): void => {
      if (typeof input === "string") {
        expect(input).not.toContain(key);
      } else if (input && typeof input === "object") {
        for (const [name, nested] of Object.entries(input)) {
          expect(name).not.toContain(key);
          expectKeyFree(nested);
        }
      }
    };
    expectKeyFree(JSON.parse(stored[0]!.key));
    expectKeyFree(JSON.parse(stored[0]!.response_json));
    expect(JSON.parse(stored[0]!.response_json)).toEqual({ id: 42, title: "ok" });

    const emojiKey = "W1-😀-key";
    const surrogateDestination: ParsedSeerrDestination = {
      url: "https://seerr-server.test/W1-\\uD83D\\uDE00-key",
      basePath: "/W1-\\uD83D\\uDE00-key",
      transport: "https",
      hostname: "seerr-server.test",
    };
    expect(new SeerrServerConfig(surrogateDestination, emojiKey).publicProjection().available).toBe(false);
    const malformedDestination: ParsedSeerrDestination = {
      ...surrogateDestination,
      url: "https://seerr-server.test/W1-\\uD800-key",
      basePath: "/W1-\\uD800-key",
    };
    expect(new SeerrServerConfig(malformedDestination, emojiKey).publicProjection().available).toBe(false);

    const normalizedDestination: ParsedSeerrDestination = {
      url: "https://seerr-server.test/W1-e\u0301-key",
      basePath: "/W1-e\u0301-key",
      transport: "https",
      hostname: "seerr-server.test",
    };
    expect(new SeerrServerConfig(normalizedDestination, "W1-é-key").publicProjection().available).toBe(false);
  });

  it("lehnt zu tief verschachtelte Daten und ungültige Ziele ab", async () => {
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://deep-sqlite.test",
      apiKey: DIRECT_KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    const malicious = deepValue(16, { secret: DIRECT_KEY });
    await expect(
      client.cached(
        cacheScope,
        60,
        async () => malicious,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(rows()).toHaveLength(0);
    await expect(
      client.cached(
        { ...cacheScope, parameters: { nested: { secret: DIRECT_KEY } } as never },
        60,
        async () => ({ id: 42 }),
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "setup" });
    expect(rows()).toHaveLength(0);

    const safe = deepValue(16, { id: 42, title: "ok" });
    const value = await client.cached(
      cacheScope,
      60,
      async () => safe,
      (input) => input,
    );
    expect(value).toEqual(safe);
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain(DIRECT_KEY);
    expect(stored[0]!.response_json).not.toContain(DIRECT_KEY);
    expect(JSON.parse(stored[0]!.response_json)).toEqual(safe);

    const malformedUrls = [
      "https://seerr-server.test/%",
      "https://seerr-server.test/%0",
      "https://seerr-server.test/%GG",
      "https://seerr-server.test/\uD800",
      "https://seerr-server.test/\uDC00",
      "https://seerr-server.test/\\uD800",
      "https://seerr-server.test/\\uD800\\u0041",
    ];
    for (const url of malformedUrls) {
      expect(() => normalizeSeerrDestination(url)).toThrow();
      const startup = resolveSeerrStartup({ NAMARR_SEERR_URL: url, NAMARR_SEERR_API_KEY: DIRECT_KEY });
      expect(startup.config).toBeUndefined();
      expect(startup.status.available).toBe(false);
      expect(startup.status.destination).toBeUndefined();
      expect(seerrClientOptions(startup)).toBeUndefined();
    }
    const malformedDestination: ParsedSeerrDestination = {
      url: "https://seerr-server.test/\uD800",
      basePath: "/\uD800",
      transport: "https",
      hostname: "seerr-server.test",
    };
    expect(() => new SeerrServerConfig(malformedDestination, DIRECT_KEY)).toThrow();
  });

  it("erkennt per IDNA und URL-Kodierung versteckte Schlüssel vor Ausgabe und Speicherung", async () => {
    const key = "w1-é-key";
    const punycodeHost = "xn--w1--key-dya.test";
    const unicodeDestination = `https://${key}.test/base`;
    const punycodeDestination = `https://${punycodeHost}/base`;
    for (const destination of [unicodeDestination, punycodeDestination]) {
      const startup = resolveSeerrStartup({ NAMARR_SEERR_URL: destination, NAMARR_SEERR_API_KEY: key });
      expect(startup.config).toBeUndefined();
      expect(startup.status.available).toBe(false);
      expect(startup.status.destination).toBeUndefined();
      expect(seerrClientOptions(startup)).toBeUndefined();
      expect(JSON.stringify(startup)).not.toContain(key);
      expect(JSON.stringify(startup)).not.toContain(punycodeHost);

      const config = new SeerrServerConfig(
        {
          url: destination,
          basePath: "/base",
          transport: "https",
          hostname: destination === unicodeDestination ? `${key}.test` : punycodeHost,
        },
        key,
      );
      expect(config.publicProjection().available).toBe(false);
      expect(config.publicProjection().destination).toBeUndefined();
      expect(config.clientOptions()).toBeUndefined();
      expect(JSON.stringify(config)).not.toContain(key);
      expect(JSON.stringify(config)).not.toContain(punycodeHost);
    }
    expect(() => normalizeSeerrDestination("https://safe.test/%61%62%63")).toThrow();
    const unicodeSafeStartup = resolveSeerrStartup({
      NAMARR_SEERR_URL: "https://safe.test/café",
      NAMARR_SEERR_API_KEY: "unrelated-key",
    });
    expect(unicodeSafeStartup.status.available).toBe(true);
    expect(seerrClientOptions(unicodeSafeStartup)).toBeDefined();

    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const [baseUrl, apiKey] of [
      [unicodeDestination, key],
      [punycodeDestination, key],
      ["https://safe.test/%61%62%63", "unrelated-key"],
    ] as const) {
      expect(() => new SeerrClient({ baseUrl, apiKey, cache, fetch: fetchImpl })).toThrow();
    }
    expect(rows()).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();

    const safeScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe-idna", language: "de-DE" };
    const safeClient = new SeerrClient({ baseUrl: "https://safe.test/base", apiKey: "unrelated-key", cache, fetch: fetchImpl });
    await expect(
      safeClient.cached(
        safeScope,
        60,
        async () => ({ id: 42, title: "ok" }),
        (value) => value,
      ),
    ).resolves.toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    for (const row of stored) {
      expect(row.key).not.toContain(key);
      expect(row.key).not.toContain(punycodeHost);
      expect(row.response_json).not.toContain(key);
      expect(row.response_json).not.toContain(punycodeHost);
      expect(JSON.stringify(JSON.parse(row.key))).not.toContain(key);
      expect(JSON.stringify(JSON.parse(row.response_json))).not.toContain(key);
    }
  });

  it("erkennt abweichende Groß- und Kleinschreibung vor dem Speichern", async () => {
    const rawKey = "W1-é-key";
    const rawUrl = `https://${rawKey}.test/base`;
    const punycodeHost = "xn--w1--key-dya.test";
    const startup = resolveSeerrStartup({ NAMARR_SEERR_URL: rawUrl, NAMARR_SEERR_API_KEY: rawKey });
    expect(startup.config).toBeUndefined();
    expect(startup.status.available).toBe(false);
    expect(startup.status.destination).toBeUndefined();
    expect(seerrClientOptions(startup)).toBeUndefined();
    expect(JSON.stringify(startup)).not.toContain(rawKey);
    expect(JSON.stringify(startup)).not.toContain(punycodeHost);

    const config = new SeerrServerConfig({ url: rawUrl, basePath: "/base", transport: "https", hostname: `${rawKey}.test` }, rawKey);
    expect(config.publicProjection().available).toBe(false);
    expect(config.publicProjection().destination).toBeUndefined();
    expect(config.clientOptions()).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain(rawKey);
    expect(JSON.stringify(config)).not.toContain(punycodeHost);

    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    expect(() => new SeerrClient({ baseUrl: rawUrl, apiKey: rawKey, cache, fetch: fetchImpl })).toThrow();
    expect(rows()).toHaveLength(0);

    const caseKey = "W1-SECURITY-KEY-AbC-9f27c1";
    const caseClient = new SeerrClient({ baseUrl: "https://safe.test/base", apiKey: caseKey, cache, fetch: fetchImpl });
    const caseScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "case-variant", language: "de-DE" };
    await expect(
      caseClient.cached(
        caseScope,
        60,
        async () => ({ id: 42, title: "prefix-w1-security-key-abc-9f27c1-suffix" }),
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(rows()).toHaveLength(0);
    const hostileProjections = [
      { nested: { title: caseKey.toLowerCase() } },
      { title: encodeURIComponent(encodeURIComponent(caseKey.toLowerCase())) },
      { [caseKey.toLowerCase()]: "safe" },
      { title: JSON.stringify({ nested: caseKey.toLowerCase() }) },
    ];
    for (const [index, raw] of hostileProjections.entries()) {
      await expect(
        caseClient.cached(
          { ...caseScope, id: `case-nested-${index}` },
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(rows()).toHaveLength(0);
    }
    expect(() => caseClient.cacheKey({ ...caseScope, parameters: { safe: caseKey.toLowerCase() } })).toThrow();
    expect(() => caseClient.cacheKey({ ...caseScope, parameters: { [caseKey.toLowerCase()]: "safe" } })).toThrow();

    const safeScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe-case", language: "de-DE" };
    const safeClient = new SeerrClient({ baseUrl: "https://safe.test/base", apiKey: "unrelated-key", cache, fetch: fetchImpl });
    await expect(
      safeClient.cached(
        safeScope,
        60,
        async () => ({ id: 42, title: "ok" }),
        (value) => value,
      ),
    ).resolves.toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    for (const row of stored) {
      for (const text of [row.key, row.response_json, JSON.stringify(JSON.parse(row.key)), JSON.stringify(JSON.parse(row.response_json))]) {
        expect(text).not.toContain(rawKey);
        expect(text).not.toContain(caseKey);
        expect(text).not.toContain(caseKey.toLowerCase());
        expect(text).not.toContain(punycodeHost);
      }
    }
  });

  it("lehnt unsichere Ziele auch bei direkter Konfiguration ab", () => {
    const destinations = [
      "https://user:pass@seerr-server.test/base",
      "https://seerr-server.test/base?query=1",
      "https://seerr-server.test/base#fragment",
      "https://seerr-server.test/api/v1",
      "https://seerr-server.test/base/../other",
      "https://seerr-server.test/%",
      "https://seerr-server.test/%61%62%63",
      "https://seerr-server.test/%252e%252e%252f",
      "https://seerr-server.test/%7Bjson%7D",
      "https://seerr-server.test/%5Bjson%5D",
      "https://seerr-server.test/{json}",
      "https://seerr-server.test/[json]",
      "https://seerr-server.test/\\u0041",
    ];
    for (const url of destinations) {
      const destination: ParsedSeerrDestination = {
        url,
        basePath: "/base",
        transport: "https",
        hostname: "seerr-server.test",
      };
      const config = new SeerrServerConfig(destination, DIRECT_KEY);
      expect(config.clientOptions()).toBeUndefined();
      expect(config.publicProjection().available).toBe(false);
      expect(config.publicProjection().destination).toBeUndefined();
      expect(JSON.stringify(config)).not.toContain(url);
    }
  });

  it("hält Unicode-, Klammer- und doppelte Prozentkodierungen aus SQLite fern", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://field-forms-sqlite.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const revisions = [unicodeEscape(key), `{${key}}`, encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))];
    for (const [index, revision] of revisions.entries()) {
      const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: String(index + 1), language: "de-DE" };
      const raw = { id: 42, value: revision };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(rows()).toHaveLength(0);
    }
    const fields = [unicodeEscape("secret"), "{secret}", encodeURIComponent(encodeURIComponent("secret"))];
    for (const [index, field] of fields.entries()) {
      const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: `field-${index}`, language: "de-DE" };
      const raw = { id: 42, [field]: "safe" };
      await expect(
        client.cached(
          cacheScope,
          60,
          async () => raw,
          (value) => value,
        ),
      ).rejects.toMatchObject({ category: "invalid-data" });
      expect(rows()).toHaveLength(0);
    }

    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe", language: "de-DE" };
    const value = await client.cached(
      cacheScope,
      60,
      async () => ({ id: 42, title: "ok" }),
      (input) => input,
    );
    expect(value).toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain(key);
    expect(stored[0]!.response_json).not.toContain(key);
    const expectKeyFree = (input: unknown): void => {
      if (typeof input === "string") {
        expect(input).not.toContain(key);
      } else if (input && typeof input === "object") {
        for (const [name, nested] of Object.entries(input)) {
          expect(name).not.toContain(key);
          expectKeyFree(nested);
        }
      }
    };
    expectKeyFree(JSON.parse(stored[0]!.key));
    expectKeyFree(JSON.parse(stored[0]!.response_json));
    expect(JSON.parse(stored[0]!.response_json)).toEqual({ id: 42, title: "ok" });
  });

  it("speichert keine verschachtelten kodierten JSON-Objekte als Revision", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://json-depth-sqlite.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    for (const depth of [0, 64]) {
      for (const revision of [encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))]) {
        const cacheScope: SeerrCacheScope = {
          operation: "details",
          kind: "movie",
          id: `depth-${depth}-${revision.length}`,
          language: "de-DE",
        };
        const raw = deepValue(depth, { revision });
        await expect(
          client.cached(
            cacheScope,
            60,
            async () => raw,
            (value) => value,
          ),
        ).rejects.toMatchObject({ category: "invalid-data" });
        expect(rows()).toHaveLength(0);
      }
    }

    const safe = deepValue(64, { id: 42, title: "ok" });
    const safeScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe", language: "de-DE" };
    const value = await client.cached(
      safeScope,
      60,
      async () => safe,
      (input) => input,
    );
    expect(value).toEqual(safe);
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain(key);
    expect(stored[0]!.response_json).not.toContain(key);
    expect(JSON.parse(stored[0]!.response_json)).toEqual(safe);
    const expectKeyFree = (input: unknown): void => {
      if (typeof input === "string") {
        expect(input).not.toContain(key);
      } else if (input && typeof input === "object") {
        for (const [name, nested] of Object.entries(input)) {
          expect(name).not.toContain(key);
          expectKeyFree(nested);
        }
      }
    };
    expectKeyFree(JSON.parse(stored[0]!.key));
    expectKeyFree(JSON.parse(stored[0]!.response_json));
    expect(() => client.cacheKey(safeScope)).not.toThrow();
  });

  it("hält prozentkodierte JSON-Objekte aus rohen und ausgewerteten SQLite-Spalten fern", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://encoded-json-object-sqlite.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const payloads = [
      encodeURIComponent(JSON.stringify({ nested: unicodeEscape(key) })),
      encodeURIComponent(encodeURIComponent(JSON.stringify({ nested: unicodeEscape(key) }))),
    ];
    for (const depth of [0, 64]) {
      for (const [index, payload] of payloads.entries()) {
        const cacheScope: SeerrCacheScope = {
          operation: "details",
          kind: "movie",
          id: `encoded-json-${depth}-${index}`,
          language: "de-DE",
        };
        const raw = deepValue(depth, { id: 42, revision: payload });
        await expect(
          client.cached(
            cacheScope,
            60,
            async () => raw,
            (value) => value,
          ),
        ).rejects.toMatchObject({ category: "invalid-data" });
        expect(rows()).toHaveLength(0);
      }
    }

    const safeScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "safe-json", language: "de-DE" };
    const safe = deepValue(64, { id: 42, title: "ok" });
    await expect(
      client.cached(
        safeScope,
        60,
        async () => safe,
        (value) => value,
      ),
    ).resolves.toEqual(safe);
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain(key);
    expect(stored[0]!.response_json).not.toContain(key);
    expect(JSON.parse(stored[0]!.response_json)).toEqual(safe);
    expect(JSON.stringify(JSON.parse(stored[0]!.key))).not.toContain(key);
  });

  it("verwirft unsichere Adressen und öffentliche HTTP-Ziele", () => {
    const invalid = [
      "https://user:pass@seerr.example.test/base",
      "https://seerr.example.test/base?query=1",
      "https://seerr.example.test/base#fragment",
      "https://seerr.example.test/api/v1",
      "https://seerr.example.test/%61pi/v1",
      "https://seerr.example.test/base/../other",
      "http://public.example.test",
      "http://0.0.0.0",
    ];
    for (const value of invalid) expect(() => normalizeSeerrDestination(value)).toThrow();
    expect(normalizeSeerrDestination("http://seerr:8686/base")).toBe("http://seerr:8686/base");
    expect(normalizeSeerrDestination("http://192.168.1.20:8686")).toBe("http://192.168.1.20:8686");
  });

  it("berücksichtigt den Dateivorrang, den Schlüsselwechsel beim Neustart und direkt gesetzte Schlüssel", () => {
    const file = keyFile(`${FILE_KEY}\n`);
    const both = configuredEnv({ NAMARR_SEERR_API_KEY_FILE: file, NAMARR_SEERR_API_KEY: DIRECT_KEY });
    const before = resolveSeerrStartup(both);
    expect(before.config?.protectedHeaders().get("X-Api-Key")).toBe(FILE_KEY);
    const replacement = path.join(path.dirname(file), "replacement-key");
    fs.writeFileSync(replacement, `${ROTATED_KEY}\n`, { mode: 0o400 });
    fs.renameSync(replacement, file);
    // An existing process keeps its startup closure; a new process reads the replacement.
    expect(before.config?.protectedHeaders().get("X-Api-Key")).toBe(FILE_KEY);
    const after = resolveSeerrStartup(both);
    expect(after.config?.protectedHeaders().get("X-Api-Key")).toBe(ROTATED_KEY);
    const direct = resolveSeerrStartup(configuredEnv({ NAMARR_SEERR_API_KEY: DIRECT_KEY }));
    expect(direct.config?.protectedHeaders().get("X-Api-Key")).toBe(DIRECT_KEY);
    expect(JSON.stringify(after)).not.toContain(ROTATED_KEY);
    expect(JSON.stringify(after)).not.toContain(file);
  });

  it("deaktiviert Abfragen und Cache bei unlesbarer, leerer oder ungültiger Schlüsseldatei", async () => {
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const scope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    const valid = resolveSeerrStartup(configuredEnv({ NAMARR_SEERR_API_KEY: DIRECT_KEY }));
    const validClient = new SeerrClient({ ...seerrClientOptions(valid)!, cache, fetch: vi.fn() as unknown as typeof fetch });
    const warmKey = validClient.cacheKey(scope);
    await cache.set("seerr", warmKey, { id: 42, title: "warm" }, 3600);
    const get = vi.spyOn(cache, "get");
    const probe = vi.fn();
    vi.stubGlobal("fetch", probe);
    const missing = path.join(temporaryDirectory(), "missing-key");
    const empty = keyFile("");
    const invalidHeader = keyFile("not-a-valid\nheader");

    for (const file of [missing, empty, invalidHeader]) {
      get.mockClear();
      const startup = resolveSeerrStartup(configuredEnv({ NAMARR_SEERR_API_KEY_FILE: file, NAMARR_SEERR_API_KEY: DIRECT_KEY }));
      expect(startup.status.available).toBe(false);
      expect(startup.status.destination).toBeUndefined();
      expect(startup.status.diagnostic?.guidance).toContain("NAMARR_SEERR_API_KEY_FILE");
      expect(seerrClientOptions(startup)).toBeUndefined();
      // This is the factory gate used by the server integration: no client, cache get, or fetch.
      const options = seerrClientOptions(startup);
      const client = options ? new SeerrClient({ ...options, cache, fetch: probe as unknown as typeof fetch }) : undefined;
      expect(client).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(JSON.stringify(startup)).not.toContain(DIRECT_KEY);
      expect(JSON.stringify(startup)).not.toContain(file);
      expect(JSON.stringify(startup)).not.toContain(PRIVATE);
    }
    // The warm row was not consumed or invalidated by the refused startup.
    get.mockClear();
    expect(await cache.get("seerr", warmKey)).toEqual({ id: 42, title: "warm" });
  });

  it("speichert keine Zugangsdaten in Cache-Schlüsseln oder Antwortdaten", async () => {
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://sqlite-confinement.test",
      apiKey: DIRECT_KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];

    expect(() => client.cacheKey({ ...cacheScope, parameters: { [DIRECT_KEY]: "safe" } })).toThrow();
    expect(() => client.cacheKey({ ...cacheScope, parameters: { safe: DIRECT_KEY } })).toThrow();
    expect(rows()).toHaveLength(0);

    const raw = { id: 42, title: "ok", apiKey: DIRECT_KEY, privateMarker: PRIVATE };
    await expect(
      client.cached(
        cacheScope,
        60,
        async () => raw,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(rows()).toHaveLength(0);

    const value = await client.cached(
      cacheScope,
      60,
      async () => raw,
      (input) => ({ id: input.id, title: input.title }),
    );
    expect(value).toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain(DIRECT_KEY);
    expect(stored[0]!.response_json).not.toContain(DIRECT_KEY);
    expect(stored[0]!.response_json).not.toContain(PRIVATE);
  });

  it("schließt JSON-kodierte Schlüssel aus SQLite und ausgewerteten Antworten aus", async () => {
    const key = 'W1-SECURITY-QUOTE-"marker"-9f27c1';
    const database = openDatabase(":memory:");
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://sqlite-json.test",
      apiKey: key,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    const rows = () =>
      database.$client.query('SELECT "key", response_json FROM provider_cache').all() as { key: string; response_json: string }[];
    const raw = { id: 42, secret: key };

    await expect(
      client.cached(
        cacheScope,
        60,
        async () => raw,
        (value) => value,
      ),
    ).rejects.toMatchObject({ category: "invalid-data" });
    expect(rows()).toHaveLength(0);

    const value = await client.cached(
      cacheScope,
      60,
      async () => raw,
      (input) => ({ id: input.id, title: "ok" }),
    );
    expect(value).toEqual({ id: 42, title: "ok" });
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).not.toContain("W1-SECURITY-QUOTE");
    expect(stored[0]!.response_json).not.toContain("W1-SECURITY-QUOTE");
    const expectKeyFree = (input: unknown): void => {
      if (typeof input === "string") {
        expect(input).not.toContain(key);
      } else if (input && typeof input === "object") {
        for (const [name, nested] of Object.entries(input)) {
          expect(name).not.toContain(key);
          expectKeyFree(nested);
        }
      }
    };
    expectKeyFree(JSON.parse(stored[0]!.key));
    expectKeyFree(JSON.parse(stored[0]!.response_json));
    expect(JSON.parse(stored[0]!.response_json)).toEqual({ id: 42, title: "ok" });
  });

  it("verwendet nach Neustart nur passende aktuelle Cache-Einträge mit ausgewählten Daten", async () => {
    const directory = temporaryDirectory();
    const file = path.join(directory, "cache.sqlite");
    let current = 0;
    const clock = () => current;
    let database = openDatabase(file);
    databases.push(database);
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(url);
      return new Response(JSON.stringify({ id: 42, title: "ok", privateMarker: PRIVATE, user: { private: true }, apiKey: DIRECT_KEY }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const cacheScope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    const project = (raw: unknown) => {
      const value = raw as Record<string, unknown>;
      return { id: value.id as number, title: value.title as string };
    };
    const makeClient = (cache: SqliteProviderCache) =>
      new SeerrClient({
        baseUrl: "https://sqlite-restart.test/base",
        apiKey: DIRECT_KEY,
        cache,
        fetch: fetchImpl,
        now: clock,
      });
    const load = (client: SeerrClient, language = "de-DE") =>
      client.getJson("/api/v1/movie/42", { query: { language }, project: (raw) => raw });

    const firstClient = makeClient(new SqliteProviderCache(database, clock));
    const first = await firstClient.cached(cacheScope, SEERR_CACHE_TTL_SECONDS.details, () => load(firstClient), project);
    expect(first).toEqual({ id: 42, title: "ok" });
    expect(calls).toHaveLength(1);
    database.$client.close();
    databases.splice(databases.indexOf(database), 1);
    resetSeerrClientRegistry();

    database = openDatabase(file);
    databases.push(database);
    const restartedClient = makeClient(new SqliteProviderCache(database, clock));
    const restarted = await restartedClient.cached(cacheScope, SEERR_CACHE_TTL_SECONDS.details, () => load(restartedClient), project);
    expect(restarted).toEqual(first);
    expect(calls).toHaveLength(1);
    const otherLanguage = { ...cacheScope, language: "en-US" };
    await restartedClient.cached(otherLanguage, SEERR_CACHE_TTL_SECONDS.details, () => load(restartedClient, "en-US"), project);
    expect(calls).toHaveLength(2);
    current = SEERR_CACHE_TTL_SECONDS.details * 1000;
    await restartedClient.cached(cacheScope, SEERR_CACHE_TTL_SECONDS.details, () => load(restartedClient), project);
    expect(calls).toHaveLength(3);

    const rows = database.$client.query("SELECT response_json FROM provider_cache").all() as { response_json: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(PRIVATE);
    expect(JSON.stringify(rows)).not.toContain(DIRECT_KEY);
    expect(JSON.stringify(rows)).not.toContain("user");
    expect(calls.every((url) => !url.includes(DIRECT_KEY) && !url.includes(PRIVATE))).toBe(true);
  });

  it("hält Schlüssel und private Antwortfelder aus öffentlichen Ausgaben und SQLite fern", async () => {
    const directory = temporaryDirectory();
    const keyPath = path.join(directory, "g6-key");
    fs.writeFileSync(keyPath, `${G6_KEY}\n`, { mode: 0o400 });
    const startup = resolveSeerrStartup({
      NAMARR_SEERR_URL: "https://g6-seerr.test/base",
      NAMARR_SEERR_API_KEY_FILE: keyPath,
      NAMARR_SEERR_API_KEY: DIRECT_KEY,
    });
    expect(startup.status.available).toBe(true);
    const publicOutput = JSON.stringify({ startup, status: startup.status });
    for (const marker of [G6_KEY, G6_PRIVATE, keyPath, DIRECT_KEY]) expect(publicOutput).not.toContain(marker);

    const file = path.join(directory, "g6-persistence.sqlite");
    const database = openDatabase(file);
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => 0);
    const client = new SeerrClient({
      baseUrl: "https://g6-seerr.test/base",
      apiKey: G6_KEY,
      cache,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const scope: SeerrCacheScope = { operation: "details", kind: "movie", id: "42", language: "de-DE" };
    expect(() => client.cacheKey({ ...scope, parameters: { marker: G6_PRIVATE } })).toThrow();
    const raw = {
      id: 42,
      title: "safe projection",
      privateMarker: G6_PRIVATE,
      apiKey: G6_KEY,
      user: { private: G6_PRIVATE },
    };
    const value = await client.cached(
      scope,
      60,
      async () => raw,
      (input) => ({ id: (input as { id: number }).id, title: "safe projection" }),
    );
    expect(value).toEqual({ id: 42, title: "safe projection" });
    const rows = database.$client.query('SELECT "key", response_json FROM provider_cache').all() as {
      key: string;
      response_json: string;
    }[];
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      for (const marker of [G6_KEY, G6_PRIVATE]) {
        expect(row.key).not.toContain(marker);
        expect(row.response_json).not.toContain(marker);
      }
    }
    database.$client.close();
    databases.splice(databases.indexOf(database), 1);
    for (const suffix of ["", "-wal", "-shm"]) {
      const persisted = `${file}${suffix}`;
      if (!fs.existsSync(persisted)) continue;
      const bytes = fs.readFileSync(persisted);
      for (const marker of [G6_KEY, G6_PRIVATE]) expect(bytes.includes(Buffer.from(marker))).toBe(false);
    }
  });

  it("verbirgt private Angaben in Benachrichtigungen, Testantworten und Protokollen", async () => {
    const rejectedUrl = `https://${G6_PRIVATE}.notifications.test/hook`;
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      language: "en-US",
      notifications: [
        { kind: "webhook", url: "https://notifications.test/hook", events: ["job", "inbox"] },
        { kind: "webhook", url: rejectedUrl, events: ["job"] },
      ],
      libraryRefresh: [],
    };
    const requests: { url: string; init: RequestInit }[] = [];
    const attempted: string[] = [];
    const logs: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      attempted.push(url);
      if (url.toLowerCase().includes(G6_PRIVATE.toLowerCase())) throw new Error(`synthetic ${G6_PRIVATE} at ${url}`);
      requests.push({ url, init });
      return new Response("synthetic notification failure", { status: 500 });
    };
    const log = (message: string, error?: unknown) => logs.push(error === undefined ? message : `${message} ${String(error)}`);
    const rawSeerrResponse = { privateMarker: G6_PRIVATE, apiKey: G6_KEY };
    const jobSummary: JobSummary & { seerrResponse: typeof rawSeerrResponse } = {
      jobId: 42,
      done: 1,
      failed: 0,
      skipped: 0,
      source: "/data/downloads/safe-show",
      seerrResponse: rawSeerrResponse,
    };
    await afterExecution(settings, jobSummary, log, fetchImpl);

    const inboxItem = {
      itemId: 1,
      file: "safe.mkv",
      title: "Safe Show",
      year: 2022,
      episode: "S02E01",
      reason: "unsicher",
      privateMarker: G6_PRIVATE,
    };
    const inboxSummary: InboxSummary & { seerrResponse: typeof rawSeerrResponse } = {
      jobId: 43,
      source: "/data/downloads/safe-show",
      items: [inboxItem],
      seerrResponse: rawSeerrResponse,
    };
    await afterInbox(settings, inboxSummary, log, fetchImpl);
    const library = await checkLibrary({ kind: "jellyfin", url: rejectedUrl, token: "safe-token" }, fetchImpl);
    const notification = await checkNotification({ kind: "webhook", url: rejectedUrl }, "en", fetchImpl);
    expect(notification.ok).toBe(false);
    expect(JSON.stringify(notification).toLowerCase()).not.toContain(G6_PRIVATE.toLowerCase());
    expect(library).toMatchObject({ ok: false, reason: expect.stringContaining("settings_refreshCheck_unreachable") });

    expect(requests).toHaveLength(2);
    expect(attempted.some((url) => url.toLowerCase().includes(G6_PRIVATE.toLowerCase()))).toBe(true);
    const jobPayload = JSON.parse(String(requests[0]!.init.body));
    const inboxPayload = JSON.parse(String(requests[1]!.init.body));
    expect(jobPayload.data).toEqual({ jobId: 42, done: 1, failed: 0, skipped: 0, source: "/data/downloads/safe-show" });
    expect(jobPayload.text).toContain("safe-show");
    expect(inboxPayload.data.items[0]).toMatchObject({ file: "safe.mkv", title: "Safe Show", episode: "S02E01" });
    expect(inboxPayload.text).toContain("Safe Show");
    expect(logs).toHaveLength(3);
    expect(logs).toEqual(expect.arrayContaining(["Notification failed: HTTP 500", "Notification failed: network"]));
    for (const marker of [G6_KEY, G6_PRIVATE]) {
      expect(JSON.stringify(requests)).not.toContain(marker);
      expect(logs.join("\n")).not.toContain(marker);
      expect(JSON.stringify(library)).not.toContain(marker);
    }
  });

  it("entfernt geerbte Seerr-Einstellungen aus dem Demo-Webserver für Browsertests", async () => {
    const config = (await import("../playwright.config.ts")).default as {
      webServer: { env: Record<string, string> } | { env: Record<string, string> }[];
    };
    const webServer = (Array.isArray(config.webServer) ? config.webServer[0] : config.webServer)!;
    const env = webServer.env;
    expect(env).toMatchObject({ NAMARR_SEERR_URL: "", NAMARR_SEERR_API_KEY: "", NAMARR_SEERR_API_KEY_FILE: "" });
    const inherited = {
      NAMARR_SEERR_URL: "https://inherited-seerr.invalid/base",
      NAMARR_SEERR_API_KEY: DIRECT_KEY,
      NAMARR_SEERR_API_KEY_FILE: "/tmp/inherited-seerr-key",
    };
    const startup = resolveSeerrStartup({ ...inherited, ...env });
    expect(startup.status).toMatchObject({ available: false, state: "unconfigured" });
    const probe = vi.fn();
    vi.stubGlobal("fetch", probe);
    expect(startup.config).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it("dokumentiert beide Schlüsselquellen, Transportregeln und Dateirechte", () => {
    const documentation = fs.readFileSync(new URL("../../../docs/installation.md", import.meta.url), "utf8");
    expect(documentation).toContain("NAMARR_SEERR_URL");
    expect(documentation).toContain("NAMARR_SEERR_API_KEY_FILE");
    expect(documentation).toContain("NAMARR_SEERR_API_KEY");
    expect(documentation).toContain("chmod 400");
    expect(documentation).toContain(":ro");
    expect(documentation).toContain("http://seerr:8686");
    expect(documentation).toContain("public addresses require HTTPS");
    expect(documentation).toContain("without `/api/v1`");
  });
});

describe("Gespeicherte Seerr-Einstellungen", () => {
  it("prüft die Adresse während eines Schlüsselwechsels gegen beide Dateiversionen", () => {
    const file = path.join(temporaryDirectory(), "key");
    const env = { NAMARR_SEERR_URL: "https://seerr.example.test", NAMARR_SEERR_API_KEY_FILE: file };
    fs.writeFileSync(file, FILE_KEY);
    const safe = seerrDestinationGuard(resolveSeerrStartup(env), env);
    fs.writeFileSync(file, ROTATED_KEY);
    expect(safe(`${env.NAMARR_SEERR_URL}/${FILE_KEY}`)).toBe(false);
    expect(safe(`${env.NAMARR_SEERR_URL}/${ROTATED_KEY}`)).toBe(false);
    expect(safe(env.NAMARR_SEERR_URL)).toBe(true);
  });

  it("überschreibt beim Tokenwechsel keine bereits vorhandene temporäre Datei", () => {
    const dir = temporaryDirectory();
    const previous = `${savedSeerrTokenPath(dir)}.${process.pid}.tmp`;
    fs.writeFileSync(previous, "previous");
    storeSavedSeerrToken(dir, "replacement");
    expect(readSavedSeerrToken(dir)).toBe("replacement");
    expect(fs.readFileSync(previous, "utf8")).toBe("previous");
  });

  it("behält den Schlüssel bei Neustarts auf dem Server und beachtet den Vorrang der Umgebungsvariablen und Dateien", () => {
    const configDir = temporaryDirectory();
    const token = "W7-EDITABLE-SECRET-51c9";
    storeSavedSeerrToken(configDir, token);
    const secretFile = savedSeerrTokenPath(configDir);
    expect(readSavedSeerrToken(configDir)).toBe(token);
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);

    const saved = { destination: "https://saved-seerr.test/base", tokenFile: secretFile };
    const first = resolveSeerrStartup({}, { saved });
    expect(first.status).toMatchObject({ available: true, destination: saved.destination });
    expect(first.config?.protectedHeaders().get("X-Api-Key")).toBe(token);
    expect(JSON.stringify(first)).not.toContain(token);

    const databaseFile = path.join(configDir, "namarr.sqlite");
    const database = openDatabase(databaseFile);
    setSettings(database, { seerrUrl: saved.destination });
    database.$client.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const persisted = `${databaseFile}${suffix}`;
      if (!fs.existsSync(persisted)) continue;
      expect(fs.readFileSync(persisted).includes(Buffer.from(token))).toBe(false);
    }

    storeSavedSeerrToken(configDir, ROTATED_KEY);
    const restarted = resolveSeerrStartup({}, { saved });
    expect(restarted.config?.protectedHeaders().get("X-Api-Key")).toBe(ROTATED_KEY);
    expect(first.config?.protectedHeaders().get("X-Api-Key")).toBe(token);

    const overridden = resolveSeerrStartup({ NAMARR_SEERR_URL: "https://env-seerr.test/base", NAMARR_SEERR_API_KEY: "env-key" }, { saved });
    expect(overridden.status.destination).toBe("https://env-seerr.test/base");
    expect(overridden.config?.protectedHeaders().get("X-Api-Key")).toBe("env-key");

    const mounted = keyFile(`${FILE_KEY}\n`);
    const mountedResult = resolveSeerrStartup({ NAMARR_SEERR_URL: saved.destination, NAMARR_SEERR_API_KEY_FILE: mounted }, { saved });
    expect(mountedResult.config?.protectedHeaders().get("X-Api-Key")).toBe(FILE_KEY);
  });

  it("prüft Adresse und Token und erhält bei Fehlern den letzten gültigen Schlüssel", () => {
    const configDir = temporaryDirectory();
    const token = "W7-VALID-SECRET-62d1";
    storeSavedSeerrToken(configDir, token);
    expect(() => storeSavedSeerrToken(configDir, "bad\ntoken")).toThrow();
    expect(readSavedSeerrToken(configDir)).toBe(token);
    expect(() => normalizeSeerrDestination("namarr.local")).toThrow();
    expect(() => normalizeSeerrHeaderValue("bad\ntoken")).toThrow();

    storeSavedSeerrToken(configDir, undefined);
    expect(readSavedSeerrToken(configDir)).toBeUndefined();
    expect(fs.existsSync(savedSeerrTokenPath(configDir))).toBe(false);
  });

  it("blendet gespeicherte Adressen mit eingebetteten Zugangsdaten aus", () => {
    const token = "W7-SETTINGS-SECRET-51c9";
    expect(isSeerrDestinationCredentialFree(`https://seerr.example.test/${token}`, [token])).toBe(false);
    expect(isSeerrDestinationCredentialFree("https://seerr.example.test/base", [token])).toBe(true);
  });
});

describe("Dauerhafter Cache der Metadatenquellen", () => {
  it("behält SQLite-Einträge nach Neustart nur für dieselbe Quelle bis zum Ablauf", async () => {
    const directory = temporaryDirectory();
    const file = path.join(directory, "bh06.sqlite");
    let now = 0;
    let database = openDatabase(file);
    databases.push(database);
    const cache = new SqliteProviderCache(database, () => now);
    await cache.set("tmdb", "shared", { value: "cached" }, 3600);
    expect(await cache.get("tmdb", "shared")).toEqual({ value: "cached" });
    expect(await cache.get("tvdb", "shared")).toBeUndefined();
    database.$client.close();
    databases.splice(databases.indexOf(database), 1);

    database = openDatabase(file);
    databases.push(database);
    const restarted = new SqliteProviderCache(database, () => now);
    expect(await restarted.get("tmdb", "shared")).toEqual({ value: "cached" });
    expect(await restarted.get("tvdb", "shared")).toBeUndefined();
    now = 3600 * 1000;
    expect(await restarted.get("tmdb", "shared")).toBeUndefined();
  });
});
