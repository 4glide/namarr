import type { EpisodeInfo, ExternalIds, MediaCandidate, MetadataProvider } from "@namarr/core";
import type { SeerrClient } from "./client.ts";
import { type SeerrEpisodeOptions, type SeerrLanguageOptions, SeerrLocalization } from "./localization.ts";
import { SeerrMapper } from "./mapping.ts";
import type { SeerrVideoKind } from "./types.ts";

export type SeerrProviderOptions = { language?: string };

/** The same client schedules searches, episode lookups, connection tests and posters. */
export class SeerrProvider implements MetadataProvider {
  readonly name = "seerr";
  readonly onAnswer: SeerrClient["onAnswer"];
  private readonly mapper: SeerrMapper;
  private readonly localization: SeerrLocalization;
  private readonly defaultLanguage: string;

  constructor(client: SeerrClient, options: SeerrProviderOptions = {}) {
    this.onAnswer = client.onAnswer;
    this.defaultLanguage = options.language ?? "de-DE";
    this.mapper = new SeerrMapper(client);
    this.localization = new SeerrLocalization(client, this.mapper, this.defaultLanguage);
  }

  private language(options?: SeerrLanguageOptions): string {
    return options?.language ?? this.defaultLanguage;
  }

  toJSON(): { name: "seerr" } {
    return { name: this.name };
  }

  searchMovie(query: string, opts?: { year?: number; language?: string }): Promise<MediaCandidate[]> {
    return this.mapper.search("movie", query, { ...opts, language: this.language(opts) });
  }

  searchSeries(query: string, opts?: { year?: number; language?: string }): Promise<MediaCandidate[]> {
    return this.mapper.search("series", query, { ...opts, language: this.language(opts) });
  }

  details(kind: SeerrVideoKind, id: string, opts?: SeerrLanguageOptions): Promise<MediaCandidate> {
    return this.localization.details(kind, id, { ...opts, language: this.language(opts) });
  }

  async findById(kind: SeerrVideoKind, ids: ExternalIds, opts?: SeerrLanguageOptions): Promise<MediaCandidate | undefined> {
    const language = this.language(opts);
    const found = await this.mapper.findById(kind, ids, { language });
    if (!found || found.title.trim()) return found;
    return this.localization.details(kind, found.id, { language });
  }

  episodes(seriesId: string, opts?: SeerrEpisodeOptions): Promise<EpisodeInfo[]> {
    return this.localization.episodes(seriesId, { ...opts, language: this.language(opts) });
  }
}
