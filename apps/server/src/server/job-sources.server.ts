import { type MediaCandidate, type MetadataProvider, msg, parseTemplate } from "@namarr/core";
import { type Db, getSettings, type JobConfig, type JobItem, type Settings } from "@namarr/db";
import { JobError } from "./job-common.server.ts";
import { resolveEffectiveSources } from "./providers.server.ts";

/**
 * Whether a Seerr-related source change makes an old proposal unsafe. Other provider-to-provider
 * changes retain the existing behavior; legacy non-Seerr jobs do the same.
 */
export function sourceNeedsRematch(
  config: Pick<JobConfig, "provider" | "sourceSnapshot"> & Partial<Pick<JobConfig, "mode" | "media">>,
  settings: Settings,
  kind: "movie" | "series",
  storedProvider?: string,
): boolean {
  // Rule-only and music jobs never use video metadata. In particular, an old legacy job has no
  // snapshot and must remain usable when Seerr is selected or unavailable.
  if (config.mode === "rules" || config.media === "music") return false;
  // Use the same resolver as construction: an explicit series choice remains authoritative,
  // while an unset choice follows the current setting.
  const current = resolveEffectiveSources(settings, { series: config.provider })[kind];
  const previous = config.sourceSnapshot?.[kind];
  const seerrInvolved = current === "seerr" || previous === "seerr" || storedProvider === "seerr";
  // Preserve the historical behavior for provider-to-provider changes that do not involve Seerr.
  if (!seerrInvolved) return false;
  if (previous) {
    if (previous !== current) return true;
    // A stored candidate from another catalogue must never be enriched or approved through the
    // current route, even when both catalogues use the same numeric ID.
    return storedProvider !== undefined && storedProvider !== current;
  }
  // Legacy jobs have no snapshot. Non-Seerr jobs retain their old behavior; once Seerr is
  // involved, the old source cannot be established safely, so require a fresh match.
  if (storedProvider !== undefined && storedProvider !== current) return true;
  return current === "seerr" || storedProvider === "seerr";
}

export const REMATCH_REQUIRED = msg("jobs_error_rematchSource");

type VideoKind = "movie" | "series";

/** A numeric ID is meaningful only in the catalogue that supplied it. */
export function assertSources(config: JobConfig, settings: Settings, items: JobItem[]) {
  if (config.mode === "rules" || config.media === "music") return;
  for (const item of items) {
    const best = item.matchJson?.best;
    const parsed = item.parsedJson?.kind.value;
    const kind = parsed === "episode" ? "series" : parsed === "movie" ? "movie" : best?.kind;
    if (kind && kind !== "album" && sourceNeedsRematch(config, settings, kind)) throw new JobError(REMATCH_REQUIRED);
    if (best && best.kind !== "album" && sourceNeedsRematch(config, settings, best.kind, best.provider))
      throw new JobError(REMATCH_REQUIRED);
  }
}

/** Check before each request and after each await, including the gap between search and season lookup. */
export function guardProvider(db: Db, config: JobConfig, provider: MetadataProvider): MetadataProvider {
  if (config.media === "music") return provider;
  const check = (kind: VideoKind, candidates: MediaCandidate[] = []) => {
    const settings = getSettings(db);
    if (
      sourceNeedsRematch(config, settings, kind) ||
      candidates.some((c) => c.kind !== kind || sourceNeedsRematch(config, settings, kind, c.provider))
    ) {
      throw new JobError(REMATCH_REQUIRED);
    }
  };
  const search = async (kind: VideoKind, run: () => Promise<MediaCandidate[]>) => {
    check(kind);
    const matches = await run();
    check(kind, matches);
    return matches;
  };
  return {
    name: provider.name,
    music: provider.music,
    nameFor: provider.nameFor?.bind(provider),
    onAnswer: provider.onAnswer?.bind(provider),
    searchMovie: (...args) => search("movie", () => provider.searchMovie(...args)),
    searchSeries: (...args) => search("series", () => provider.searchSeries(...args)),
    async episodes(...args) {
      check("series");
      const rows = await provider.episodes(...args);
      check("series");
      return rows;
    },
    async details(kind, id, options) {
      check(kind);
      const best = await provider.details(kind, id, options);
      check(kind, [best]);
      return best;
    },
    findById:
      provider.findById &&
      (async (kind, ids, options) => {
        check(kind);
        const best = await provider.findById!(kind, ids, options);
        check(kind, best ? [best] : []);
        return best;
      }),
  };
}

/** Only unconditional ID tokens require an answer. Conditional blocks may be omitted. */
export function missingSeerrId(config: JobConfig, best?: MediaCandidate): boolean {
  if (best?.provider !== "seerr" || best.kind === "album" || config.mode === "rules") return false;
  const template = best.kind === "movie" ? config.template?.movie : config.template?.episode;
  return (
    !!template &&
    parseTemplate(template).some(
      (node) => node.type === "token" && (node.name === "imdb" || node.name === "tmdb" || node.name === "tvdb") && !best.ids?.[node.name],
    )
  );
}

export function assertRequiredIds(config: JobConfig, items: JobItem[]) {
  for (const item of items) {
    if (!item.excluded && !item.overrideTarget && missingSeerrId(config, item.matchJson?.best))
      throw new JobError(msg("jobs_error_requiredId"));
  }
}
