import { Database } from "bun:sqlite";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";

const SERVER_DIR = path.resolve(import.meta.dir, "..");
const NAMARR_TOKEN = "W6-G6-E2E-NAMARR-TOKEN-91c2";
const SEERR_KEY = "W6-G6-E2E-SYNTHETIC-SEERR-KEY-7f3a91";
const G6_PRIVATE = "W6-G6-E2E-PRIVATE-RESPONSE-52bc80";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

type RecordedRequest = { path: string; query: string; key?: string };

let temporary: string | undefined;
let roots: string | undefined;
let namarr: ChildProcess | undefined;
let stub: Server | undefined;
let baseURL = "";
let seerrURL = "";
let imageEnabled = true;
let cacheDisabled = false;
let failNextSeveranceSearch = false;
let requests: RecordedRequest[] = [];
let namarrLog = "";
let tmdbLog = "";

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No synthetic port");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function startStub(): Promise<void> {
  const privateFields = () => ({ privateMarker: G6_PRIVATE, apiKey: SEERR_KEY, user: { private: G6_PRIVATE } });
  const localized = (language: string | null, german: string, english: string) =>
    language?.toLowerCase().startsWith("de") ? german : english;
  const movieHit = (language: string | null) => ({
    id: 438631,
    mediaType: "movie",
    adult: false,
    title: localized(language, "Dune Deutsch", "Dune"),
    originalTitle: "Dune",
    originalLanguage: "en",
    releaseDate: "2021-09-15",
    voteAverage: 8.2,
    posterPath: "/poster.png",
    ...privateFields(),
  });
  const tvHit = (id: number, language: string | null) => ({
    id,
    mediaType: "tv",
    adult: false,
    name: localized(
      language,
      id === 42 ? "Severance Deutsch" : "Severance Extended Deutsch",
      id === 42 ? "Severance English" : "Severance Extended English",
    ),
    originalName: id === 42 ? "Severance" : "Severance Extended",
    originalLanguage: "en",
    firstAirDate: "2022-02-17",
    posterPath: `/tv-${id}.png`,
    ...privateFields(),
  });
  const movieDetails = (language: string | null) => ({
    ...movieHit(language),
    imdbId: "tt1656684",
    externalIds: { imdbId: "tt1656684" },
  });
  const tvDetails = (id: number, language: string | null) => ({
    ...tvHit(id, language),
    numberOfEpisodes: id === 42 ? 2 : 3,
    numberOfSeasons: 1,
    seasons: [
      { seasonNumber: 0, episodeCount: 1 },
      { seasonNumber: 2, episodeCount: id === 42 ? 2 : 3 },
    ],
    status: "Ended",
    externalIds: { imdbId: `tt${id}`, tvdbId: 420 + id },
  });
  const seasonRows = (id: number, season: number, language: string | null) => {
    if (season === 0) {
      return [
        {
          id: id * 100,
          showId: id,
          seasonNumber: 0,
          episodeNumber: 1,
          name: localized(language, "Sonderfolge auf Deutsch", "Special episode"),
          airDate: "2022-02-17",
          ...privateFields(),
        },
      ];
    }
    if (season !== 2) return [];
    const titles = id === 42 ? ["Eins auf Deutsch", "Zwei auf Deutsch"] : ["Eins auf Deutsch", "Zwei auf Deutsch", "Drei auf Deutsch"];
    const english = ["Episode One", "Episode Two", "Episode Three"];
    return titles.map((title, index) => ({
      id: id * 100 + index + 1,
      showId: id,
      seasonNumber: 2,
      episodeNumber: index + 1,
      name: localized(language, title, english[index]!),
      airDate: `2022-03-${String(index + 1).padStart(2, "0")}`,
      ...privateFields(),
    }));
  };

  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const language = url.searchParams.get("language");
    requests.push({ path: url.pathname, query: url.search, key: req.headers["x-api-key"] as string | undefined });
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/base/api/v1/status") {
      res.end(JSON.stringify({ version: "3.5.2", commitTag: "synthetic-w6" }));
      return;
    }
    if (url.pathname === "/base/api/v1/search") {
      const query = url.searchParams.get("query")?.toLowerCase() ?? "";
      if (query.includes("severance") && failNextSeveranceSearch) {
        failNextSeveranceSearch = false;
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "synthetic permanent Seerr outage" }));
        return;
      }
      const results =
        query === "namarr" ? [] : query.includes("severance") ? [tvHit(42, language), tvHit(43, language)] : [movieHit(language)];
      res.end(JSON.stringify({ page: 1, totalPages: 1, totalResults: results.length, results }));
      return;
    }
    if (url.pathname === "/base/api/v1/movie/438631") {
      res.end(JSON.stringify(movieDetails(language)));
      return;
    }
    const tv = /^\/base\/api\/v1\/tv\/(42|43)$/.exec(url.pathname);
    if (tv) {
      res.end(JSON.stringify(tvDetails(Number(tv[1]), language)));
      return;
    }
    const season = /^\/base\/api\/v1\/tv\/(42|43)\/season\/(0|2)$/.exec(url.pathname);
    if (season) {
      const id = Number(season[1]);
      const seasonNumber = Number(season[2]);
      res.end(JSON.stringify({ id: id * 1000 + seasonNumber, showId: id, seasonNumber, episodes: seasonRows(id, seasonNumber, language) }));
      return;
    }
    if (/^\/base\/imageproxy\/tmdb\/t\/p\/w185\/(poster|tv-42|tv-43)\.png$/.test(url.pathname)) {
      if (cacheDisabled) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Image caching is disabled." }));
      } else if (!imageEnabled) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "synthetic disabled image cache" }));
      } else {
        res.setHeader("content-type", "image/png");
        res.end(PNG);
      }
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => stub!.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("No synthetic Seerr port");
  seerrURL = `http://127.0.0.1:${address.port}/base`;
}

function writeTmdbMock(): string {
  const mock = path.join(temporary!, "tmdb-fetch.mock.js");
  fs.writeFileSync(
    mock,
    `import { appendFileSync } from "node:fs";
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith("https://image.tmdb.org/")) {
    const log = process.env.NAMARR_TEST_TMDB_LOG;
    if (log) {
      const headers = new Headers(init?.headers);
      appendFileSync(log, JSON.stringify({ url, apiKey: headers.get("x-api-key"), authorization: headers.get("authorization"), redirect: init?.redirect ?? null }) + "\\n");
    }
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
  }
  return originalFetch(input, init);
};
`,
  );
  return mock;
}

async function startNamarr(withOverrides = true): Promise<void> {
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "namarr-w5-e2e-"));
  roots = path.join(temporary, "data");
  const downloads = path.join(roots, "downloads");
  const isolatedHome = path.join(temporary, "home");
  const isolatedTmp = path.join(temporary, "tmp");
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(isolatedTmp, { recursive: true });
  fs.writeFileSync(path.join(downloads, "Dune.2021.1080p.mkv"), "synthetic movie");
  const port = await freePort();
  baseURL = `http://127.0.0.1:${port}`;
  tmdbLog = path.join(temporary, "tmdb-requests.jsonl");
  fs.writeFileSync(tmdbLog, "");
  const tmdbMock = writeTmdbMock();
  namarr = spawn(process.execPath, ["run", "--preload", tmdbMock, "server.ts"], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: isolatedHome,
      TMPDIR: isolatedTmp,
      NAMARR_HOST: "127.0.0.1",
      NAMARR_PORT: String(port),
      NAMARR_CONFIG_DIR: path.join(temporary, "config"),
      NAMARR_ROOTS: roots,
      NAMARR_TOKEN: NAMARR_TOKEN,
      ...(withOverrides ? { NAMARR_SEERR_URL: seerrURL, NAMARR_SEERR_API_KEY: SEERR_KEY } : {}),
      NAMARR_LOG_LEVEL: "warn",
      NAMARR_TEST_TMDB_LOG: tmdbLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  namarr.stdout?.on("data", (chunk) => {
    namarrLog += String(chunk);
  });
  namarr.stderr?.on("data", (chunk) => {
    namarrLog += String(chunk);
  });
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (namarr.exitCode !== null) throw new Error(`Namarr exited during startup: ${namarrLog}`);
    try {
      const response = await fetch(`${baseURL}/api/health`);
      if (response.ok) return;
    } catch {
      // The disposable process may still be starting.
    }
    if (Date.now() > deadline) throw new Error(`Namarr did not become healthy: ${namarrLog}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function openPage(browser: Browser, locale = "de-DE"): Promise<{ context: import("@playwright/test").BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL,
    locale,
    extraHTTPHeaders: { authorization: `Bearer ${NAMARR_TOKEN}` },
  });
  return { context, page: await context.newPage() };
}

/** Put a synthetic legacy Seerr+DVD configuration into the disposable job row for the Add files regression. */
function setJobConfiguration(jobPath: string, provider: string, order: string): void {
  const jobId = Number(new URL(jobPath).searchParams.get("job"));
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    database
      .query(
        "UPDATE jobs SET config_json = json_set(config_json, '$.provider', ?, '$.order', ?, '$.sourceSnapshot.series', ?) WHERE id = ?",
      )
      .run(provider, order, provider, jobId);
  } finally {
    database.close();
  }
}

type StoredItem = {
  id: number;
  source_path: string;
  target_path: string | null;
  state: string;
  approved: number;
  match_json: string | null;
};

function storedItems(jobPath: string): StoredItem[] {
  const jobId = Number(new URL(jobPath).searchParams.get("job"));
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    return database
      .query("SELECT id, source_path, target_path, state, approved, match_json FROM job_items WHERE job_id = ? ORDER BY id")
      .all(jobId) as StoredItem[];
  } finally {
    database.close();
  }
}

function storedDatabaseText(): string {
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    const tables = ["settings", "jobs", "job_items", "operations", "provider_cache", "watch_folders", "match_overrides"];
    return JSON.stringify(tables.map((table) => ({ table, rows: database.query(`SELECT * FROM ${table}`).all() })));
  } finally {
    database.close();
  }
}

function storedJob(jobPath: string): { status: string; error: string | null } {
  const jobId = Number(new URL(jobPath).searchParams.get("job"));
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    return database.query("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as { status: string; error: string | null };
  } finally {
    database.close();
  }
}

function storedOperations(jobPath: string): unknown[] {
  const jobId = Number(new URL(jobPath).searchParams.get("job"));
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    return database.query("SELECT id FROM operations WHERE job_id = ?").all(jobId);
  } finally {
    database.close();
  }
}

function clearProviderCache(): void {
  const database = new Database(path.join(temporary!, "config", "namarr.sqlite"));
  try {
    database.run("DELETE FROM provider_cache");
  } finally {
    database.close();
  }
}

async function stopNamarr(): Promise<void> {
  if (!namarr || namarr.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => namarr!.once("exit", () => resolve()));
  namarr.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (namarr.exitCode === null) namarr.kill("SIGKILL");
}

test.beforeAll(async () => {
  await startStub();
  await startNamarr();
});

test.afterAll(async () => {
  await stopNamarr();
  if (stub) await new Promise<void>((resolve) => stub!.close(() => resolve()));
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
});

test.beforeEach(() => {
  imageEnabled = true;
  cacheDisabled = false;
  failNextSeveranceSearch = false;
  requests = [];
  if (tmdbLog) fs.writeFileSync(tmdbLog, "");
});

test("Seerr: Bei einem Schreibfehler bleiben die bisherige Adresse und Serienquelle erhalten", async ({ browser }) => {
  const { context, page } = await openPage(browser);
  const config = path.join(temporary!, "config");
  const tokenPath = path.join(config, ".seerr-token");
  // A directory blocks atomic replacement even when tests run as root.
  fs.mkdirSync(tokenPath);
  try {
    await page.goto("/settings");
    const series = page.getByLabel("Serien von");
    await expect(series).toHaveValue("tmdb");
    await series.selectOption("seerr");
    await page.getByLabel("Seerr-IP/URL").fill("https://changed.example.test");
    await page.getByLabel("Seerr-API-Token").fill("synthetic-rotation-key");
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Seerr-Token konnte nicht gespeichert werden" })).toBeVisible();
    await page.reload();
    await expect(series).toHaveValue("tmdb");
    await expect(page.getByLabel("Seerr-IP/URL")).toHaveValue(seerrURL);
    expect(storedDatabaseText()).not.toContain("changed.example.test");
    expect(fs.readdirSync(config).filter((file) => file.startsWith(".seerr-token."))).toEqual([]);
  } finally {
    fs.rmdirSync(tokenPath);
    await context.close();
  }
});

test("Seerr: HTTP-Warnung und Verbindungstest per Tastatur auf Deutsch und Englisch", async ({ browser }) => {
  const { context, page } = await openPage(browser);
  try {
    await page.goto("/settings");
    const panel = page.getByTestId("seerr-settings");
    await expect(panel).toBeVisible();
    await expect(page.getByText("TMDB ist ausgewählt, aber noch nicht eingerichtet.")).toHaveCount(1);
    await expect(page.locator('button[aria-controls="seerr-settings-content"]')).toHaveCount(0);
    await expect(panel.getByLabel("Seerr-IP/URL")).toHaveValue(seerrURL);
    await expect(panel.getByText(/Warnung: Dieses interne Ziel/)).toBeVisible();
    await expect(panel.getByText("Noch nicht getestet.")).toBeVisible();
    await expect(panel.locator('input[type="url"]')).toHaveCount(1);
    await expect(panel.locator('input[type="password"]')).toHaveCount(1);
    expect(await page.locator("body").textContent()).not.toContain(SEERR_KEY);

    const testButton = panel.getByRole("button", { name: "Seerr-Verbindung testen" });
    await testButton.focus();
    await page.keyboard.press("Enter");
    const status = panel.getByRole("status", { name: "Status des Seerr-Verbindungstests" });
    await expect(status).toContainText("Verbindungstest erfolgreich (Version 3.5.2)");
    await expect.poll(() => requests.filter((request) => request.path.includes("/api/v1/")).length).toBe(2);
    const statusRequest = requests.find((request) => request.path.endsWith("/api/v1/status"))!;
    const searchRequest = requests.find((request) => request.path.endsWith("/api/v1/search"))!;
    expect(statusRequest.query).toBe("?checkUpdateAvailable=false");
    expect(statusRequest.key).toBeUndefined();
    expect(searchRequest.key).toBe(SEERR_KEY);
    expect(searchRequest.query).toContain("query=namarr");
    expect(requests.every((request) => !request.query.includes(SEERR_KEY))).toBe(true);

    await page.locator('button[lang="en"]:visible').first().click();
    await expect(page.locator('button[aria-controls="seerr-settings-content"]')).toHaveCount(0);
    await expect(panel.getByText(/Warning: this internal destination/)).toBeVisible();
    await expect(panel.locator('input[type="url"]')).toHaveCount(1);
    await expect(panel.locator('input[type="password"]')).toHaveCount(1);
    const englishButton = panel.getByRole("button", { name: "Test Seerr connection" });
    await englishButton.focus();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("status", { name: "Seerr connection test status" })).toContainText(
      "Connection test succeeded (version 3.5.2)",
    );
    // The running process got its key from the environment, not the editable token file.
    await panel.getByLabel("Seerr IP/URL").fill(`https://seerr.example.test/${SEERR_KEY}`);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(/Seerr destination is invalid/).first()).toBeVisible();
    await page.reload();
    await expect(panel.getByLabel("Seerr IP/URL")).toHaveValue(seerrURL);
  } finally {
    await context.close();
  }
});

test("Seerr: Sendereihenfolge ausdrücklich wählen und fehlende Poster ersetzen", async ({ browser }) => {
  const { context, page } = await openPage(browser);
  let jobPath = "";
  try {
    await page.goto("/settings");
    await page.getByLabel("Serien von").selectOption("tvmaze");
    await page.getByLabel("Filme von").selectOption("seerr");
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByText("Gespeichert.")).toBeVisible();

    await page.goto("/rename");
    await page.getByRole("button", { name: roots!, exact: true }).click();
    await page.getByRole("button", { name: "downloads", exact: true }).click();
    await page.getByRole("button", { name: "Vorschau erstellen" }).click();
    await page.waitForURL(/\/rename\?job=\d+/);
    jobPath = page.url();
    await expect(page.getByLabel("Episodenreihenfolge")).toBeVisible();

    await page.getByLabel("Serien von").selectOption("seerr");
    await page.getByLabel("Episodenreihenfolge").selectOption("dvd");
    await expect(page.getByText(/Seerr unterstützt nur die ausgestrahlte/)).toBeVisible();
    const rematch = page.getByRole("button", { name: /Neu zuordnen/ });
    await expect(rematch).toBeDisabled();
    await page.getByLabel("Episodenreihenfolge").selectOption("aired");
    await expect(page.getByText(/Seerr unterstützt nur die ausgestrahlte/)).toHaveCount(0);
    await expect(rematch).toBeEnabled();
    // DVD remains available for a supporting source; it is not globally disabled.
    await page.getByLabel("Serien von").selectOption("tvmaze");
    await page.getByLabel("Episodenreihenfolge").selectOption("dvd");
    await expect(page.getByLabel("Episodenreihenfolge")).toHaveValue("dvd");
    await expect(rematch).toBeEnabled();

    // A synthetic legacy Seerr+DVD job exercises the non-staged Add files path. The extra folder
    // is created only after the initial preview, so the first job still has one input file.
    const extra = path.join(roots!, "downloads", "extra");
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, "Dune.2021.1080p.extra.mkv"), "synthetic extra movie");
    setJobConfiguration(jobPath, "seerr", "dvd");
    await page.goto(jobPath);
    await expect(page.getByLabel("Serien von")).toHaveValue("seerr");
    await expect(page.getByLabel("Episodenreihenfolge")).toHaveValue("dvd");
    const addExtra = async () => {
      await page.getByRole("button", { name: "Dateien hinzufügen", exact: true }).click();
      await page.getByRole("button", { name: "extra", exact: true }).click();
      await page.getByRole("button", { name: "Hinzufügen", exact: true }).click();
    };

    // No compatible choice: Add files must not create another Seerr+DVD job.
    const blockedPath = page.url();
    await addExtra();
    await expect(page.getByText(/Seerr unterstützt nur die ausgestrahlte/).last()).toBeVisible();
    await expect(page).toHaveURL(blockedPath);

    // An explicit compatible choice is persisted by Add files as TVmaze+DVD, not the old Seerr+DVD.
    await page.getByLabel("Serien von").selectOption("tvmaze");
    await addExtra();
    await expect.poll(() => page.url()).not.toBe(blockedPath);
    jobPath = page.url();
    await expect(page.getByLabel("Serien von")).toHaveValue("tvmaze");
    await expect(page.getByLabel("Episodenreihenfolge")).toHaveValue("dvd");

    const image = page.locator('img[src^="/api/seerr-poster"]').first();
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth > 0)).toBe(true);
    await expect.poll(() => requests.some((request) => request.path.includes("/imageproxy/"))).toBe(true);
    expect(requests.filter((request) => request.path.includes("/imageproxy/")).every((request) => request.key === undefined)).toBe(true);

    cacheDisabled = true;
    const noCache = await openPage(browser);
    try {
      await noCache.page.goto(jobPath);
      const noCacheImage = noCache.page.locator('img[src^="/api/seerr-poster"]').first();
      await expect(noCacheImage).toBeVisible();
      await expect.poll(() => noCacheImage.evaluate((element) => (element as HTMLImageElement).naturalWidth > 0)).toBe(true);
      const tmdbRequests = fs
        .readFileSync(tmdbLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { url: string; apiKey: string | null; authorization: string | null; redirect: string | null });
      expect(tmdbRequests.length).toBeGreaterThan(0);
      for (const request of tmdbRequests) {
        expect(request.url).toMatch(/^https:\/\/image\.tmdb\.org\/t\/p\/w185\//);
        expect(request.apiKey).toBeNull();
        expect(request.authorization).toBeNull();
        expect(request.redirect).toBe("manual");
      }
    } finally {
      await noCache.context.close();
    }

    const requestsBeforeMissing = fs.readFileSync(tmdbLog, "utf8");
    cacheDisabled = false;
    imageEnabled = false;
    const disabled = await openPage(browser);
    try {
      await disabled.page.goto(jobPath);
      const selected = disabled.page.locator('section[aria-labelledby="sel-h"]');
      await expect(selected.locator(".poster-tile")).toBeVisible();
      await expect(selected.locator('img[src^="/api/seerr-poster"]')).toHaveCount(0);
      expect(fs.readFileSync(tmdbLog, "utf8")).toBe(requestsBeforeMissing);
    } finally {
      await disabled.context.close();
    }
  } finally {
    await context.close();
  }
});

test("Seerr: zweisprachige Auswahl, manuelle Freigabe, Ausführung, Verlauf und Rückgängigmachen", async ({ browser }) => {
  const { context, page } = await openPage(browser);
  const flowDirectory = path.join(roots!, "downloads", "g6-flow");
  const sources = {
    movie: path.join(flowDirectory, "Dune.2021.1080p.mkv"),
    episode: path.join(flowDirectory, "Severance.S02E02.German.DL.1080p.mkv"),
    double: path.join(flowDirectory, "Severance.S02E01E03.German.DL.1080p.mkv"),
  };
  let jobPath = "";
  try {
    fs.mkdirSync(flowDirectory, { recursive: true });
    for (const source of Object.values(sources)) fs.writeFileSync(source, `synthetic ${path.basename(source)}`);

    await page.goto("/settings");
    await page.getByLabel("Serien von").selectOption("seerr");
    await page.getByLabel("Filme von").selectOption("seerr");
    await page.getByLabel("Sprache der Titel").selectOption("en-US");
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByText("Gespeichert.")).toBeVisible();

    await page.goto("/rename");
    await page.getByRole("button", { name: roots!, exact: true }).click();
    await page.getByRole("button", { name: "downloads", exact: true }).click();
    await page.getByRole("button", { name: "g6-flow", exact: true }).click();
    await page.getByRole("button", { name: "Vorschau erstellen" }).click();
    await page.waitForURL(/\/rename\?job=\d+/);
    await expect(page.getByRole("grid")).toBeVisible();
    const usesGerman = (request: RecordedRequest) =>
      new URLSearchParams(request.query).get("language") === (request.path.includes("/season/") ? "de" : "de-DE");
    await expect(page.getByText("Severance English", { exact: false }).first()).toBeVisible();
    const searches = requests.filter((request) => request.path.endsWith("/search"));
    expect(searches.length).toBeGreaterThanOrEqual(2);
    expect(searches.every((request) => new URLSearchParams(request.query).get("language") === "en-US")).toBe(true);
    // The job explicitly chooses German while the installation default remains English.
    await page.getByLabel("Sprache", { exact: true }).selectOption("de-DE");
    requests = [];
    const previousJobPath = page.url();
    await page.getByRole("button", { name: /Neu zuordnen/ }).click();
    await expect.poll(() => page.url()).not.toBe(previousJobPath);
    await expect(page.getByRole("grid")).toBeVisible();
    jobPath = page.url();
    await expect(page.getByText("Severance Deutsch", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("Dune Deutsch", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("Zwei auf Deutsch", { exact: false }).first()).toBeVisible();
    const germanRequests = requests.filter((request) => request.path.includes("/api/v1/"));
    expect(germanRequests.length).toBeGreaterThan(0);
    expect(germanRequests.every(usesGerman)).toBe(true);

    await page.goto("/settings");
    await expect(page.getByLabel("Sprache der Titel")).toHaveValue("en-US");
    await page.goto(jobPath);
    requests = [];

    // German picker: search and select the series, then load its German details and episodes.
    const episodeRow = page.getByRole("row").filter({ hasText: path.basename(sources.episode) });
    await episodeRow.click();
    await page.getByRole("button", { name: "Anderen Treffer wählen" }).click();
    const seriesDialog = page.getByRole("dialog");
    await seriesDialog.getByLabel("Suchbegriff").fill("Severance");
    await seriesDialog.getByRole("button", { name: "Suchen" }).click();
    await seriesDialog
      .getByRole("button", { name: /Severance Deutsch/ })
      .first()
      .click();
    await expect(seriesDialog).toBeHidden();
    await expect(page.getByRole("heading", { name: /S02E02 · Zwei auf Deutsch/ })).toBeVisible();
    expect(requests.filter((request) => request.path.includes("/api/v1/")).every(usesGerman)).toBe(true);

    // Selecting the incomplete current match with approve:true must not release the hold.
    const doubleRow = page.getByRole("row").filter({ hasText: path.basename(sources.double) });
    await doubleRow.click();
    await expect(doubleRow.getByText(/prüfen/)).toBeVisible();
    await page.getByRole("button", { name: "Anderen Treffer wählen" }).click();
    const holdDialog = page.getByRole("dialog");
    await holdDialog
      .getByRole("button", { name: /Severance Deutsch/ })
      .first()
      .click();
    await expect(holdDialog).toBeHidden();
    await expect(doubleRow.getByText(/prüfen/)).toBeVisible();
    let stored = storedItems(jobPath).find((item) => item.source_path === sources.double)!;
    expect(stored).toMatchObject({ state: "needs_review", approved: 0 });

    // A separate, deliberate approval of the current proposal is required before it can run.
    await doubleRow.getByRole("button", { name: /freigeben/ }).click();
    await expect(doubleRow.getByText(/prüfen/)).toHaveCount(0);
    stored = storedItems(jobPath).find((item) => item.source_path === sources.double)!;
    expect(stored).toMatchObject({ state: "ready", approved: 1 });

    // A complete correction (ID 43 has episode 3) releases only this current proposal.
    await page.getByRole("button", { name: "Anderen Treffer wählen" }).click();
    const correctionDialog = page.getByRole("dialog");
    await correctionDialog.getByRole("button", { name: /Severance Extended Deutsch/ }).click();
    await expect(correctionDialog).toBeHidden();
    await expect(doubleRow.getByText(/prüfen/)).toHaveCount(0);
    stored = storedItems(jobPath).find((item) => item.source_path === sources.double)!;
    expect(stored).toMatchObject({ state: "ready", approved: 1 });
    expect(JSON.parse(stored.match_json!).best).toMatchObject({ provider: "seerr", id: "43", kind: "series" });

    // Switch the UI to English for the movie picker and the remaining operator flow; metadata stays German.
    await page.locator('button[lang="en"]:visible').first().click();
    const movieRow = page.getByRole("row").filter({ hasText: path.basename(sources.movie) });
    await movieRow.click();
    await page.getByRole("button", { name: "Choose another match" }).click();
    const movieDialog = page.getByRole("dialog");
    await expect(movieDialog.getByRole("heading", { name: "Assign a match" })).toBeVisible();
    await movieDialog.getByLabel("Search term").fill("Dune");
    await movieDialog.getByRole("button", { name: "Search" }).click();
    await movieDialog
      .getByRole("button", { name: /Dune Deutsch/ })
      .first()
      .click();
    await expect(movieDialog).toBeHidden();
    await expect(page.getByRole("heading", { name: /Dune Deutsch/ })).toBeVisible();
    expect(await page.locator("body").textContent()).not.toContain(SEERR_KEY);
    expect(await page.locator("body").textContent()).not.toContain(G6_PRIVATE);

    await page.getByLabel("Action").selectOption("move");
    await page.getByRole("button", { name: "Move 3 files" }).click();
    const confirmation = page.getByRole("dialog", { name: "Move?" });
    await confirmation.getByRole("button", { name: "Move 3 files" }).click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByText("3 done", { exact: true })).toBeVisible();
    const executed = storedItems(jobPath);
    expect(executed).toHaveLength(3);
    expect(executed.every((item) => item.state === "done")).toBe(true);
    for (const item of executed) {
      expect(item.target_path).toBeTruthy();
      expect(fs.existsSync(item.source_path)).toBe(false);
      expect(fs.existsSync(item.target_path!)).toBe(true);
    }

    await page.goto("/history");
    await expect(page.getByRole("table", { name: "History" })).toBeVisible();
    for (const item of executed) await expect(page.getByText(path.basename(item.target_path!), { exact: false }).first()).toBeVisible();
    expect(await page.locator("body").textContent()).not.toContain(SEERR_KEY);
    expect(await page.locator("body").textContent()).not.toContain(G6_PRIVATE);

    // The public MCP projection carries guidance, never the synthetic credential or private response marker.
    const mcpResponse = await fetch(`${baseURL}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${NAMARR_TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "g6", version: "1" } },
      }),
    });
    const mcpText = await mcpResponse.text();
    expect(mcpResponse.status).toBe(200);
    expect(mcpText).toContain("Seerr");
    expect(mcpText).not.toContain(SEERR_KEY);
    expect(mcpText).not.toContain(G6_PRIVATE);

    await page.goto("/");
    await page.getByRole("button", { name: "Undo" }).first().click();
    const undoDialog = page.getByRole("dialog");
    await undoDialog.getByRole("button", { name: "Undo job" }).click();
    await expect(page.getByRole("status").filter({ hasText: /undone/ })).toBeVisible();
    for (const item of executed) {
      expect(fs.existsSync(item.source_path)).toBe(true);
      expect(fs.existsSync(item.target_path!)).toBe(false);
    }

    const persisted = storedDatabaseText();
    for (const marker of [SEERR_KEY, G6_PRIVATE, NAMARR_TOKEN]) expect(persisted).not.toContain(marker);
    expect(namarrLog).not.toContain(SEERR_KEY);
    expect(namarrLog).not.toContain(G6_PRIVATE);
    expect(namarrLog).not.toContain(NAMARR_TOKEN);
  } finally {
    await context.close();
  }
});

test("Seerr: Nach fehlgeschlagener Suche bleibt die Ausführung bis zur neuen Vorschau gesperrt", async ({ browser }) => {
  const { context, page } = await openPage(browser);
  const directory = path.join(roots!, "downloads", "g6-recovery");
  const source = path.join(directory, "Severance.S02E01.mkv");
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(source, "synthetic recovery");
    await page.goto("/settings");
    await page.getByLabel("Serien von").selectOption("seerr");
    await page.getByLabel("Filme von").selectOption("seerr");
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByText("Gespeichert.")).toBeVisible();

    const createPreview = async () => {
      await page.goto("/rename");
      await page.getByRole("button", { name: roots!, exact: true }).click();
      await page.getByRole("button", { name: "downloads", exact: true }).click();
      await page.getByRole("button", { name: "g6-recovery", exact: true }).click();
      await page.getByRole("button", { name: "Vorschau erstellen" }).click();
      await page.waitForURL(/\/rename\?job=\d+/);
      return page.url();
    };

    clearProviderCache();
    failNextSeveranceSearch = true;
    const failedPath = await createPreview();
    await expect.poll(() => storedJob(failedPath).status).toBe("failed");
    expect(storedJob(failedPath).error).toBeTruthy();
    expect(fs.existsSync(source)).toBe(true);
    expect(storedOperations(failedPath)).toEqual([]);
    expect(storedItems(failedPath).every((item) => item.state !== "done")).toBe(true);

    clearProviderCache();
    const recoveredPath = await createPreview();
    await expect.poll(() => storedJob(recoveredPath).status).toBe("ready");
    const [item] = storedItems(recoveredPath);
    expect(item).toMatchObject({ state: "ready" });
    expect(fs.existsSync(source)).toBe(true);
    expect(storedOperations(recoveredPath)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("Seerr: Speichern aktiviert und wechselt den Schlüssel ohne Neustart, Entfernen beendet Anfragen", async ({ browser }) => {
  await stopNamarr();
  await startNamarr(false);
  const { context, page } = await openPage(browser);
  try {
    await page.goto("/settings");
    const panel = page.getByTestId("seerr-settings");
    const status = panel.getByRole("status", { name: "Status des Seerr-Verbindungstests" });
    const check = panel.getByRole("button", { name: "Seerr-Verbindung testen" });
    const token = panel.getByLabel("Seerr-API-Token");
    const save = async (value: string) => {
      await token.fill(value);
      await expect(check).toBeDisabled();
      await page.getByRole("button", { name: "Speichern" }).click();
      await expect(token).toHaveValue("");
      await check.click();
    };
    await expect(token).toHaveAccessibleDescription(/API-Schlüssel/);
    await panel.getByLabel("Seerr-IP/URL").fill(seerrURL);
    await expect(panel.getByText(/Warnung: Dieses interne Ziel/)).toBeVisible();
    await expect(status).toContainText("API-Token eingeben");
    await token.fill(SEERR_KEY);
    await expect(status).toContainText("Änderungen speichern");
    const pending = Promise.withResolvers<void>();
    await page.route("**/_serverFn/**", async (route) => {
      if (route.request().method() === "POST") await pending.promise;
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: "Speichern" }).click();
      await expect(token).not.toBeEditable();
      await expect(panel.getByLabel("Seerr-IP/URL")).not.toBeEditable();
    } finally {
      pending.resolve();
    }
    await expect(token).toHaveValue("");
    await check.click();
    await expect(status).toContainText("Verbindungstest erfolgreich");
    expect(requests.at(-1)?.key).toBe(SEERR_KEY);
    await expect(token).toHaveAccessibleDescription(/Leer lassen/);
    await token.fill("-");
    await expect(status).toContainText("Token wird beim Speichern entfernt");
    await expect(check).toBeDisabled();
    await save("synthetic-rotation-key");
    await expect.poll(() => requests.at(-1)?.key).toBe("synthetic-rotation-key");
    await expect(status).toContainText("Verbindungstest erfolgreich");
    await panel.getByLabel("Seerr-IP/URL").fill("https://seerr.example.test");
    await expect(panel.getByText(/Warnung: Dieses interne Ziel/)).toHaveCount(0);
    await panel.getByLabel("Seerr-IP/URL").fill(`${seerrURL}/changed`);
    await save("");
    await expect.poll(() => requests.at(-1)?.path).toBe("/base/changed/api/v1/status");
    await expect(status).toHaveAttribute("data-stage", "status");
    const count = requests.length;
    await save("-");
    await expect(status).toContainText("Seerr ist nicht konfiguriert");
    expect(requests).toHaveLength(count);
  } finally {
    await context.close();
  }
});

test("Seerr: Bei ungültiger Einrichtung erscheinen übersetzte Hinweise und ein maskiertes Token", async ({ browser }) => {
  await stopNamarr();
  seerrURL = `http://127.0.0.1:1/${SEERR_KEY}`;
  await startNamarr();
  fs.writeFileSync(path.join(temporary!, "config", ".seerr-token"), SEERR_KEY, { mode: 0o600 });
  const { context, page } = await openPage(browser);
  try {
    await page.goto("/settings");
    const panel = page.getByTestId("seerr-settings");
    await expect(panel.getByTestId("seerr-setup-feedback")).toBeVisible();
    await expect(panel.getByTestId("seerr-stored-token")).toBeVisible();
    await expect(panel.getByTestId("seerr-setup-feedback")).toContainText("Seerr ist nicht konfiguriert");
    expect(await page.locator("body").textContent()).not.toContain(SEERR_KEY);
    expect(await panel.getByLabel("Seerr-IP/URL").inputValue()).not.toContain(SEERR_KEY);

    await page.locator('button[lang="en"]:visible').first().click();
    await expect(panel.getByTestId("seerr-setup-feedback")).toContainText("Seerr is not configured");
  } finally {
    await context.close();
  }
});
