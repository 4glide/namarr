import type { MediaCandidate, MetadataProvider } from "@namarr/core";
import { DEFAULT_SETTINGS, openDatabase, type Settings, setSettings } from "@namarr/db";
import {
  DemoProvider,
  MemoryCache,
  MusicBrainzProvider,
  MusicOnlyProvider,
  RoutedProvider,
  SeerrClient,
  TmdbProvider,
} from "@namarr/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localizeIn } from "~/lib/i18n";
import { createJobInput } from "~/lib/inputs";
import { automaticConfig } from "~/server/automation.server";
import { EventBus } from "~/server/events.server";
import { sourceNeedsRematch } from "~/server/job-sources.server";
import { JobService } from "~/server/jobs.server";
import { providerFactory, resolveEffectiveSources } from "~/server/providers.server";

const settings = (extra: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, ...extra });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Anbieter je nach Einstellung", () => {
  it("ohne Zugang gibt es keinen Anbieter, außer im Demo-Modus", () => {
    expect(providerFactory(new MemoryCache(), false)(settings({}))).toBeUndefined();
    expect(providerFactory(new MemoryCache(), true)(settings({}))).toBeInstanceOf(DemoProvider);
  });

  it("ein Client pro Quelle und Zugang, auch über mehrere Jobs", () => {
    const provider = providerFactory(new MemoryCache(), false);
    const a = provider(settings({ tmdbApiKey: "k" }));
    expect(a).toBeInstanceOf(TmdbProvider);
    expect(provider(settings({ tmdbApiKey: "k" }))).toBe(a);
    expect(provider(settings({ tmdbApiKey: "other" }))).not.toBe(a);
  });

  it("Serien von TheTVDB, Filme von TMDB", () => {
    const p = providerFactory(new MemoryCache(), false)(settings({ tmdbApiKey: "k", tvdbApiKey: "t", seriesProvider: "tvdb" }));
    expect(p).toBeInstanceOf(RoutedProvider);
    expect([p!.nameFor!("series"), p!.nameFor!("movie")]).toEqual(["tvdb", "tmdb"]);
  });

  it("eine Quelle beim Namen, auch für Filme: für einen Treffer, der von ihr stammt", () => {
    const provider = providerFactory(new MemoryCache(), false);
    const both = settings({ tmdbApiKey: "k", tvdbApiKey: "t", movieProvider: "tvdb", seriesProvider: "tvdb" });
    expect(provider(both, { series: "tmdb", movies: "tmdb" })!.name).toBe("tmdb");
    expect(provider({ ...both, tmdbApiKey: undefined }, { series: "tmdb", movies: "tmdb" })).toBeUndefined();
  });

  it("TVmaze geht ohne Key; Filme sagen dann, was fehlt", async () => {
    const p = providerFactory(new MemoryCache(), false)(settings({ seriesProvider: "tvmaze" }))!;
    expect(p.nameFor!("series")).toBe("tvmaze");
    const err = await p.searchMovie("Dune").catch((e: Error) => e);
    expect(localizeIn((err as Error).message, "de")).toBe("TMDB: API-Key in den Einstellungen hinterlegen");
  });

  it("der Job (oder sein Profil) wählt die Serien-Quelle", async () => {
    const provider = providerFactory(new MemoryCache(), false);
    const s = settings({ tmdbApiKey: "k", tvdbApiKey: "t" });
    expect(provider(s, { series: "tvdb" })!.nameFor!("series")).toBe("tvdb");
    const anidb = provider(s, { series: "anidb" })!;
    const err = await anidb.searchSeries("Frieren").catch((e: Error) => e);
    expect(localizeIn((err as Error).message, "en")).toBe("AniDB: add a registered client in the settings");
    expect(provider(settings({ anidbClient: "namarr", tmdbApiKey: "k" }), { series: "anidb" })!.nameFor!("series")).toBe("anidb");
  });

  it("JobService fragt mit der Quelle des Jobs; Watch-Folder geben sie an ihre Jobs weiter", async () => {
    const db = openDatabase(":memory:");
    setSettings(db, { folders: [{ path: "/", name: "root", kind: "folder" }] });
    const factory = vi.fn(() => new DemoProvider());
    const jobs = new JobService({ db, bus: new EventBus(), provider: factory, log: { info: () => {}, error: () => {} } });
    const config = automaticConfig(
      DEFAULT_SETTINGS,
      { options: { provider: "anidb" } },
      { targets: { movie: "/media", series: "/media" }, autoThreshold: 0.9 },
    );
    expect(config.provider).toBe("anidb");
    await jobs.create({ paths: [import.meta.dirname], config: { ...config, action: "test" } });
    await jobs.idle();
    expect(factory).toHaveBeenCalledWith(expect.anything(), { series: "anidb" });
  });

  it("mischt Seerr und andere Quellen unabhängig nach Film und Serie", () => {
    const fetch = vi.fn();
    const seerr = { baseUrl: "https://seerr.test", protectedHeaders: () => new Headers({ "X-Api-Key": "synthetic-key" }) };
    const factory = providerFactory(new MemoryCache(), false, seerr, fetch as unknown as typeof globalThis.fetch);
    const movies = factory(settings({ movieProvider: "seerr", seriesProvider: "tvmaze" }))!;
    expect([movies.nameFor!("movie"), movies.nameFor!("series")]).toEqual(["seerr", "tvmaze"]);
    const series = factory(settings({ tmdbApiKey: "k", movieProvider: "tmdb", seriesProvider: "seerr" }))!;
    expect([series.nameFor!("movie"), series.nameFor!("series")]).toEqual(["tmdb", "seerr"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("behält die Standardsprache pro Seerr-Anbieter und teilt trotzdem einen Client", async () => {
    const fetch = vi.fn(async (input: unknown) => {
      void input;
      return new Response(JSON.stringify({ results: [], page: 1, totalPages: 1, totalResults: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const factory = providerFactory(
      new MemoryCache(),
      false,
      { baseUrl: "https://seerr-language.test", protectedHeaders: () => new Headers({ "X-Api-Key": "synthetic-key" }) },
      fetch as unknown as typeof globalThis.fetch,
    );
    const german = factory(settings({ movieProvider: "seerr", seriesProvider: "tvmaze", language: "de-DE" }))!;
    const english = factory(settings({ movieProvider: "seerr", seriesProvider: "tvmaze", language: "en-US" }))!;
    await german.searchMovie("Dune");
    await english.searchMovie("Dune");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      "https://seerr-language.test/api/v1/search?language=de-DE&page=1&query=Dune",
      "https://seerr-language.test/api/v1/search?language=en-US&page=1&query=Dune",
    ]);
  });

  it("wechselt den Seerr-Schlüssel auch bei unveränderter Adresse und entfernt den Zugriff sofort", async () => {
    const cache = new MemoryCache();
    let active: SeerrClient | undefined;
    const provider = providerFactory(cache, false, () => active);
    const config = settings({ movieProvider: "seerr", seriesProvider: "seerr" });
    const seen: (string | null)[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("X-Api-Key"));
      return Response.json({ page: 1, totalPages: 1, totalResults: 0, results: [] });
    };
    for (const key of ["synthetic-first", "synthetic-second"]) {
      active = new SeerrClient({
        baseUrl: "https://seerr.example.test",
        cache,
        protectedHeaders: () => new Headers({ "X-Api-Key": key }),
        fetch: fetch as typeof globalThis.fetch,
      });
      await provider(config)!.searchMovie(`Film ${seen.length}`);
    }
    expect(seen).toEqual(["synthetic-first", "synthetic-second"]);
    active = undefined;
    expect(provider(config)).toBeUndefined();
  });

  it("ohne Seerr-Setup entsteht kein Client und keine Anfrage", async () => {
    const fetch = vi.fn();
    const provider = providerFactory(
      new MemoryCache(),
      false,
      undefined,
      fetch as unknown as typeof globalThis.fetch,
    )(settings({ movieProvider: "seerr", seriesProvider: "tvmaze" }))!;
    await expect(provider.searchMovie("Dune")).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("erkennt einen Wechsel zu Seerr auch bei älteren Aufträgen", () => {
    const s = settings({ seriesProvider: "tmdb", movieProvider: "tmdb" });
    expect(resolveEffectiveSources(s, { series: "seerr" })).toEqual({ movie: "tmdb", series: "seerr" });
    const config = { sourceSnapshot: { movie: "tmdb" as const, series: "tmdb" as const } };
    expect(sourceNeedsRematch(config, settings({ seriesProvider: "seerr" }), "series")).toBe(true);
    expect(sourceNeedsRematch(config, settings({ movieProvider: "seerr" }), "movie")).toBe(true);
    expect(sourceNeedsRematch({ sourceSnapshot: { series: "seerr" } }, settings({ seriesProvider: "tmdb" }), "series")).toBe(true);
    expect(sourceNeedsRematch(config, settings({ seriesProvider: "tvdb" }), "series")).toBe(false);
    expect(sourceNeedsRematch({}, settings({ seriesProvider: "tmdb" }), "series", "tmdb")).toBe(false);
    expect(sourceNeedsRematch({}, settings({ seriesProvider: "seerr" }), "series", "tmdb")).toBe(true);
    expect(
      sourceNeedsRematch(
        { provider: "seerr", sourceSnapshot: { series: "seerr" } },
        settings({ seriesProvider: "tmdb" }),
        "series",
        "seerr",
      ),
    ).toBe(false);
    expect(sourceNeedsRematch({ mode: "rules" }, settings({ seriesProvider: "seerr" }), "series")).toBe(false);
    expect(sourceNeedsRematch({ media: "music" }, settings({ seriesProvider: "seerr" }), "series")).toBe(false);
  });

  it("erlaubt AniDB für einzelne Aufträge und lehnt unbekannte Quellen ab", () => {
    expect(createJobInput.safeParse({ paths: ["/data"], provider: "anidb" }).success).toBe(true);
    expect(createJobInput.safeParse({ paths: ["/data"], provider: "unknown" }).success).toBe(false);
  });

  it("erlaubt die Seriensuche auch ohne Zugangsdaten für Filme", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify([{ show: { id: 1, name: "Dark" } }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const provider = providerFactory(new MemoryCache(), false)(settings({ seriesProvider: "tvmaze" }))!;
    const series = await provider.searchSeries("Dark");
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({ provider: "tvmaze", id: "1", kind: "series" });
    const error = await provider.searchMovie("Dune").catch((e: Error) => e);
    expect(localizeIn((error as Error).message, "de")).toBe("TMDB: API-Key in den Einstellungen hinterlegen");
  });

  it("verwendet außerhalb der Demo MusicBrainz auch ohne Zugangsdaten für Videos", async () => {
    const fetchImpl = vi.fn(
      async (..._args: unknown[]) =>
        new Response(JSON.stringify({ releases: [{ id: "mbid-1", title: "Dark", "artist-credit": [] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const provider = providerFactory(new MemoryCache(), false)(settings({}), { media: "music" }) as MusicOnlyProvider;
    expect(provider).toBeInstanceOf(MusicOnlyProvider);
    expect(provider.music).toBeInstanceOf(MusicBrainzProvider);
    const results = await provider.music.searchAlbum({ album: "Dark" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ provider: "musicbrainz", id: "mbid-1" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain("musicbrainz.org");
  });

  it("behält TMDB für Filme bei, wenn der Auftrag TVmaze für Serien verwendet", async () => {
    const provider = providerFactory(new MemoryCache(), false);
    const routed = provider(settings({ tmdbApiKey: "k", movieProvider: "tmdb", seriesProvider: "tmdb" }), {
      series: "tvmaze",
    })! as RoutedProvider;
    const internals = routed as unknown as { movies: MetadataProvider; series: MetadataProvider };
    expect(routed).toBeInstanceOf(RoutedProvider);
    expect([routed.nameFor!("movie"), routed.nameFor!("series")]).toEqual(["tmdb", "tvmaze"]);
    const detailsResult = { provider: "tmdb", id: "1", kind: "movie", title: "Dune", year: 2021 } as MediaCandidate;
    const movieSearch = vi.spyOn(internals.movies, "searchMovie").mockResolvedValue([]);
    const seriesSearch = vi.spyOn(internals.series, "searchSeries").mockResolvedValue([]);
    const movieDetails = vi.spyOn(internals.movies, "details").mockResolvedValue(detailsResult);
    const seriesDetails = vi.spyOn(internals.series, "details").mockResolvedValue(detailsResult);
    const movieFind = vi.spyOn(internals.movies, "findById").mockResolvedValue(undefined);
    const seriesFind = vi.spyOn(internals.series, "findById").mockResolvedValue(undefined);
    await routed.searchMovie("Dune");
    await routed.searchSeries("Dark");
    await routed.details("movie", "1");
    await routed.details("series", "1");
    await routed.findById("movie", { tmdb: "1" });
    await routed.findById("series", { tvdb: "1" });
    expect(movieSearch).toHaveBeenCalledTimes(1);
    expect(seriesSearch).toHaveBeenCalledTimes(1);
    expect(movieDetails).toHaveBeenCalledTimes(1);
    expect(seriesDetails).toHaveBeenCalledTimes(1);
    expect(movieFind).toHaveBeenCalledTimes(1);
    expect(seriesFind).toHaveBeenCalledTimes(1);
  });
});
