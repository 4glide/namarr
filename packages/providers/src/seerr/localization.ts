import type { EpisodeInfo, EpisodeOrder, MediaCandidate } from "@namarr/core";
import { ProviderError } from "../http.ts";
import { isPlaceholderTitle } from "../tmdb.ts";
import { type SeerrCacheScope, type SeerrClient, SeerrError, seasonCacheTtl } from "./client.ts";
import { type SeerrMapper, seerrDetailsCandidate } from "./mapping.ts";
import type { SeerrDetails, SeerrSeasonProjection, SeerrTvDetails, SeerrVideoKind } from "./types.ts";

export type SeerrLanguageOptions = { language?: string };
export type SeerrEpisodeOptions = SeerrLanguageOptions & { season?: number; order?: EpisodeOrder };

/** Fixed guidance keeps caller-controlled order text out of provider errors. */
export class SeerrUnsupportedOrderError extends ProviderError {
  readonly category = "unsupported-order";

  constructor() {
    super("Seerr supports aired order only; choose aired order or a supporting source");
    this.name = "SeerrUnsupportedOrderError";
  }
}

function invalidData(): never {
  throw new SeerrError("invalid-data");
}

function invalidSetup(): never {
  throw new SeerrError("setup");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) invalidData();
  return value;
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") invalidData();
  return value;
}

function requiredSeason(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidData();
  return value;
}

function requiredEpisode(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalidData();
  return value;
}

function requiredShowId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalidData();
  return value;
}

function seriesIdNumber(id: string): number {
  if (typeof id !== "string" || !/^[1-9][0-9]*$/.test(id)) invalidSetup();
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value <= 0) invalidSetup();
  return value;
}

function languageGroup(language: string): string {
  return language.trim().toLowerCase().split(/[-_]/, 1)[0] ?? "";
}

/** Original language first, then English, with regional variants of one language coalesced. */
export function seerrFallbackLanguages(requested: string, originalLanguage?: string): string[] {
  const seen = new Set<string>([languageGroup(requested)]);
  const result: string[] = [];
  for (const candidate of [originalLanguage, "en"]) {
    if (!candidate?.trim()) continue;
    const group = languageGroup(candidate);
    if (!group || seen.has(group)) continue;
    seen.add(group);
    result.push(candidate);
  }
  return result;
}

function localizedVideoTitle(details: SeerrDetails): string | undefined {
  const title = details.mediaType === "movie" ? details.title : details.name;
  return title.trim() ? title : undefined;
}

function originalVideoTitle(details: SeerrDetails): string | undefined {
  const title = details.mediaType === "movie" ? details.originalTitle : details.originalName;
  return title?.trim() ? title : undefined;
}

function episodeKey(episode: { showId: number; season: number; episode: number }): string {
  return `${episode.showId}:${episode.season}:${episode.episode}`;
}

/**
 * Project only validated episode identity and display fields. The envelope's seasonNumber is
 * deliberately ignored: the TVDB adapter can put an episode count there.
 */
export function projectSeerrSeason(raw: unknown, expectedShowId: number, requestedSeason: number): SeerrSeasonProjection {
  if (!Number.isSafeInteger(expectedShowId) || expectedShowId <= 0 || !Number.isSafeInteger(requestedSeason) || requestedSeason < 0)
    invalidSetup();
  const value = objectValue(raw);
  if (!Array.isArray(value.episodes)) invalidData();
  const seen = new Set<string>();
  const episodes: SeerrSeasonProjection["episodes"] = [];
  for (const entry of value.episodes) {
    const row = objectValue(entry);
    const season = requiredSeason(row.seasonNumber);
    const episode = requiredEpisode(row.episodeNumber);
    if (season !== requestedSeason) invalidData();
    const showId = row.showId === undefined || row.showId === null ? expectedShowId : requiredShowId(row.showId);
    if (showId !== expectedShowId) invalidData();
    const key = `${showId}:${season}:${episode}`;
    if (seen.has(key)) invalidData();
    seen.add(key);
    const name = optionalText(row.name);
    const title = name !== undefined && !isPlaceholderTitle(name) ? name : undefined;
    const airDate = optionalText(row.airDate);
    episodes.push({
      season,
      episode,
      showId,
      ...(title !== undefined ? { title } : {}),
      ...(airDate !== undefined ? { airDate } : {}),
    });
  }
  return { season: requestedSeason, episodes };
}

/** Revalidate a cached projection before it can become a preview or be merged into one. */
export function revalidateSeerrSeason(raw: unknown, expectedShowId: number, requestedSeason: number): SeerrSeasonProjection {
  const value = objectValue(raw);
  if (value.season !== requestedSeason || !Array.isArray(value.episodes)) invalidData();
  const seen = new Set<string>();
  const episodes: SeerrSeasonProjection["episodes"] = [];
  for (const entry of value.episodes) {
    const row = objectValue(entry);
    const season = requiredSeason(row.season);
    const episode = requiredEpisode(row.episode);
    const showId = requiredShowId(row.showId);
    if (season !== requestedSeason || showId !== expectedShowId) invalidData();
    const key = `${showId}:${season}:${episode}`;
    if (seen.has(key)) invalidData();
    seen.add(key);
    const title = row.title === undefined ? undefined : row.title;
    if (title !== undefined && (typeof title !== "string" || isPlaceholderTitle(title))) invalidData();
    const airDate = row.airDate === undefined ? undefined : row.airDate;
    if (airDate !== undefined && (typeof airDate !== "string" || !airDate.trim())) invalidData();
    episodes.push({
      season,
      episode,
      showId,
      ...(title !== undefined ? { title: title as string } : {}),
      ...(airDate !== undefined ? { airDate: airDate as string } : {}),
    });
  }
  return { season: requestedSeason, episodes };
}

function completionEvidence(details: SeerrTvDetails, season: number): { seriesEnded?: boolean; laterSeasonAired?: boolean } {
  const seriesEnded = details.status?.trim().toLowerCase() === "ended";
  const laterSeasonAired =
    details.seasons?.some(
      (entry) =>
        entry.seasonNumber > season && entry.seasonNumber > 0 && entry.airDate !== undefined && Date.parse(entry.airDate) <= Date.now(),
    ) ?? false;
  return { seriesEnded, laterSeasonAired };
}

function publicEpisodes(projection: SeerrSeasonProjection): EpisodeInfo[] {
  return projection.episodes.map((episode) => ({
    season: episode.season,
    episode: episode.episode,
    ...(episode.title !== undefined ? { title: episode.title } : {}),
    ...(episode.airDate !== undefined ? { airDate: episode.airDate } : {}),
  }));
}

/** Compose localized titles and seasons from validated catalogue records. */
export class SeerrLocalization {
  constructor(
    private readonly client: SeerrClient,
    private readonly mapper: SeerrMapper,
    private readonly defaultLanguage = "de-DE",
  ) {}

  private language(options?: SeerrLanguageOptions): string {
    const language = options?.language ?? this.defaultLanguage;
    if (typeof language !== "string" || !language.trim()) invalidSetup();
    return language;
  }

  private candidate(details: SeerrDetails, title: string): MediaCandidate {
    // Keep the first confirmed record's IDs and other identity fields when a fallback supplies a name.
    return { ...seerrDetailsCandidate(details).candidate, title };
  }

  async details(kind: SeerrVideoKind, id: string, options: SeerrLanguageOptions = {}): Promise<MediaCandidate> {
    if (kind !== "movie" && kind !== "series") invalidSetup();
    const language = this.language(options);
    const first = await this.mapper.detailRecord(kind, id, language);
    if (!first) throw new SeerrError("upstream", 404);

    const localized = localizedVideoTitle(first);
    if (localized) return this.candidate(first, localized);
    const original = originalVideoTitle(first);
    if (original) return this.candidate(first, original);

    for (const fallback of seerrFallbackLanguages(language, first.originalLanguage)) {
      const other = await this.mapper.detailRecord(kind, id, fallback);
      if (!other) continue;
      const title = localizedVideoTitle(other) ?? originalVideoTitle(other);
      if (title) return this.candidate(first, title);
    }
    invalidData();
  }

  private async loadSeason(
    seriesId: string,
    showId: number,
    season: number,
    locale: string,
    details: SeerrTvDetails,
  ): Promise<SeerrSeasonProjection | undefined> {
    // Seerr 3.5.2 returns English episode names for de-DE. Use the same short code for the request and its cache key.
    const language = languageGroup(locale);
    const cacheScope: SeerrCacheScope = {
      operation: "season",
      kind: "season",
      id: seriesId,
      season,
      language,
      order: "aired",
    };
    const loaded = await this.client.cached<unknown, SeerrSeasonProjection>(
      cacheScope,
      seasonCacheTtl(completionEvidence(details, season)),
      () =>
        this.client.getJson<unknown>(`/api/v1/tv/${seriesId}/season/${season}`, {
          query: { language },
          project: (raw) => raw,
          allowAbsence: true,
        }),
      (raw) => projectSeerrSeason(raw, showId, season),
    );
    if (loaded === undefined) return undefined;
    return revalidateSeerrSeason(loaded, showId, season);
  }

  private allSeasons(details: SeerrTvDetails): number[] {
    if (!details.seasons) invalidData();
    return [...new Set(details.seasons.map((entry) => entry.seasonNumber))].sort((a, b) => a - b);
  }

  async episodes(seriesId: string, options: SeerrEpisodeOptions = {}): Promise<EpisodeInfo[]> {
    // This check intentionally precedes even the details request: unsupported order never fetches a season.
    if ((options.order ?? "aired") !== "aired") throw new SeerrUnsupportedOrderError();
    const showId = seriesIdNumber(seriesId);
    const requestedSeason = options.season;
    if (requestedSeason !== undefined && (!Number.isSafeInteger(requestedSeason) || requestedSeason < 0)) invalidSetup();
    const language = this.language(options);
    const details = await this.mapper.detailRecord("series", seriesId, language);
    if (!details) throw new SeerrError("upstream", 404);
    if (details.mediaType !== "tv") invalidData();

    const seasonNumbers = requestedSeason === undefined ? this.allSeasons(details) : [requestedSeason];
    const loaded = new Map<number, SeerrSeasonProjection>();
    for (const season of seasonNumbers) {
      const projection = await this.loadSeason(seriesId, showId, season, language, details);
      if (projection) loaded.set(season, projection);
    }

    for (const fallback of seerrFallbackLanguages(language, details.originalLanguage)) {
      const gaps = [...loaded.values()].filter((projection) => projection.episodes.some((episode) => isPlaceholderTitle(episode.title)));
      if (!gaps.length) break;
      for (const current of gaps) {
        const other = await this.loadSeason(seriesId, showId, current.season, fallback, details);
        if (!other) continue;
        const byKey = new Map(other.episodes.map((episode) => [episodeKey(episode), episode]));
        for (const episode of current.episodes) {
          if (!isPlaceholderTitle(episode.title)) continue;
          const translated = byKey.get(episodeKey(episode));
          if (!translated) continue;
          if (translated.title !== undefined && !isPlaceholderTitle(translated.title)) episode.title = translated.title;
          if (episode.airDate === undefined && translated.airDate !== undefined) episode.airDate = translated.airDate;
        }
      }
    }

    const result = [...loaded.values()].flatMap((projection) => publicEpisodes(projection));
    return result.sort((a, b) => a.season - b.season || a.episode - b.episode);
  }
}
