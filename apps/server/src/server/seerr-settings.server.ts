import { msg } from "@namarr/core/i18n";
import { type Settings, setSettings } from "@namarr/db";
import type { Runtime } from "./runtime.server.ts";
import { normalizeSeerrDestination, normalizeSeerrHeaderValue, readSavedSeerrToken, storeSavedSeerrToken } from "./seerr.server.ts";

export function seerrSettings(rt: Runtime, s: Settings) {
  const seerrToken = readSavedSeerrToken(rt.env.configDir);
  const seerrUrl = s.seerrUrl && rt.seerrDestinationSafe(s.seerrUrl, seerrToken) ? s.seerrUrl : undefined;
  const statusDestination =
    rt.seerrStatus?.destination && rt.seerrDestinationSafe(rt.seerrStatus.destination, seerrToken) ? rt.seerrStatus.destination : undefined;
  return {
    seerrUrl,
    hasSeerrToken: Boolean(seerrToken),
    seerrUrlOverride: rt.seerrUrlOverride,
    seerrTokenOverride: rt.seerrTokenOverride,
    // Only the safe availability projection crosses the browser boundary. The raw startup
    // guidance stays on the server; the UI renders its category in the viewer's language.
    seerr: rt.seerrStatus
      ? {
          configured: rt.seerrStatus.configured,
          available: rt.seerrStatus.available,
          state: rt.seerrStatus.state,
          ...(statusDestination !== undefined ? { destination: statusDestination } : {}),
          transport: rt.seerrStatus.transport,
          ...(rt.seerrStatus.diagnostic ? { diagnostic: { category: rt.seerrStatus.diagnostic.category } } : {}),
        }
      : { configured: false, available: false, state: "unconfigured" as const, transport: "none" as const },
  };
}

/** The editable token is never part of the database patch. */
export function saveWithSeerr(rt: Runtime, stored: Settings, patch: Partial<Settings>, data: { seerrUrl?: string; seerrToken?: string }) {
  let seerrUrl: string | undefined;
  if (data.seerrUrl !== undefined) {
    const value = data.seerrUrl.trim();
    if (value) {
      try {
        seerrUrl = normalizeSeerrDestination(value);
      } catch {
        throw new Error(msg("settings_error_seerrDestination"));
      }
    }
  }
  let seerrToken: string | undefined;
  if (data.seerrToken !== undefined && data.seerrToken !== "" && data.seerrToken !== "-") {
    try {
      seerrToken = normalizeSeerrHeaderValue(data.seerrToken);
    } catch {
      throw new Error(msg("settings_error_seerrToken"));
    }
  }
  const effectiveSeerrUrl = data.seerrUrl === undefined ? stored.seerrUrl : seerrUrl;
  if (effectiveSeerrUrl && !rt.seerrDestinationSafe(effectiveSeerrUrl, readSavedSeerrToken(rt.env.configDir), seerrToken)) {
    throw new Error(msg("settings_error_seerrDestination"));
  }
  // A failed token write must also roll back changes to the destination and provider.
  rt.db.transaction((tx) => {
    setSettings(tx, { ...patch, seerrUrl: effectiveSeerrUrl });
    try {
      if (data.seerrToken === "-") storeSavedSeerrToken(rt.env.configDir, undefined);
      else if (seerrToken !== undefined) storeSavedSeerrToken(rt.env.configDir, seerrToken);
    } catch {
      throw new Error(msg("settings_error_seerrWrite"));
    }
  });
  if ((effectiveSeerrUrl !== stored.seerrUrl && !rt.seerrUrlOverride) || (data.seerrToken && !rt.seerrTokenOverride)) {
    rt.reloadSeerr();
  }
}
