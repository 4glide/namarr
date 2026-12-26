import { type SeerrClient, SeerrError } from "@namarr/providers";
import { createFileRoute } from "@tanstack/react-router";
import { isAuthenticated } from "~/server/auth.server";
import { type Runtime, runtime } from "~/server/runtime.server";

export const SEERR_POSTER_MAX_BYTES = 2 * 1024 * 1024;
const POSTER_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const TMDB_POSTER_BASE = "https://image.tmdb.org/t/p/w185/";
const DISABLED_CACHE_MESSAGE = "Image caching is disabled.";
const POSTER_FALLBACK_TIMEOUT_MS = 10_000;

/** The route accepts one identifier, never a path, URL, host or query supplied by a caller. */
export function validSeerrPosterBasename(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && !value.includes("..") && POSTER_BASENAME.test(value);
}

function refusal(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function detectedType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  return undefined;
}

/** A second bound at the HTTP boundary also protects callers with a synthetic/client test double. */
async function boundedImageBody(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > SEERR_POSTER_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new SeerrError("invalid-data", 413);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > SEERR_POSTER_MAX_BYTES) throw new SeerrError("invalid-data", 413);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > SEERR_POSTER_MAX_BYTES) {
        await reader.cancel();
        throw new SeerrError("invalid-data", 413);
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Preserve the validation error rather than a second stream error.
    }
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function upstreamFailure(error: unknown): Response {
  const status =
    error instanceof SeerrError
      ? error.status
      : typeof error === "object" && error !== null && "status" in error
        ? error.status
        : undefined;
  if (status === 413) return refusal(413, "Image too large");
  return refusal(502, "Seerr image unavailable");
}

function isDisabledCachePayload(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length === 1 && entries[0]?.[0] === "message" && entries[0][1] === DISABLED_CACHE_MESSAGE;
}

async function isDisabledCacheResponse(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  try {
    return isDisabledCachePayload(await response.clone().json());
  } catch {
    return false;
  }
}

/** Apply the same redirect, status, MIME, signature and byte boundaries to either upstream. */
async function validatedImageResponse(response: Response, expectedUpstream: string): Promise<Response> {
  if ((response.url && response.url !== expectedUpstream) || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    return refusal(502, "Seerr image unavailable");
  }
  if (response.status === 404) return refusal(404, "Seerr image unavailable");
  if (response.status !== 200) return refusal(502, "Seerr image unavailable");

  const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!mime || !IMAGE_TYPES.has(mime)) return refusal(502, "Seerr image unavailable");
  let bytes: Uint8Array;
  try {
    bytes = await boundedImageBody(response);
  } catch (error) {
    return upstreamFailure(error);
  }
  // The declared type and the actual bytes must agree; never serve an unsupported or spoofed body.
  if (detectedType(bytes) !== mime) return refusal(502, "Seerr image unavailable");
  return new Response(bytes.buffer as ArrayBuffer, {
    status: 200,
    headers: {
      "content-type": mime,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Authenticated, fixed-destination image relay used by the file route and isolated tests. */
export async function relaySeerrPoster(request: Request, rt: Runtime): Promise<Response> {
  let authenticated = false;
  try {
    authenticated = isAuthenticated(rt, request.headers);
  } catch {
    authenticated = false;
  }
  if (!authenticated) return refusal(401, "Unauthorized");

  const parameters = new URL(request.url).searchParams;
  const file = parameters.get("file");
  if (parameters.getAll("file").length !== 1 || [...parameters.keys()].some((name) => name !== "file") || !validSeerrPosterBasename(file))
    return refusal(400, "Invalid poster identifier");
  const client: SeerrClient | undefined = rt.seerrClient;
  if (!client || (rt.seerrStatus && !rt.seerrStatus.available)) return refusal(404, "Seerr image unavailable");

  let response: Response;
  try {
    // routeFor() marks imageproxy requests public, so the configured client never adds X-Api-Key.
    response = await client.request(`/imageproxy/tmdb/t/p/w185/${file}`, { maxBytes: SEERR_POSTER_MAX_BYTES });
  } catch (error) {
    return upstreamFailure(error);
  }
  const expectedUpstream = `${client.baseUrl}/imageproxy/tmdb/t/p/w185/${file}`;
  if (response.status === 404 && (await isDisabledCacheResponse(response))) {
    await response.body?.cancel().catch(() => {});
    const tmdbUpstream = `${TMDB_POSTER_BASE}${file}`;
    let fallback: Response;
    try {
      fallback = await fetch(tmdbUpstream, {
        headers: { accept: "image/*" },
        redirect: "manual",
        signal: AbortSignal.timeout(POSTER_FALLBACK_TIMEOUT_MS),
      });
    } catch (error) {
      return upstreamFailure(error);
    }
    return validatedImageResponse(fallback, tmdbUpstream);
  }
  return validatedImageResponse(response, expectedUpstream);
}

export const Route = createFileRoute("/api/seerr-poster")({
  server: {
    handlers: {
      GET: ({ request }) => relaySeerrPoster(request, runtime()),
    },
  },
});
