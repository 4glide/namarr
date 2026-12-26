import * as fs from "node:fs";
import * as path from "node:path";
import {
  seerrContainsKey as containsApiKey,
  destinationContainsCredential as destinationHasCredential,
  isInternalDestinationHost,
  seerrKeyFree as isValueKeyFree,
  seerrWellFormed as isWellFormedUnicode,
  normalizeSeerrKey,
  parseDestination,
} from "@namarr/providers";

export type SeerrTransport = "none" | "https" | "internal-http";
export type SeerrSetupCategory = "destination" | "credentials";

export type SeerrPublicStatus = {
  /** Whether a destination setting was present, even when it is unusable. */
  configured: boolean;
  /** A complete, valid destination and key are available for constructing a client. */
  available: boolean;
  state: "unconfigured" | "configured" | "invalid";
  /** Normalized origin and fixed base path; never a key, key path, query or fragment. */
  destination?: string;
  basePath?: string;
  transport: SeerrTransport;
  diagnostic?: { category: SeerrSetupCategory; guidance: string };
};

export type ParsedSeerrDestination = {
  url: string;
  basePath: string;
  transport: Exclude<SeerrTransport, "none">;
  hostname: string;
};

export type SeerrServerClientOptions = {
  baseUrl: string;
  /** The callback keeps the key in this server object's private closure. */
  protectedHeaders: () => Headers;
};

const DESTINATION_GUIDANCE =
  "Set the Seerr IP/URL in Settings or NAMARR_SEERR_URL to an HTTPS origin with an optional fixed base path; internal HTTP is only for a trusted Docker or LAN destination.";
const FILE_KEY_GUIDANCE =
  "Set the Seerr API token in Settings or NAMARR_SEERR_API_KEY_FILE to a readable, non-empty key file, or remove that setting to use NAMARR_SEERR_API_KEY. Restart namarr after changing the selected source.";
const DIRECT_KEY_GUIDANCE =
  "Set the Seerr API token in Settings or NAMARR_SEERR_API_KEY/NAMARR_SEERR_API_KEY_FILE, then save the settings.";
function destinationContainsCredential(destination: ParsedSeerrDestination, keys: (string | undefined)[]): boolean {
  return (
    destinationHasCredential(destination.url, keys, containsApiKey) ||
    destinationHasCredential(destination.basePath, keys, containsApiKey) ||
    destinationHasCredential(destination.hostname, keys, containsApiKey)
  );
}

export class SeerrConfigurationError extends Error {
  constructor(readonly category: SeerrSetupCategory) {
    super(category === "destination" ? DESTINATION_GUIDANCE : FILE_KEY_GUIDANCE);
    this.name = "SeerrConfigurationError";
  }
}

function invalidDestination(): never {
  throw new SeerrConfigurationError("destination");
}

function invalidCredentials(): never {
  throw new SeerrConfigurationError("credentials");
}

/** Cleartext is limited to the shared explicit internal Docker/LAN destination policy. */
export function isInternalSeerrHost(hostname: string): boolean {
  return isInternalDestinationHost(hostname);
}

/**
 * Parse the one server-owned destination. The raw path is checked before URL normalization so a
 * traversal cannot be silently cleaned into a different fixed base.
 */
export function parseSeerrDestination(input: string): ParsedSeerrDestination {
  const destination = parseDestination(input);
  if (!destination) invalidDestination();
  return {
    url: destination.url,
    basePath: destination.basePath,
    transport: destination.transport,
    hostname: destination.hostname,
  };
}

function destinationMatches(destination: ParsedSeerrDestination): boolean {
  try {
    const parsed = parseSeerrDestination(destination.url);
    return (
      parsed.url === destination.url &&
      parsed.basePath === destination.basePath &&
      parsed.hostname === destination.hostname &&
      parsed.transport === destination.transport
    );
  } catch {
    return false;
  }
}

export function normalizeSeerrDestination(input: string): string {
  return parseSeerrDestination(input).url;
}

/** Check a saved or candidate destination against every selected credential representation. */
export function isSeerrDestinationCredentialFree(input: string, keys: (string | undefined)[]): boolean {
  try {
    return !destinationContainsCredential(parseSeerrDestination(input), keys);
  } catch {
    return false;
  }
}

/** Keep the active key in the closure even if the corresponding file is rotated. */
export function seerrDestinationGuard(startup: SeerrStartupResult, env: Record<string, string | undefined> = process.env) {
  const active = startup.config?.protectedHeaders().get("X-Api-Key") ?? undefined;
  const file = env.NAMARR_SEERR_API_KEY_FILE;
  return (url: string, ...editable: (string | undefined)[]) => {
    const keys = new Set([active, env.NAMARR_SEERR_API_KEY, file ? readToken(file) : undefined, ...editable]);
    return isSeerrDestinationCredentialFree(url, [...keys]);
  };
}

/** Validate one HTTP header value without retaining the original input or a file name. */
export function normalizeSeerrHeaderValue(raw: string): string {
  try {
    return normalizeSeerrKey(raw);
  } catch {
    invalidCredentials();
  }
}

/** A dedicated server-owned file keeps the editable token out of SQLite and public settings. */
export function savedSeerrTokenPath(configDir: string): string {
  return path.join(configDir, ".seerr-token");
}

export function readSavedSeerrToken(configDir: string): string | undefined {
  return readToken(savedSeerrTokenPath(configDir));
}

function readToken(file: string): string | undefined {
  try {
    return normalizeSeerrHeaderValue(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function storeSavedSeerrToken(configDir: string, token: string | undefined): void {
  const file = savedSeerrTokenPath(configDir);
  if (token === undefined) {
    fs.rmSync(file, { force: true });
    return;
  }
  const value = normalizeSeerrHeaderValue(token);
  fs.mkdirSync(configDir, { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, value);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Server-only runtime configuration. JSON serialization deliberately emits only the public view. */
export class SeerrServerConfig {
  readonly destination: string;
  readonly basePath: string;
  readonly hostname: string;
  readonly transport: Exclude<SeerrTransport, "none">;
  #apiKey: string;

  constructor(destination: ParsedSeerrDestination, apiKey: string) {
    if (
      destination === null ||
      typeof destination !== "object" ||
      typeof destination.url !== "string" ||
      typeof destination.basePath !== "string" ||
      typeof destination.hostname !== "string" ||
      (destination.transport !== "https" && destination.transport !== "internal-http") ||
      !isWellFormedUnicode(destination.url) ||
      !isWellFormedUnicode(destination.basePath) ||
      !isWellFormedUnicode(destination.hostname)
    )
      invalidDestination();
    if (typeof apiKey !== "string") invalidCredentials();
    this.destination = destination.url;
    this.basePath = destination.basePath;
    this.hostname = destination.hostname;
    this.transport = destination.transport;
    this.#apiKey = apiKey;
  }

  #destinationKeyFree(): boolean {
    if (
      typeof this.destination !== "string" ||
      typeof this.basePath !== "string" ||
      typeof this.#apiKey !== "string" ||
      !isWellFormedUnicode(this.destination) ||
      !isWellFormedUnicode(this.basePath) ||
      !isWellFormedUnicode(this.#apiKey)
    )
      return false;
    if (
      containsApiKey(this.destination, this.#apiKey) ||
      containsApiKey(this.basePath, this.#apiKey) ||
      containsApiKey(this.hostname, this.#apiKey)
    )
      return false;
    if (!destinationMatches({ url: this.destination, basePath: this.basePath, hostname: this.hostname, transport: this.transport }))
      return false;
    if (
      destinationHasCredential(this.destination, [this.#apiKey], containsApiKey) ||
      destinationHasCredential(this.basePath, [this.#apiKey], containsApiKey) ||
      destinationHasCredential(this.hostname, [this.#apiKey], containsApiKey)
    )
      return false;
    return isValueKeyFree({ destination: this.destination, basePath: this.basePath, transport: this.transport }, this.#apiKey);
  }

  protectedHeaders(): Headers {
    return new Headers({ "X-Api-Key": this.#apiKey });
  }

  /** Structural options for the provider client; no raw key is placed in this object. */
  clientOptions(): SeerrServerClientOptions | undefined {
    if (!this.publicProjection().available) return undefined;
    return { baseUrl: this.destination, protectedHeaders: () => this.protectedHeaders() };
  }

  publicProjection(): SeerrPublicStatus {
    if (!this.#destinationKeyFree()) return unavailableStatus(true, "destination");
    const projection: SeerrPublicStatus = {
      configured: true,
      available: true,
      state: "configured",
      destination: this.destination,
      basePath: this.basePath,
      transport: this.transport,
    };
    if (!isValueKeyFree(projection, this.#apiKey)) return unavailableStatus(true, "destination");
    return projection;
  }

  toJSON(): SeerrPublicStatus {
    return this.publicProjection();
  }
}

export type SeerrStartupResult = {
  config?: SeerrServerConfig;
  status: SeerrPublicStatus;
};

export type SeerrStartupIO = {
  readFile?: (path: string) => string;
  /** Saved UI values are used only when the corresponding environment source is absent. */
  saved?: { destination?: string; tokenFile?: string };
};

function unavailableStatus(configured: boolean, category: SeerrSetupCategory, destination?: ParsedSeerrDestination): SeerrPublicStatus {
  return {
    configured,
    available: false,
    state: configured ? "invalid" : "unconfigured",
    ...(destination
      ? { destination: destination.url, basePath: destination.basePath, transport: destination.transport }
      : { transport: "none" as const }),
    diagnostic: {
      category,
      guidance: category === "destination" ? DESTINATION_GUIDANCE : FILE_KEY_GUIDANCE,
    },
  };
}

function credentialFailureStatus(fileConfigured: boolean): SeerrPublicStatus {
  // Invalid selected credentials must not expose even a potentially credential-bearing destination.
  const status = unavailableStatus(true, "credentials");
  status.diagnostic = { category: "credentials", guidance: fileConfigured ? FILE_KEY_GUIDANCE : DIRECT_KEY_GUIDANCE };
  return status;
}

/**
 * Resolve configuration synchronously at startup and after settings changes. This function performs no fetch;
 * the caller must invoke it after the normal privilege drop. Invalid selected settings disable only
 * Seerr and never fall back from a configured file to the direct variable.
 */
export function resolveSeerrStartup(env: Record<string, string | undefined> = process.env, io: SeerrStartupIO = {}): SeerrStartupResult {
  const rawUrl = Object.hasOwn(env, "NAMARR_SEERR_URL") ? env.NAMARR_SEERR_URL : io.saved?.destination;
  if (rawUrl === undefined || rawUrl === "") {
    return {
      status: {
        configured: false,
        available: false,
        state: "unconfigured",
        transport: "none",
        diagnostic: { category: "destination", guidance: DESTINATION_GUIDANCE },
      },
    };
  }

  const readFile = io.readFile ?? ((path: string) => fs.readFileSync(path, "utf8"));
  const fileConfigured = Object.hasOwn(env, "NAMARR_SEERR_API_KEY_FILE");
  const directConfigured = Object.hasOwn(env, "NAMARR_SEERR_API_KEY");
  let rawKey: string;
  if (fileConfigured) {
    const file = env.NAMARR_SEERR_API_KEY_FILE;
    if (!file) return { status: credentialFailureStatus(true) };
    try {
      rawKey = readFile(file);
    } catch {
      return { status: credentialFailureStatus(true) };
    }
  } else if (directConfigured) {
    rawKey = env.NAMARR_SEERR_API_KEY ?? "";
  } else if (io.saved?.tokenFile) {
    try {
      rawKey = readFile(io.saved.tokenFile);
    } catch {
      return { status: credentialFailureStatus(false) };
    }
  } else {
    rawKey = "";
  }

  let apiKey: string;
  try {
    apiKey = normalizeSeerrHeaderValue(rawKey);
  } catch {
    return { status: credentialFailureStatus(fileConfigured) };
  }
  // Check the raw URL with the selected key before parsing or normalizing it.
  if ([apiKey, env.NAMARR_SEERR_API_KEY].some((key) => key !== undefined && key !== "" && containsApiKey(rawUrl, key))) {
    return { status: unavailableStatus(true, "destination") };
  }

  let destination: ParsedSeerrDestination;
  try {
    destination = parseSeerrDestination(rawUrl);
  } catch {
    return { status: unavailableStatus(true, "destination") };
  }
  if (destinationContainsCredential(destination, [apiKey, env.NAMARR_SEERR_API_KEY])) {
    return { status: unavailableStatus(true, "destination") };
  }
  try {
    const config = new SeerrServerConfig(destination, apiKey);
    const status = config.publicProjection();
    if (!status.available) return { status };
    return { config, status };
  } catch {
    return { status: unavailableStatus(true, "destination") };
  }
}

/** A factory can use this to refuse construction and all cache access when setup is invalid. */
export function seerrClientOptions(startup: SeerrStartupResult): SeerrServerClientOptions | undefined {
  return startup.config?.clientOptions();
}
