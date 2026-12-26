import { type Db, getSettings } from "@namarr/db";
import { type ProviderCache, SeerrClient, SeerrProvider } from "@namarr/providers";
import {
  resolveSeerrStartup,
  type SeerrServerClientOptions,
  type SeerrStartupResult,
  savedSeerrTokenPath,
  seerrClientOptions,
  seerrDestinationGuard,
} from "./seerr.server.ts";

// Read only committed settings. Keep the guard, probe, poster and provider on the same credentials.
export function loadSeerr(db: Db, configDir: string, cache: ProviderCache) {
  const setup = resolveSeerrStartup(process.env, {
    saved: { destination: getSettings(db).seerrUrl, tokenFile: savedSeerrTokenPath(configDir) },
  });
  const options = seerrClientOptions(setup);
  return {
    seerrStatus: setup.status,
    seerrDestinationSafe: seerrDestinationGuard(setup),
    seerrClient: options ? new SeerrClient({ ...options, cache }) : undefined,
  };
}

export type SeerrFactoryInput = (() => SeerrClient | undefined) | SeerrStartupResult | SeerrServerClientOptions;

function seerrOptions(input: SeerrStartupResult | SeerrServerClientOptions | undefined): SeerrServerClientOptions | undefined {
  if (!input) return undefined;
  return "baseUrl" in input ? input : seerrClientOptions(input);
}

export function seerrProviders(cache: ProviderCache, seerr?: SeerrFactoryInput, fetch?: typeof globalThis.fetch) {
  const config = typeof seerr === "function" ? undefined : seerrOptions(seerr);
  let sharedSeerrClient = config ? new SeerrClient({ ...config, cache, fetch }) : undefined;
  const languages = new Map<string, SeerrProvider>();

  return (language: string) => {
    // A rotated key can keep the same URL. Discard only the old client's language wrappers.
    const current = typeof seerr === "function" ? seerr() : sharedSeerrClient;
    if (current !== sharedSeerrClient) {
      sharedSeerrClient = current;
      languages.clear();
    }
    if (!current) return undefined;
    let provider = languages.get(language);
    if (!provider) {
      provider = new SeerrProvider(current, { language });
      languages.set(language, provider);
    }
    return provider;
  };
}
