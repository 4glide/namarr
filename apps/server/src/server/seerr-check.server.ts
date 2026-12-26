import { msg } from "@namarr/core/i18n";
import { projectSeerrSearchPage, SEERR_ERRORS, type SeerrClient, SeerrError, type SeerrErrorCategory } from "@namarr/providers";
import { isAuthenticated } from "~/server/auth.server";
import type { Runtime } from "~/server/runtime.server";

export const SEERR_PROBE_QUERY = "namarr";
export const SEERR_PROBE_LANGUAGE = "en";

export type SeerrCheckStage = "setup" | "status" | "version" | "search";
export type SeerrCheckResult = { ok: true; version: string } | { ok: false; stage: SeerrCheckStage; reason: string };

const SEERR_VERSION = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Keep the probe aligned with the version covered by the provider fixtures. */
export function isSupportedSeerrVersion(version: string): boolean {
  // Later, prerelease and build-suffixed versions have no approved compatibility evidence.
  return version === "3.5.2";
}

function seerrVersionSyntax(version: string): boolean {
  return SEERR_VERSION.test(version);
}

function failure(stage: SeerrCheckStage, reason: string): SeerrCheckResult {
  return { ok: false, stage, reason };
}

function errorCategory(error: unknown): SeerrErrorCategory {
  // The runtime and the UI bundle may carry different copies of SeerrError.
  if (typeof error === "object" && error !== null && "category" in error) {
    const category = error.category;
    if (typeof category === "string" && Object.hasOwn(SEERR_ERRORS, category)) return category as SeerrErrorCategory;
  }
  return "network";
}

function stageFailure(stage: "status" | "search", error: unknown): SeerrCheckResult {
  const category = errorCategory(error);
  if (category === "setup") return failure("setup", msg("seerr_test_setup"));
  const detail = SEERR_ERRORS[category];
  return failure(stage, stage === "search" ? msg("seerr_test_search", { detail }) : msg("seerr_test_status", { detail }));
}

/**
 * Probe only the already configured client. Both calls deliberately use getJson/status rather
 * than cached(): a warm provider cache is not evidence of current access and is never populated.
 */
export async function probeSeerr(rt: Pick<Runtime, "seerrClient" | "seerrStatus">): Promise<SeerrCheckResult> {
  const client: SeerrClient | undefined = rt.seerrClient;
  if (!client || (rt.seerrStatus && !rt.seerrStatus.available)) return failure("setup", msg("seerr_test_setup"));

  let status: Awaited<ReturnType<SeerrClient["status"]>>;
  try {
    status = await client.status();
  } catch (error) {
    return stageFailure("status", error);
  }
  if (!seerrVersionSyntax(status.version)) return stageFailure("status", new SeerrError("invalid-data"));
  if (!isSupportedSeerrVersion(status.version)) return failure("version", msg("seerr_test_version"));

  try {
    // A fixed query is intentional: no browser-supplied destination, query, language or page can
    // influence this diagnostic. projectSeerrSearchPage validates even a valid empty result set.
    await client.getJson("/api/v1/search", {
      query: { query: SEERR_PROBE_QUERY, page: 1, language: SEERR_PROBE_LANGUAGE },
      project: (raw) => projectSeerrSearchPage(raw, 1),
    });
  } catch (error) {
    return stageFailure("search", error);
  }
  return { ok: true, version: status.version };
}

/** The request boundary is checked again here as well as in authed, so a missing session cannot
 * accidentally turn into an outbound diagnostic request. */
export async function testSeerrRequest(rt: Runtime, headers: Headers): Promise<SeerrCheckResult> {
  let authenticated = false;
  try {
    authenticated = isAuthenticated(rt, headers);
  } catch {
    authenticated = false;
  }
  if (!authenticated) throw new Error(msg("auth_error_notSignedIn"));
  try {
    return await probeSeerr(rt);
  } catch {
    // Do not serialize an upstream exception, response body, header or destination.
    return stageFailure("status", new SeerrError("upstream"));
  }
}
