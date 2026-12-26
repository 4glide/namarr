import { msg } from "@namarr/core/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryCache } from "../src/cache.ts";
import { ProviderHttp, retryAfterMs } from "../src/http.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ProviderHttp", () => {
  it("merkt sich auch, dass etwas fehlt (404), nur kürzer", async () => {
    const cache = new MemoryCache();
    const set = vi.spyOn(cache, "set");
    const http = new ProviderHttp("tvdb", { cache, minTime: 0 });
    const load = vi.fn(async () => undefined);
    expect(await http.cached("/series/1/translations/deu", 7 * 24 * 3600, load)).toBeUndefined();
    expect(await http.cached("/series/1/translations/deu", 7 * 24 * 3600, load)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith("tvdb", "/series/1/translations/deu", expect.anything(), 3600);
    // Real values as before.
    const found = vi.fn(async () => ({ name: "Dark" }));
    expect(await http.cached("/series/2", 60, found)).toEqual({ name: "Dark" });
    expect(await http.cached("/series/2", 60, found)).toEqual({ name: "Dark" });
    expect(found).toHaveBeenCalledTimes(1);
  });

  it("wartet vor der fünften Anfrage auf einen freien Platz und hält die Startabstände ein", async () => {
    const starts: number[] = [];
    const releases: Array<() => void> = [];
    let active = 0;
    let maximum = 0;
    const fetchImpl = (async () => {
      starts.push(Date.now());
      active++;
      maximum = Math.max(maximum, active);
      return new Promise<Response>((resolve) => {
        releases.push(() => {
          active--;
          resolve(new Response("ok"));
        });
      });
    }) as unknown as typeof fetch;
    const http = new ProviderHttp("test", { minTime: 20, fetch: fetchImpl });
    const requests = Array.from({ length: 5 }, () => http.request("/"));
    await vi.waitFor(() => expect(starts).toHaveLength(4));
    expect(releases).toHaveLength(4);
    expect(starts).toHaveLength(4);
    for (const release of releases.splice(0)) release();
    await vi.waitFor(() => expect(starts).toHaveLength(5));
    releases.shift()!();
    const responses = await Promise.all(requests);
    expect(responses).toHaveLength(5);
    expect(starts).toHaveLength(5);
    expect(maximum).toBe(4);
    expect(starts.every((start, index) => index === 0 || start - starts[index - 1]! >= 15)).toBe(true);
  });

  it("liefert bei anhaltender Begrenzung nach drei Wartezeiten von höchstens zehn Sekunden die vierte Antwort", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const fetchImpl = vi.fn(async () => {
      starts.push(Date.now());
      return new Response(null, { status: 429, headers: { "retry-after": "30" } });
    });
    const http = new ProviderHttp("test", { minTime: 0, fetch: fetchImpl as unknown as typeof fetch });
    const pending = http.request("/");
    await vi.runAllTimersAsync();
    const response = await pending;
    expect(response.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(starts).toHaveLength(4);
    expect(starts.slice(1).every((start, index) => start - starts[index]! === 10_000)).toBe(true);
  });

  it("wiederholt eine mit 401 abgelehnte Anfrage nicht", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 401 }));
    const http = new ProviderHttp("test", { minTime: 0, fetch: fetchImpl as unknown as typeof fetch });
    const response = await http.request("/");
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("lässt einen fehlenden Treffer nach einer Stunde verfallen und behält gefundene Werte", async () => {
    let now = 0;
    const cache = new MemoryCache(() => now);
    const http = new ProviderHttp("test", { cache, minTime: 0 });
    const defined = vi.fn(async () => ({ name: "Dark" }));
    const missing = vi.fn(async () => undefined);
    await http.cached("defined", 7 * 24 * 3600, defined);
    await http.cached("missing", 7 * 24 * 3600, missing);
    now = 3600 * 1000 + 1;
    expect(await http.cached("defined", 7 * 24 * 3600, defined)).toEqual({ name: "Dark" });
    expect(await http.cached("missing", 7 * 24 * 3600, missing)).toBeUndefined();
    expect(defined).toHaveBeenCalledTimes(1);
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it("speichert fehlgeschlagene Abfragen nicht und versucht es beim nächsten Mal erneut", async () => {
    const http = new ProviderHttp("test", { minTime: 0 });
    const load = vi.fn().mockRejectedValueOnce(new Error("synthetic failure")).mockResolvedValueOnce({ name: "Dark" });
    await expect(http.cached("key", 60, load)).rejects.toThrow("synthetic failure");
    await expect(http.cached("key", 60, load)).resolves.toEqual({ name: "Dark" });
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("Anfragen, die nicht gleich klappen", () => {
  /** Answers one after the other; an Error is a lost connection. */
  function http(answers: (Response | Error)[], options: Record<string, unknown> = {}) {
    const fetch = vi.fn(async () => {
      const next = answers.shift() ?? new Response("ok");
      if (next instanceof Error) throw next;
      return next;
    });
    return {
      fetch,
      http: new ProviderHttp("tmdb", { minTime: 0, retryDelayMs: 1, fetch: fetch as unknown as typeof globalThis.fetch, ...options }),
    };
  }

  it("dieselbe Anfrage gleichzeitig geht einmal hinaus; ein Fehler wird nicht gemerkt", async () => {
    const { http: h } = http([]);
    const load = vi.fn(async () => "x");
    expect(await Promise.all([1, 2, 3].map(() => h.cached("k", 60, load)))).toEqual(["x", "x", "x"]);
    expect(load).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => Promise.reject(new Error("weg")));
    await expect(Promise.all([h.cached("f", 60, failing), h.cached("f", 60, failing)])).rejects.toThrow("weg");
    expect(await h.cached("f", 60, load)).toBe("x");
  });

  it("Serverfehler und abgerissene Verbindung werden wiederholt, höchstens zweimal", async () => {
    const flaky = http([new Response("", { status: 502 }), new Error("ECONNRESET")]);
    expect((await flaky.http.request("http://x/")).status).toBe(200);
    expect(flaky.fetch).toHaveBeenCalledTimes(3);

    const down = http([502, 502, 502, 502].map((status) => new Response("", { status })));
    expect((await down.http.request("http://x/")).status).toBe(502);
    expect(down.fetch).toHaveBeenCalledTimes(3);

    const gone = http([1, 2, 3].map(() => Object.assign(new Error("fetch http://x/?api_key=k"), { code: "ECONNRESET" })));
    await expect(gone.http.request("http://x/")).rejects.toThrow("ECONNRESET");
  });

  it("404 ist eine Antwort und wird nicht wiederholt", async () => {
    const { http: h, fetch } = http([new Response("", { status: 404 })]);
    expect((await h.request("http://x/")).status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("eine Quelle, die schweigt, hält den Job nicht auf", async () => {
    const silent = vi.fn(
      (_: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    const { http: h } = http([], { fetch: silent, timeoutMs: 20 });
    await expect(h.request("http://x/")).rejects.toThrow(msg("providers_timeout", { source: msg("providers_tmdb"), seconds: 0 }));
    expect(silent).toHaveBeenCalledTimes(1);
  });

  it("eine Antwort, die mittendrin abreißt, wird neu geholt", async () => {
    const broken = new Response(new ReadableStream({ start: (c) => c.error(new Error("ECONNRESET")) }));
    const { http: h } = http([broken, new Response("ganz")]);
    expect(await (await h.request("http://x/")).text()).toBe("ganz");
  });

  it("retry-after als Sekunden oder als Datum", () => {
    const now = Date.parse("Fri, 25 Dec 2026 12:00:00 GMT");
    expect(retryAfterMs("3", now)).toBe(3000);
    expect(retryAfterMs("0", now)).toBe(0);
    expect(retryAfterMs("Fri, 25 Dec 2026 12:00:05 GMT", now)).toBe(5000);
    expect(retryAfterMs("Fri, 25 Dec 2026 11:00:00 GMT", now)).toBe(0);
    expect(retryAfterMs("bald", now)).toBe(1000);
    expect(retryAfterMs(null, now)).toBe(1000);
  });
});
