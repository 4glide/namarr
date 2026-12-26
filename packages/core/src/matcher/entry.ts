import type { MediaCandidate, Parsed } from "../types.ts";

/** AniDB and co.: the entry is the season, so S02E05 is episode 5 of whatever entry was chosen. */
export function entryParsed(candidate: MediaCandidate, parsed: Parsed): Parsed {
  const season = parsed.season;
  return candidate.seasonsAsEntries && season !== undefined && season > 1 ? { ...parsed, season: 1 } : parsed;
}
