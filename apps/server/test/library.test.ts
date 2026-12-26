import { type Db, getSettings, listJobs, openDatabase } from "@namarr/db";
import { MemoryCache, type ProviderCache, SeerrClient } from "@namarr/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSettingsInput } from "~/functions/library.functions";
import { localizeIn } from "~/lib/i18n";
import { libraryLabel, libraryTargets } from "~/lib/library";
import { readEnv } from "~/server/env.server";
import type { Runtime } from "~/server/runtime.server";
import { isSupportedSeerrVersion, probeSeerr, testSeerrRequest } from "~/server/seerr-check.server";
import { resetSeerrClientRegistry } from "../../../packages/providers/src/seerr/client.ts";

const settings = {
  folders: [
    { path: "/downloads", name: "downloads", kind: "folder" as const },
    { path: "/movies", name: "movies", kind: "movies" as const, default: true },
    { path: "/tvshows", name: "tvshows", kind: "series" as const, default: true },
  ],
};

describe("Ziel Mediathek", () => {
  it("nennt die Standard-Ordner der Einstellungen, Arten ohne Ordner fallen weg", () => {
    expect(libraryTargets(undefined, settings)).toEqual({ movie: "/movies", series: "/tvshows" });
    expect(libraryLabel(libraryTargets(undefined, settings))).toBe("Library: movies → /movies · series → /tvshows");
  });

  it("die Ordner des Jobs gehen vor", () => {
    expect(libraryTargets({ movie: "/movies/4k" }, settings)).toEqual({ movie: "/movies/4k", series: "/tvshows" });
  });

  it("ohne Mediathek-Ordner bleibt der alte Name (Tests laufen auf Englisch)", () => {
    expect(libraryLabel(libraryTargets(undefined, { folders: [] }))).toBe("Library (movies/series)");
  });
});

const SEERR_KEY = "W5-SYNTHETIC-SEERR-KEY-7f31";
const NAMARR_TOKEN = "w5-namarr-token-9c42";
const databases: Db[] = [];
let clientSequence = 0;

afterEach(() => {
  for (const database of databases.splice(0)) database.$client.close();
  resetSeerrClientRegistry();
  vi.restoreAllMocks();
});

type RecordedCall = { url: string; headers: Headers; init: RequestInit };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(handler: (url: string, init: RequestInit) => Response | Promise<Response>, cache?: ProviderCache) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, headers: new Headers(init?.headers), init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  const client = new SeerrClient({
    baseUrl: `https://w5-seerr-${++clientSequence}.test/base`,
    apiKey: SEERR_KEY,
    cache: cache ?? new MemoryCache(),
    fetch: fetchImpl,
  });
  return { client, calls };
}

function runtimeWith(client: SeerrClient | undefined): Runtime {
  const db = openDatabase(":memory:");
  databases.push(db);
  return {
    db,
    env: readEnv({ NAMARR_TOKEN: NAMARR_TOKEN }),
    seerrClient: client,
    seerrStatus: client
      ? { configured: true, available: true, state: "configured", destination: client.baseUrl, transport: "https" }
      : { configured: false, available: false, state: "unconfigured", transport: "none" },
    // The probe deliberately has no jobs/watch dependency; this is a request-boundary test double.
  } as unknown as Runtime;
}

describe("Verbindungstest mit Seerr", () => {
  it("prüft öffentlichen Status und geschützte Suche und akzeptiert ein leeres Ergebnis", async () => {
    const cache: ProviderCache = {
      get: vi.fn(async () => ({ warm: "must-not-be-used" })),
      set: vi.fn(async () => {}),
    };
    const { client, calls } = harness((url) => {
      if (url.includes("/api/v1/status")) return json({ version: "3.5.2", commitTag: "synthetic" });
      return json({ page: 1, totalPages: 1, totalResults: 0, results: [] });
    }, cache);
    const rt = runtimeWith(client);
    const beforeSettings = getSettings(rt.db);
    const beforeJobs = listJobs(rt.db);

    const result = await testSeerrRequest(rt, new Headers({ authorization: `Bearer ${NAMARR_TOKEN}` }));

    expect(result).toEqual({ ok: true, version: "3.5.2" });
    expect(calls.map((call) => call.url)).toEqual([
      `${client.baseUrl}/api/v1/status?checkUpdateAvailable=false`,
      `${client.baseUrl}/api/v1/search?language=en&page=1&query=namarr`,
    ]);
    expect(calls[0]!.headers.get("X-Api-Key")).toBeNull();
    expect(calls[1]!.headers.get("X-Api-Key")).toBe(SEERR_KEY);
    expect(calls.every((call) => call.init.method === "GET" && call.init.redirect === "manual")).toBe(true);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    expect(getSettings(rt.db)).toEqual(beforeSettings);
    expect(listJobs(rt.db)).toEqual(beforeJobs);
    expect(JSON.stringify(result)).not.toContain(SEERR_KEY);
    expect(JSON.stringify(getSettings(rt.db))).not.toContain(SEERR_KEY);
  });

  it("sendet ohne Anmeldung oder Konfiguration keine Anfrage", async () => {
    const { client, calls } = harness(() => json({ version: "3.5.2" }));
    const rt = runtimeWith(client);
    await expect(testSeerrRequest(rt, new Headers())).rejects.toThrow();
    expect(calls).toHaveLength(0);

    const unconfigured = runtimeWith(undefined);
    await expect(probeSeerr(unconfigured)).resolves.toMatchObject({ ok: false, stage: "setup" });
    expect(calls).toHaveLength(0);
  });

  it("meldet einen unerreichbaren oder inkompatiblen Server schon bei der Statusprüfung", async () => {
    const unreachable = harness(() => {
      throw new TypeError("synthetic offline marker");
    });
    const offline = await probeSeerr({ seerrClient: unreachable.client });
    expect(offline).toMatchObject({ ok: false, stage: "status" });
    expect(localizeIn(offline.ok ? "" : offline.reason, "en")).toContain("Public status check failed");
    expect(localizeIn(offline.ok ? "" : offline.reason, "en")).not.toContain("synthetic offline marker");
    expect(unreachable.calls).toHaveLength(1);

    const incompatible = harness(() => json({ version: "3.3.0" }));
    const old = await probeSeerr({ seerrClient: incompatible.client });
    expect(old).toMatchObject({ ok: false, stage: "version" });
    const guidanceEn = localizeIn(old.ok ? "" : old.reason, "en");
    const guidanceDe = localizeIn(old.ok ? "" : old.reason, "de");
    expect(guidanceEn).toContain("3.5.2");
    expect(guidanceDe).toContain("3.5.2");
    expect(guidanceEn).not.toMatch(/newer compatible|neuere kompatible/);
    expect(guidanceDe).not.toMatch(/newer compatible|neuere kompatible/);
    expect(incompatible.calls).toHaveLength(1);
    expect(isSupportedSeerrVersion("3.4.0")).toBe(false);
    expect(isSupportedSeerrVersion("3.5.1")).toBe(false);
    expect(isSupportedSeerrVersion("3.5.2")).toBe(true);
    expect(isSupportedSeerrVersion("3.5.3")).toBe(false);
    expect(isSupportedSeerrVersion("3.6.0")).toBe(false);
    expect(isSupportedSeerrVersion("3.10.0")).toBe(false);
    expect(isSupportedSeerrVersion("3.5.2-alpha")).toBe(false);
    expect(isSupportedSeerrVersion("3.5.2-0")).toBe(false);
    expect(isSupportedSeerrVersion("3.5.2+build")).toBe(false);
    expect(isSupportedSeerrVersion("4.0.0")).toBe(false);
  });

  it("lehnt Vorabversionen vor der geschützten Suche auch bei angemeldeten Benutzern ab", async () => {
    for (const version of ["3.5.2-alpha", "3.5.2-0"]) {
      const { client, calls } = harness((url) =>
        url.includes("/api/v1/status") ? json({ version }) : json({ page: 1, totalPages: 1, totalResults: 0, results: [] }),
      );
      const rt = runtimeWith(client);
      const result = await testSeerrRequest(rt, new Headers({ authorization: `Bearer ${NAMARR_TOKEN}` }));
      expect(result).toMatchObject({ ok: false, stage: "version" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain("/api/v1/status?checkUpdateAvailable=false");
      expect(calls.some((call) => call.url.includes("/api/v1/search"))).toBe(false);
      expect(result.ok ? result.version : result.reason).not.toContain(version);
    }
  });

  it("lehnt neuere ungeprüfte und ungültige Versionsangaben vor der geschützten Suche ab", async () => {
    for (const [version, stage] of [
      ["3.5.3", "version"],
      ["3.6.0", "version"],
      ["3.5.2+build", "version"],
      ["3.5.2.0", "status"],
    ] as const) {
      const { client, calls } = harness((url) =>
        url.includes("/api/v1/status") ? json({ version }) : json({ page: 1, totalPages: 1, totalResults: 0, results: [] }),
      );
      const result = await probeSeerr({ seerrClient: client });
      expect(result).toMatchObject({ ok: false, stage });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain("/api/v1/status?checkUpdateAvailable=false");
      expect(calls.some((call) => call.url.includes("/api/v1/search"))).toBe(false);
    }
  });

  it("unterscheidet ungültigen Status, fehlende Berechtigung und fehlerhafte Suchantwort", async () => {
    const malformedStatus = harness(() => json({ version: 42 }));
    const badStatus = await probeSeerr({ seerrClient: malformedStatus.client });
    expect(badStatus).toMatchObject({ ok: false, stage: "status" });
    expect(localizeIn(badStatus.ok ? "" : badStatus.reason, "de")).toContain("Öffentliche Statusprüfung");

    const denied = harness((url) => (url.includes("/api/v1/status") ? json({ version: "3.5.2" }) : json({ error: "denied" }, 401)));
    const access = await probeSeerr({ seerrClient: denied.client });
    expect(access).toMatchObject({ ok: false, stage: "search" });
    expect(localizeIn(access.ok ? "" : access.reason, "en")).toContain("Protected metadata check failed");
    expect(localizeIn(access.ok ? "" : access.reason, "en")).toContain("access was denied");
    expect(denied.calls).toHaveLength(2);

    const malformedSearch = harness((url) => (url.includes("/api/v1/status") ? json({ version: "3.5.2" }) : json({ unexpected: true })));
    const malformed = await probeSeerr({ seerrClient: malformedSearch.client });
    expect(malformed).toMatchObject({ ok: false, stage: "search" });
    expect(localizeIn(malformed.ok ? "" : malformed.reason, "en")).toContain("response was malformed");
  });
});

describe("Auswahl der Metadatenquellen", () => {
  it("erlaubt reine Serienquellen nur für Serien", () => {
    expect(saveSettingsInput.safeParse({ movieProvider: "tvmaze" }).success).toBe(false);
    expect(saveSettingsInput.safeParse({ movieProvider: "anidb" }).success).toBe(false);
    expect(saveSettingsInput.safeParse({ seriesProvider: "tvmaze" }).success).toBe(true);
    expect(saveSettingsInput.safeParse({ seriesProvider: "anidb" }).success).toBe(true);
  });
});
