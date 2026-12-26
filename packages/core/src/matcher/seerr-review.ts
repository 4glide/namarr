import { msg } from "../i18n.ts";
import type { EpisodeInfo, MediaCandidate, Parsed } from "../types.ts";
import { entryParsed } from "./entry.ts";
import type { MatchResult } from "./index.ts";

export const MISSING_EPISODE_TITLE = msg("matcher_reason_missingTitle");
export const AMBIGUOUS_EPISODE_DATE = msg("matcher_reason_ambiguousDate");

/** The same generic-title rule used by the video providers, kept here to avoid a core→provider dependency. */
export function usableEpisodeTitle(title: string | undefined): boolean {
  if (!title?.trim()) return false;
  const value = title.trim();
  return !(
    /^(episode|folge|épisode|episodio|epizod|aflevering|afl\.?|odcinek|avsnitt|jakso|capítulo|エピソード|第)\s*\d+\s*(話)?$/i.test(value) ||
    /^\d+$/.test(value)
  );
}

/**
 * Seerr can return an identity with incomplete localization or numbering. This assessment is
 * deliberately independent of confidence and learned decisions; callers persist its reasons with
 * the match so a later preview cannot silently make the item ready.
 */
export function seerrReviewReasons(
  parsed: Parsed,
  best: MediaCandidate | undefined,
  episodes: EpisodeInfo[],
  all: EpisodeInfo[],
  seasonOffset = 0,
): string[] {
  if (best?.provider !== "seerr" || best.kind !== "series") return [];
  const reasons: string[] = [];
  const add = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const requested = entryParsed(best, parsed);
  if (requested.date) {
    const dated = all.filter((episode) => episode.airDate === requested.date);
    if (dated.length !== 1) add(AMBIGUOUS_EPISODE_DATE);
    if (episodes.length !== dated.length || dated.length === 0)
      add(episodes.length || dated.length ? msg("matcher_reason_episodeNotFound") : msg("matcher_reason_noEpisode"));
  } else if (requested.absolute !== undefined && requested.season === undefined) {
    // Counting through regular seasons is only an estimate. An explicit, unique provider absolute
    // number is usable; missing or duplicate absolute identities are not safe to automate.
    const explicit = all.filter((episode) => episode.absolute === requested.absolute);
    if (explicit.length !== 1) add(msg("matcher_reason_absoluteNumber"));
    if (episodes.length !== 1 || (explicit.length === 1 && episodes[0]?.absolute !== requested.absolute))
      add(episodes.length ? msg("matcher_reason_episodeNotFound") : msg("matcher_reason_noEpisode"));
  } else {
    const season = (requested.season ?? 1) + seasonOffset;
    if (!requested.episodes.length && !episodes.length) add(msg("matcher_reason_noEpisode"));
    for (const number of requested.episodes) {
      const matching = all.filter((episode) => episode.season === season && episode.episode === number);
      const resolved = episodes.filter((episode) => episode.season === season && episode.episode === number);
      // A missing part, or duplicate provider rows, must not be hidden by a confidence score.
      if (matching.length !== 1 || resolved.length !== 1) add(msg("matcher_reason_episodeNotFound"));
    }
  }
  // A provider row identity must be unique even when another requested field (date or absolute
  // number) happens to select just one of the rows. This is a hold, not a reason to pick the first
  // duplicate and silently discard the conflicting metadata.
  for (const episode of episodes) {
    const identities = all.filter((candidate) => candidate.season === episode.season && candidate.episode === episode.episode);
    if (identities.length !== 1) add(msg("matcher_reason_episodeNotFound"));
  }
  for (const episode of episodes) if (!usableEpisodeTitle(episode.title)) add(MISSING_EPISODE_TITLE);
  return reasons;
}

/** Attach the persisted review flag and remove generic titles without changing episode identity. */
export function applySeerrReview(match: MatchResult, parsed: Parsed, all: EpisodeInfo[], seasonOffset = 0): MatchResult {
  if (match.best?.provider !== "seerr" || match.best.kind !== "series") return match;
  const reasons = seerrReviewReasons(parsed, match.best, match.episodes, all, seasonOffset);
  return {
    ...match,
    episodes: match.episodes.map((episode) => (usableEpisodeTitle(episode.title) ? episode : { ...episode, title: undefined })),
    review: reasons.length > 0,
    reasons: [...match.reasons, ...reasons.filter((reason) => !match.reasons.includes(reason))],
  };
}
