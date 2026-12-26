import type { ExternalIds, MediaCandidate } from "@namarr/core";
import { SEERR_CACHE_TTL_SECONDS, type SeerrCacheScope, type SeerrClient, SeerrError } from "./client.ts";
import type {
  SeerrDetailOptions,
  SeerrDetails,
  SeerrExternalIds,
  SeerrMovieDetails,
  SeerrMovieSearchHit,
  SeerrSearchHit,
  SeerrSearchOptions,
  SeerrSearchPage,
  SeerrSeasonSummary,
  SeerrTvDetails,
  SeerrTvSearchHit,
  SeerrVideoKind,
} from "./types.ts";

const MAX_SEARCH_PAGES = 2;
const MAX_SEARCH_RESULTS = 10;

type SuppliedIds = Partial<Record<"tmdb" | "tvdb" | "imdb", string>>;
type SearchBatch = { hits: SeerrSearchHit[]; complete: boolean };
type DetailProjection = { candidate: MediaCandidate; imdbConflict: boolean };
type IdAssessment = { matchesAll: boolean; conflict: boolean };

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

function requiredId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalidData();
  return value;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") invalidData();
  return value;
}

function localizedTitle(value: unknown): string {
  // Keep the identity when a translation is missing so localization can try another language.
  return optionalString(value) ?? "";
}

function optionalDate(value: unknown): string | undefined {
  return optionalString(value);
}

function optionalOriginalLanguage(value: unknown): string | undefined {
  return optionalString(value);
}

function requiredSeasonNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidData();
  return value;
}

function projectSeasonSummaries(value: unknown): SeerrSeasonSummary[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) invalidData();
  return value.map((entry) => {
    const raw = objectValue(entry);
    const airDate = optionalDate(raw.airDate);
    const episodeCount = optionalCount(raw.episodeCount);
    return {
      seasonNumber: requiredSeasonNumber(raw.seasonNumber),
      ...(episodeCount !== undefined ? { episodeCount } : {}),
      ...(airDate !== undefined ? { airDate } : {}),
    };
  });
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Map only Seerr's own relative poster identifier to Namarr's authenticated local relay. */
export function seerrPosterUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.includes("..")) return undefined;
  // Cached projections already contain the local URL; revalidate it instead of trusting an
  // arbitrary cached external image host on the second mapping pass.
  const local = /^\/api\/seerr-poster\?file=([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(value);
  if (local) return local[1] && local[1].length <= 255 ? value : undefined;
  if (/[%\\?#]/.test(value) || hasControlCharacter(value)) return undefined;
  const match = /^(?:\/imageproxy\/tmdb\/t\/p\/w185\/)?\/?([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(value);
  const basename = match?.[1];
  if (!basename || basename.length > 255) return undefined;
  return `/api/seerr-poster?file=${encodeURIComponent(basename)}`;
}

function optionalVoteAverage(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10) invalidData();
  return value;
}

function optionalCount(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidData();
  return value;
}

function optionalPageCount(value: unknown): number | undefined {
  return optionalCount(value);
}

function optionalImdbId(value: unknown): string | undefined {
  const id = optionalString(value);
  if (id !== undefined && !/^tt[0-9]+$/.test(id)) invalidData();
  return id;
}

function optionalTvdbId(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalidData();
  return value;
}

function projectExternalIds(value: unknown): SeerrExternalIds {
  if (value === undefined || value === null) return {};
  const raw = objectValue(value);
  const imdbId = optionalImdbId(raw.imdbId);
  const tvdbId = optionalTvdbId(raw.tvdbId);
  return {
    ...(imdbId !== undefined ? { imdbId } : {}),
    ...(tvdbId !== undefined ? { tvdbId } : {}),
  };
}

function yearFromDate(date: string | undefined): number | undefined {
  if (!date || !/^\d{4}/.test(date)) return undefined;
  return Number(date.slice(0, 4));
}

function originalTitle(title: string, original: string | undefined): string | undefined {
  return original && original !== title ? original : undefined;
}

function projectMovieSearchHit(value: unknown): SeerrMovieSearchHit {
  const raw = objectValue(value);
  if (raw.mediaType !== "movie" || typeof raw.adult !== "boolean") invalidData();
  const title = localizedTitle(raw.title);
  const original = optionalString(raw.originalTitle);
  const originalLanguage = optionalOriginalLanguage(raw.originalLanguage);
  const releaseDate = optionalDate(raw.releaseDate);
  const voteAverage = optionalVoteAverage(raw.voteAverage);
  const poster = seerrPosterUrl(raw.posterPath) ?? seerrPosterUrl(raw.poster);
  return {
    id: requiredId(raw.id),
    mediaType: "movie",
    title,
    ...(original !== undefined ? { originalTitle: original } : {}),
    ...(originalLanguage !== undefined ? { originalLanguage } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
    adult: raw.adult,
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(poster !== undefined ? { poster } : {}),
  };
}

function projectTvSearchHit(value: unknown): SeerrTvSearchHit {
  const raw = objectValue(value);
  if (raw.mediaType !== "tv") invalidData();
  if (raw.adult !== undefined && typeof raw.adult !== "boolean") invalidData();
  const name = localizedTitle(raw.name);
  const original = optionalString(raw.originalName);
  const originalLanguage = optionalOriginalLanguage(raw.originalLanguage);
  const firstAirDate = optionalDate(raw.firstAirDate);
  const voteAverage = optionalVoteAverage(raw.voteAverage);
  const poster = seerrPosterUrl(raw.posterPath) ?? seerrPosterUrl(raw.poster);
  return {
    id: requiredId(raw.id),
    mediaType: "tv",
    name,
    ...(original !== undefined ? { originalName: original } : {}),
    ...(originalLanguage !== undefined ? { originalLanguage } : {}),
    ...(firstAirDate !== undefined ? { firstAirDate } : {}),
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(raw.adult !== undefined ? { adult: raw.adult } : {}),
    ...(poster !== undefined ? { poster } : {}),
  };
}

function projectSearchPage(raw: unknown, requestedPage: number | undefined, rawResultCount?: number): SeerrSearchPage {
  const value = objectValue(raw);
  if (!Array.isArray(value.results)) invalidData();
  if (requestedPage !== undefined && (!Number.isSafeInteger(requestedPage) || requestedPage < 1)) invalidSetup();
  const rawPage = value.page === undefined ? (requestedPage ?? 1) : value.page;
  if (typeof rawPage !== "number" || !Number.isSafeInteger(rawPage) || rawPage < 1) invalidData();
  if (requestedPage !== undefined && rawPage !== requestedPage) invalidData();
  const count = rawResultCount ?? value.results.length;
  if (!Number.isSafeInteger(count) || count < 0 || count < value.results.length) invalidData();
  const totalPages = optionalPageCount(value.totalPages);
  const totalResults = optionalCount(value.totalResults);
  const results: SeerrSearchHit[] = [];
  for (const entry of value.results) {
    const hit = objectValue(entry);
    if (hit.mediaType === "person" || hit.mediaType === "collection") continue;
    if (hit.mediaType === "movie") results.push(projectMovieSearchHit(hit));
    else if (hit.mediaType === "tv") results.push(projectTvSearchHit(hit));
    else invalidData();
  }
  return {
    page: rawPage,
    rawResultCount: count,
    ...(totalPages !== undefined ? { totalPages } : {}),
    ...(totalResults !== undefined ? { totalResults } : {}),
    results,
  };
}

/** Validate and project one raw search envelope before it can enter the provider cache. */
export function projectSeerrSearchPage(raw: unknown, requestedPage?: number): SeerrSearchPage {
  // Always derive this from the raw array; an upstream field with the same name is not trusted.
  return projectSearchPage(raw, requestedPage);
}

/** Revalidate a cached projection without losing its pre-filter raw row count. */
function revalidateSeerrSearchPage(raw: unknown, requestedPage: number | undefined): SeerrSearchPage {
  const value = objectValue(raw);
  const rawResultCount = value.rawResultCount;
  if (typeof rawResultCount !== "number" || !Number.isSafeInteger(rawResultCount) || rawResultCount < 0) invalidData();
  return projectSearchPage(value, requestedPage, rawResultCount);
}

function projectMovieDetails(value: Record<string, unknown>, id: number): SeerrMovieDetails {
  if (typeof value.adult !== "boolean") invalidData();
  const title = localizedTitle(value.title);
  const original = optionalString(value.originalTitle);
  const originalLanguage = optionalOriginalLanguage(value.originalLanguage);
  const releaseDate = optionalDate(value.releaseDate);
  const voteAverage = optionalVoteAverage(value.voteAverage);
  const poster = seerrPosterUrl(value.posterPath) ?? seerrPosterUrl(value.poster);
  const imdbId = optionalImdbId(value.imdbId);
  return {
    mediaType: "movie",
    id,
    title,
    ...(original !== undefined ? { originalTitle: original } : {}),
    ...(originalLanguage !== undefined ? { originalLanguage } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
    adult: value.adult,
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(imdbId !== undefined ? { imdbId } : {}),
    externalIds: projectExternalIds(value.externalIds),
  };
}

function projectTvDetails(value: Record<string, unknown>, id: number): SeerrTvDetails {
  const name = localizedTitle(value.name);
  const original = optionalString(value.originalName);
  const originalLanguage = optionalOriginalLanguage(value.originalLanguage);
  const firstAirDate = optionalDate(value.firstAirDate);
  const voteAverage = optionalVoteAverage(value.voteAverage);
  const poster = seerrPosterUrl(value.posterPath) ?? seerrPosterUrl(value.poster);
  const numberOfEpisodes = optionalCount(value.numberOfEpisodes);
  const status = optionalString(value.status);
  const seasons = projectSeasonSummaries(value.seasons);
  return {
    mediaType: "tv",
    id,
    name,
    ...(original !== undefined ? { originalName: original } : {}),
    ...(originalLanguage !== undefined ? { originalLanguage } : {}),
    ...(firstAirDate !== undefined ? { firstAirDate } : {}),
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(numberOfEpisodes !== undefined ? { numberOfEpisodes } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(seasons !== undefined ? { seasons } : {}),
    externalIds: projectExternalIds(value.externalIds),
  };
}

/** Validate detail identity and retain only fields needed for candidates and ID confirmation. */
export function projectSeerrDetails(raw: unknown, kind: SeerrVideoKind, expectedId?: number): SeerrDetails {
  const value = objectValue(raw);
  const id = requiredId(value.id);
  if (expectedId !== undefined && id !== expectedId) invalidData();
  const mediaType = kind === "movie" ? "movie" : "tv";
  if (value.mediaType !== undefined && value.mediaType !== mediaType) invalidData();
  return kind === "movie" ? projectMovieDetails(value, id) : projectTvDetails(value, id);
}

function displayTitle(localized: string, original: string | undefined): string {
  if (localized.trim()) return localized;
  return original?.trim() ? original : "";
}

function candidateBase(details: SeerrDetails): MediaCandidate {
  const movie = details.mediaType === "movie";
  const localized = movie ? details.title : details.name;
  const original = movie ? details.originalTitle : details.originalName;
  const title = displayTitle(localized, original);
  const date = movie ? details.releaseDate : details.firstAirDate;
  const year = yearFromDate(date);
  const rating = details.voteAverage;
  return {
    provider: "seerr",
    id: String(details.id),
    kind: movie ? "movie" : "series",
    title,
    ...(originalTitle(title, original) !== undefined ? { originalTitle: originalTitle(title, original) } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(details.poster !== undefined ? { poster: details.poster } : {}),
    ...(!movie && details.numberOfEpisodes !== undefined ? { episodeCount: details.numberOfEpisodes } : {}),
  };
}

function confirmedImdbId(details: SeerrDetails): { id?: string; conflict: boolean } {
  if (details.mediaType !== "movie") {
    return { id: details.externalIds.imdbId, conflict: false };
  }
  const external = details.externalIds.imdbId;
  const topLevel = details.imdbId;
  const conflict = external !== undefined && topLevel !== undefined && external !== topLevel;
  return { id: conflict ? undefined : (external ?? topLevel), conflict };
}

/** Map a validated detail record without ever returning its user/request envelope. */
export function seerrDetailsCandidate(details: SeerrDetails): DetailProjection {
  const imdb = confirmedImdbId(details);
  const candidate = candidateBase(details);
  const ids: ExternalIds = { tmdb: String(details.id) };
  if (imdb.id !== undefined) ids.imdb = imdb.id;
  if (details.externalIds.tvdbId !== undefined) ids.tvdb = String(details.externalIds.tvdbId);
  return { candidate: { ...candidate, ids }, imdbConflict: imdb.conflict };
}

/** Search hits deliberately have no ids object until the detail route confirms them. */
export function seerrSearchCandidate(hit: SeerrSearchHit): MediaCandidate {
  const movie = hit.mediaType === "movie";
  const localized = movie ? hit.title : hit.name;
  const original = movie ? hit.originalTitle : hit.originalName;
  const title = displayTitle(localized, original);
  const date = movie ? hit.releaseDate : hit.firstAirDate;
  const year = yearFromDate(date);
  return {
    provider: "seerr",
    id: String(hit.id),
    kind: movie ? "movie" : "series",
    title,
    ...(originalTitle(title, original) !== undefined ? { originalTitle: originalTitle(title, original) } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(hit.voteAverage !== undefined ? { rating: hit.voteAverage } : {}),
    ...(hit.poster !== undefined ? { poster: hit.poster } : {}),
  };
}

function decimalId(value: string): number | undefined {
  if (!/^[1-9][0-9]*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function suppliedIds(ids: ExternalIds): SuppliedIds | undefined {
  if (!isPlainRecord(ids)) return undefined;
  const result: SuppliedIds = {};
  for (const key of ["tmdb", "tvdb", "imdb"] as const) {
    const value = ids[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return undefined;
    if (key === "imdb") {
      if (!/^(?:tt|nm)[0-9]+$/.test(value)) return undefined;
    } else if (decimalId(value) === undefined) return undefined;
    result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

function assessDetails(details: SeerrDetails, supplied: SuppliedIds): IdAssessment {
  const imdb = confirmedImdbId(details);
  let conflict = imdb.conflict;
  let matchesAll = !conflict;
  for (const key of ["tmdb", "tvdb", "imdb"] as const) {
    const expected = supplied[key];
    if (expected === undefined) continue;
    const actual = key === "tmdb" ? String(details.id) : key === "tvdb" ? details.externalIds.tvdbId?.toString() : imdb.id;
    if (actual === undefined) {
      matchesAll = false;
    } else if (actual !== expected) {
      conflict = true;
      matchesAll = false;
    }
  }
  return { matchesAll, conflict };
}

/** Map catalogue records before applying language and episode fallbacks. */
export class SeerrMapper {
  constructor(readonly client: SeerrClient) {}

  async search(kind: SeerrVideoKind, query: string, options: SeerrSearchOptions = {}): Promise<MediaCandidate[]> {
    const batch = await this.searchHits(kind, query, options.language);
    return batch.hits.map(seerrSearchCandidate).filter((candidate) => candidate.title.trim().length > 0);
  }

  /** Keep missing translations visible to the title fallback. */
  async detailRecord(kind: SeerrVideoKind, id: string, language?: string): Promise<SeerrDetails | undefined> {
    const expectedId = decimalId(id);
    if (expectedId === undefined) invalidSetup();
    return this.loadDetails(kind, id, expectedId, language);
  }

  async details(kind: SeerrVideoKind, id: string, options: SeerrDetailOptions = {}): Promise<MediaCandidate> {
    const details = await this.detailRecord(kind, id, options.language);
    if (!details) throw new SeerrError("upstream", 404);
    const candidate = seerrDetailsCandidate(details).candidate;
    if (!candidate.title.trim()) invalidData();
    return candidate;
  }

  async findById(kind: SeerrVideoKind, ids: ExternalIds, options: SeerrDetailOptions = {}): Promise<MediaCandidate | undefined> {
    const supplied = suppliedIds(ids);
    if (!supplied) return undefined;

    if (supplied.tmdb !== undefined) {
      const expectedId = decimalId(supplied.tmdb);
      if (expectedId === undefined) return undefined;
      const details = await this.loadDetails(kind, supplied.tmdb, expectedId, options.language);
      if (!details) return undefined;
      const assessment = assessDetails(details, supplied);
      if (assessment.conflict || !assessment.matchesAll) return undefined;
      return seerrDetailsCandidate(details).candidate;
    }

    const foreign: ["tvdb" | "imdb", string][] = [];
    for (const key of ["tvdb", "imdb"] as const) {
      const id = supplied[key];
      if (id !== undefined) foreign.push([key, id]);
    }
    if (!foreign.length) return undefined;

    const confirmed = new Map<string, MediaCandidate>();
    let conflict = false;
    for (const [source, id] of foreign) {
      const batch = await this.searchHits(kind, `${source}:${id}`, options.language, true);
      // A truncated or otherwise incomplete ID search cannot prove uniqueness.
      if (!batch.complete) return undefined;
      for (const hit of batch.hits) {
        const details = await this.loadDetails(kind, String(hit.id), hit.id, options.language);
        if (!details) continue;
        const assessment = assessDetails(details, supplied);
        if (assessment.conflict) {
          conflict = true;
          continue;
        }
        if (!assessment.matchesAll) continue;
        const key = `${details.mediaType}:${details.id}`;
        confirmed.set(key, seerrDetailsCandidate(details).candidate);
      }
    }
    if (conflict || confirmed.size !== 1) return undefined;
    return [...confirmed.values()][0];
  }

  private async loadSearchPage(kind: SeerrVideoKind, query: string, page: number, language: string | undefined): Promise<SeerrSearchPage> {
    const cacheScope: SeerrCacheScope = { operation: "search", kind, query, page, language };
    const loaded = await this.client.cached<unknown, SeerrSearchPage>(
      cacheScope,
      SEERR_CACHE_TTL_SECONDS.search,
      () =>
        this.client.getJson<unknown>("/api/v1/search", {
          query: { query, page, language },
          project: (raw) => raw,
        }),
      (raw) => projectSeerrSearchPage(raw, page),
    );
    if (loaded === undefined) invalidData();
    // Revalidate cache hits as well as newly projected loads without recomputing the raw count.
    return revalidateSeerrSearchPage(loaded, page);
  }

  private async searchHits(
    kind: SeerrVideoKind,
    query: string,
    language: string | undefined,
    includeNameless = false,
  ): Promise<SearchBatch> {
    if (typeof query !== "string" || !query) invalidSetup();
    const mediaType = kind === "movie" ? "movie" : "tv";
    const hits: SeerrSearchHit[] = [];
    const seen = new Set<string>();
    let complete = false;

    for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
      const result = await this.loadSearchPage(kind, query, page, language);
      for (const hit of result.results) {
        if (hit.mediaType !== mediaType || hit.adult === true) continue;
        const localized = hit.mediaType === "movie" ? hit.title : hit.name;
        const original = hit.mediaType === "movie" ? hit.originalTitle : hit.originalName;
        if (!includeNameless && !displayTitle(localized, original).trim()) continue;
        const key = `${hit.mediaType}:${hit.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (hits.length < MAX_SEARCH_RESULTS) hits.push(hit);
      }
      const lastPage =
        result.totalPages === undefined ? result.rawResultCount === 0 || page >= MAX_SEARCH_PAGES : page >= result.totalPages;
      if (hits.length >= MAX_SEARCH_RESULTS || lastPage || page >= MAX_SEARCH_PAGES) {
        // Reaching the cap without a fully retrieved, uncapped result set is not proof of uniqueness.
        // With no totalPages metadata, a nonempty raw second page still leaves later pages unknown.
        const completePage = result.totalPages === undefined ? result.rawResultCount === 0 : lastPage;
        complete = completePage && seen.size <= MAX_SEARCH_RESULTS && hits.length === seen.size;
        break;
      }
    }
    return { hits, complete };
  }

  private async loadDetails(
    kind: SeerrVideoKind,
    id: string,
    expectedId: number,
    language: string | undefined,
  ): Promise<SeerrDetails | undefined> {
    const path = kind === "movie" ? `/api/v1/movie/${id}` : `/api/v1/tv/${id}`;
    const cacheScope: SeerrCacheScope = { operation: "details", kind, id, language };
    const loaded = await this.client.cached<unknown, SeerrDetails>(
      cacheScope,
      SEERR_CACHE_TTL_SECONDS.details,
      () =>
        this.client.getJson<unknown>(path, {
          query: { language },
          project: (raw) => raw,
          // All detail callers share the same absence semantics; public details turns absence into an error.
          allowAbsence: true,
        }),
      (raw) => projectSeerrDetails(raw, kind, expectedId),
    );
    if (loaded === undefined) return undefined;
    return projectSeerrDetails(loaded, kind, expectedId);
  }
}

export function searchSeerr(
  client: SeerrClient,
  kind: SeerrVideoKind,
  query: string,
  options: SeerrSearchOptions = {},
): Promise<MediaCandidate[]> {
  return new SeerrMapper(client).search(kind, query, options);
}

export function detailsSeerr(
  client: SeerrClient,
  kind: SeerrVideoKind,
  id: string,
  options: SeerrDetailOptions = {},
): Promise<MediaCandidate> {
  return new SeerrMapper(client).details(kind, id, options);
}

export function findSeerrById(
  client: SeerrClient,
  kind: SeerrVideoKind,
  ids: ExternalIds,
  options: SeerrDetailOptions = {},
): Promise<MediaCandidate | undefined> {
  return new SeerrMapper(client).findById(kind, ids, options);
}
