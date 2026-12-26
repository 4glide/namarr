/** The small, versioned Seerr response subset retained by Namarr. */
export type SeerrVideoKind = "movie" | "series";

export type SeerrExternalIds = {
  imdbId?: string;
  tvdbId?: number;
};

export type SeerrMovieSearchHit = {
  id: number;
  mediaType: "movie";
  /** Empty when Seerr has no translation; the original title can still identify the hit. */
  title: string;
  originalTitle?: string;
  originalLanguage?: string;
  releaseDate?: string;
  adult: boolean;
  voteAverage?: number;
  /** Local authenticated proxy URL; never an upstream image host. */
  poster?: string;
};

export type SeerrTvSearchHit = {
  id: number;
  mediaType: "tv";
  /** Empty when Seerr has no translation; the original name can still identify the hit. */
  name: string;
  originalName?: string;
  originalLanguage?: string;
  firstAirDate?: string;
  voteAverage?: number;
  adult?: boolean;
  /** Local authenticated proxy URL; never an upstream image host. */
  poster?: string;
};

/** People, collections, request records and other upstream fields are not projected. */
export type SeerrSearchHit = SeerrMovieSearchHit | SeerrTvSearchHit;

export type SeerrSearchPage = {
  page: number;
  /** Raw upstream row count, retained before people/collections are projected away. */
  rawResultCount: number;
  totalPages?: number;
  totalResults?: number;
  results: SeerrSearchHit[];
};

export type SeerrMovieDetails = {
  mediaType: "movie";
  id: number;
  /** Empty lets localization try the original language before English. */
  title: string;
  originalTitle?: string;
  originalLanguage?: string;
  releaseDate?: string;
  adult: boolean;
  voteAverage?: number;
  /** Local authenticated proxy URL; never an upstream image host. */
  poster?: string;
  /** Kept internally so conflicting IMDb fields can never receive exact ID confidence. */
  imdbId?: string;
  externalIds: SeerrExternalIds;
};

export type SeerrSeasonSummary = {
  seasonNumber: number;
  episodeCount?: number;
  airDate?: string;
};

export type SeerrTvDetails = {
  mediaType: "tv";
  id: number;
  /** Empty lets localization try the original language before English. */
  name: string;
  originalName?: string;
  originalLanguage?: string;
  firstAirDate?: string;
  voteAverage?: number;
  /** Local authenticated proxy URL; never an upstream image host. */
  poster?: string;
  numberOfEpisodes?: number;
  /** Only completion evidence and season enumeration are retained. */
  status?: string;
  seasons?: SeerrSeasonSummary[];
  externalIds: SeerrExternalIds;
};

export type SeerrDetails = SeerrMovieDetails | SeerrTvDetails;

export type SeerrSearchOptions = {
  /** Accepted for MetadataProvider compatibility; deliberately not sent as a Seerr filter. */
  year?: number;
  language?: string;
};

export type SeerrDetailOptions = {
  language?: string;
};

/** The upstream season envelope is not trusted for identity; its seasonNumber may be stale. */
export type SeerrSeasonResponse = {
  seasonNumber?: number;
  episodes: SeerrEpisodeRow[];
};

export type SeerrEpisodeRow = {
  showId?: number | null;
  seasonNumber: number;
  episodeNumber: number;
  name?: string | null;
  airDate?: string | null;
};

/** A credential-free, revalidatable projection stored by the season cache. */
export type SeerrSeasonProjection = {
  season: number;
  episodes: {
    season: number;
    episode: number;
    /** Retained internally so cached rows cannot change series identity. */
    showId: number;
    title?: string;
    airDate?: string;
  }[];
};
