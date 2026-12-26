import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { EpisodeInfo, MediaCandidate, MetadataProvider } from "@namarr/core";
import {
  allItems,
  createWatchFolder,
  type Db,
  getJob,
  insertItems,
  createJob as insertJob,
  listInbox,
  listJobs,
  openDatabase,
  saveOverride,
  setSettings,
} from "@namarr/db";
import { DemoProvider } from "@namarr/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEnv } from "~/server/env.server";
import { EventBus } from "~/server/events.server";
import { createHookJob, HookError, mapPath, readHookInput } from "~/server/hook.server";
import { JobService } from "~/server/jobs.server";
import type { InboxSummary } from "~/server/notify.server";
import type { Runtime } from "~/server/runtime.server";
import { WatchService } from "~/server/watch.server";

let tmp: string;
let db: Db;
let jobs: JobService;
let inboxNotes: InboxSummary[];
const log = { info: () => {}, error: () => {} };

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "namarr-auto-")));
  db = openDatabase(":memory:");
  setSettings(db, { folders: [{ path: tmp, name: "root", kind: "folder" }] });
  inboxNotes = [];
  jobs = new JobService({
    db,
    bus: new EventBus(),
    provider: () => new DemoProvider(),
    log,
    notify: async () => {},
    notifyInbox: async (_s, summary) => {
      inboxNotes.push(summary);
    },
  });
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const exists = (p: string) =>
  fs.stat(p).then(
    () => true,
    () => false,
  );

async function touch(rel: string, content = rel) {
  const full = path.join(tmp, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
  return full;
}

type SyntheticShow = { id: string; title: string; year: number; episodes: EpisodeInfo[] };

/** Small provider double: search hits deliberately have no IDs until details enrich them. */
function syntheticShows(shows: SyntheticShow[]) {
  const candidate = (show: SyntheticShow): MediaCandidate => ({
    provider: "seerr",
    id: show.id,
    kind: "series",
    title: show.title,
    year: show.year,
  });
  const searchSeries = vi.fn(async (...args: Parameters<MetadataProvider["searchSeries"]>) => {
    const query = String(args[0]).toLowerCase();
    const show = shows.find((entry) => entry.title.toLowerCase() === query);
    return show ? [candidate(show)] : [];
  });
  const details = vi.fn(async (...args: Parameters<MetadataProvider["details"]>) => {
    const show = shows.find((entry) => entry.id === String(args[1]));
    if (!show) throw new Error(`unknown synthetic show ${String(args[1])}`);
    return { ...candidate(show), ids: { tmdb: show.id, imdb: `tt${show.id}` } };
  });
  const episodeLookup = vi.fn(async (...args: Parameters<MetadataProvider["episodes"]>) => {
    const show = shows.find((entry) => entry.id === String(args[0]));
    if (!show) throw new Error(`unknown synthetic show ${String(args[0])}`);
    return show.episodes;
  });
  const provider: MetadataProvider = {
    name: "seerr",
    searchMovie: vi.fn(async () => []),
    searchSeries,
    details,
    episodes: episodeLookup,
  };
  return { provider, searchSeries, details, episodeLookup };
}

describe("Watch-Folder: Abgleich beim Start", () => {
  let watch: WatchService | undefined;
  afterEach(async () => {
    await watch?.stop();
  });

  it("nimmt verpasste Dateien, lässt bekannte und alten Bestand liegen", async () => {
    const dl = path.join(tmp, "dl");
    await fs.mkdir(dl, { recursive: true });
    const folder = createWatchFolder(db, {
      name: "TV",
      path: dl,
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      stableSeconds: 1,
    });
    // Arrived while the server was down:
    const missed = await touch("dl/Severance.S02.German.DL.1080p.WEB-GRP/severance.s02e01.mkv");
    // Already taken by a job (e.g. copied, the download stays):
    const known = await touch("dl/Severance.S02.German.DL.1080p.WEB-GRP/severance.s02e02.mkv");
    const job = insertJob(db, { sourcePaths: [dl], config: { mode: "media", action: "copy", conflictPolicy: "skip" } });
    insertItems(db, [{ jobId: job.id, sourcePath: known, state: "done" }]);
    // Not a video, temp file, hidden:
    await touch("dl/notes.txt");
    await touch("dl/x.mkv.part");
    await touch("dl/.hidden.mkv");

    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    const taken = await watch.catchUp(folder);
    expect(taken).toEqual([missed]);
  });

  it("alter Bestand vor dem Anlegen des Watch-Folders bleibt unberührt", async () => {
    await touch("dl/Old.Show.S01E01.mkv");
    const folder = createWatchFolder(db, {
      name: "TV",
      path: path.join(tmp, "dl"),
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      stableSeconds: 1,
    });
    db.$client.exec(`update watch_folders set created_at = ${Date.now() + 60_000} where id = ${folder.id}`);
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    expect(await watch.catchUp({ ...folder, createdAt: new Date(Date.now() + 60_000) })).toEqual([]);
  });

  it("wartet, bis eine Datei nicht mehr wächst", async () => {
    const folder = createWatchFolder(db, {
      name: "TV",
      path: path.join(tmp, "dl"),
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      stableSeconds: 1,
    });
    const file = await touch("dl/Growing.S01E01.mkv", "a");
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    const started = Date.now();
    const result = watch.catchUp(folder);
    await new Promise((r) => setTimeout(r, 500));
    await fs.appendFile(file, "more data");
    expect(await result).toEqual([file]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900); // two rounds
  });

  it("beim Start wird daraus ein Watch-Job", async () => {
    const dl = path.join(tmp, "dl");
    const folder = createWatchFolder(db, {
      name: "TV",
      path: dl,
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      options: { formats: { series: "plex" }, action: "copy" },
      stableSeconds: 1,
    });
    await touch("dl/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv");
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    await watch.reload();
    await expect.poll(() => listJobs(db).length, { timeout: 5000 }).toBe(1);
    await jobs.idle();
    const [job] = listJobs(db);
    expect(job).toMatchObject({ kind: "watch", watchFolderId: folder.id, status: "done" });
    expect(job!.config.formats).toEqual({ movie: "jellyfin", series: "plex", album: "jellyfin" });
    expect(await exists(path.join(tmp, "media/Severance (2022)/Season 02"))).toBe(true);
  });

  it("Die Ordnerüberwachung kopiert vollständige Seerr-Folgen und legt die unvollständige Doppelfolge zur Prüfung vor", async () => {
    const catalogue = syntheticShows([
      {
        id: "42",
        title: "Severance",
        year: 2022,
        episodes: [
          { season: 2, episode: 1, title: "Eins" },
          { season: 2, episode: 2, title: "Zwei" },
        ],
      },
    ]);
    jobs = new JobService({ db, bus: new EventBus(), provider: () => catalogue.provider, log, notify: async () => {} });
    setSettings(db, { language: "de-DE", seriesProvider: "tmdb", movieProvider: "tmdb" });
    const dl = path.join(tmp, "dl-seerr-watch");
    const folder = createWatchFolder(db, {
      name: "Seerr TV",
      path: dl,
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      options: { provider: "seerr", action: "copy" },
      autoThreshold: 0,
      stableSeconds: 0,
    });
    const held = await touch("dl-seerr-watch/Severance.S02.German.DL.1080p.WEB-GRP/Severance.S02E01E03.mkv");
    const ready = await touch("dl-seerr-watch/Severance.S02.German.DL.1080p.WEB-GRP/Severance.S02E02.mkv");
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 10);
    expect(await watch.catchUp(folder)).toEqual(expect.arrayContaining([held, ready]));
    await watch.flush(folder.id);
    await jobs.idle();

    const [job] = listJobs(db);
    expect(job).toMatchObject({ kind: "watch", status: "done" });
    expect(job!.config).toMatchObject({ provider: "seerr", autoThreshold: 0, action: "copy" });
    expect(job!.config.sourceSnapshot).toMatchObject({ series: "seerr" });
    const items = allItems(db, job!.id);
    const heldItem = items.find((item) => item.sourcePath === held)!;
    const readyItem = items.find((item) => item.sourcePath === ready)!;
    expect(heldItem.state).toBe("needs_review");
    expect(heldItem.matchJson).toMatchObject({ review: true });
    expect(readyItem.state).toBe("done");
    expect(readyItem.targetPath).toContain("S02E02 - Zwei.mkv");
    expect(listInbox(db).map((entry) => entry.item.sourcePath)).toEqual([held]);
    expect(catalogue.episodeLookup.mock.calls[0]?.[1]).toMatchObject({ language: "de-DE", season: 2 });
    expect(await exists(held)).toBe(true);
  });

  it("ein Regelsatz des Watch-Folders poliert die gefundenen Namen (Modus „beides“)", async () => {
    setSettings(db, { ruleSets: [{ id: "r-upper", name: "GROSS", rules: [{ type: "case", mode: "upper" }] }] });
    const dl = path.join(tmp, "dl");
    createWatchFolder(db, {
      name: "TV",
      path: dl,
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      options: { action: "copy", ruleSet: "r-upper" },
      stableSeconds: 1,
    });
    await touch("dl/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv");
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    await watch.reload();
    await expect.poll(() => listJobs(db).length, { timeout: 5000 }).toBe(1);
    await jobs.idle();
    const [job] = listJobs(db);
    expect(job!.config).toMatchObject({ mode: "both", rules: [{ type: "case", mode: "upper" }] });
    const season = path.join(tmp, "media/Severance (2022)/Season 02");
    const [file] = await fs.readdir(season);
    expect(file).toMatch(/^SEVERANCE \(2022\) - S02E01/);
  });

  it("stop() bricht einen laufenden Abgleich ab", async () => {
    const folder = createWatchFolder(db, {
      name: "TV",
      path: path.join(tmp, "dl"),
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      stableSeconds: 1,
    });
    await touch("dl/A.S01E01.mkv");
    watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 50);
    const result = watch.catchUp(folder);
    await watch.stop();
    expect(await result).toEqual([]);
  });
});

describe("Hook für Download-Clients", () => {
  const rt = () => ({ db, jobs, env: readEnv({ NAMARR_PATH_MAP: `/downloads:${path.join(tmp, "dl")}` }) }) as unknown as Runtime;
  const req = (body: BodyInit | undefined, type?: string, query = "") =>
    new Request(`http://x/api/jobs${query}`, { method: "POST", body, headers: type ? { "content-type": type } : {} });

  it("liest JSON, Formulare und Query-Parameter", async () => {
    expect(await readHookInput(req(JSON.stringify({ path: "/a", watchFolder: 2, review: true }), "application/json"))).toEqual({
      path: "/a",
      watchFolder: 2,
      review: true,
    });
    expect(
      await readHookInput(
        req(new URLSearchParams({ path: "/b", watchFolder: "Serien", review: "0" }), "application/x-www-form-urlencoded"),
      ),
    ).toEqual({
      path: "/b",
      watchFolder: "Serien",
      review: false,
    });
    expect(await readHookInput(req(undefined, undefined, "?path=/c&threshold=0.8&target="))).toEqual({ path: "/c", threshold: 0.8 });
    await expect(readHookInput(req("{", "application/json"))).rejects.toThrow(HookError);
    await expect(readHookInput(req(JSON.stringify({}), "application/json"))).rejects.toThrow(/path/);
    await expect(readHookInput(req(undefined, undefined, "?path=/c&threshold=2"))).rejects.toThrow(/threshold/);
  });

  it("übersetzt Pfade anderer Container", () => {
    const map: [string, string][] = [
      ["/downloads", "/data/downloads"],
      ["/downloads/tv", "/data/tv"],
    ];
    expect(mapPath("/downloads/movies/x.mkv", map)).toBe("/data/downloads/movies/x.mkv");
    expect(mapPath("/downloads/tv/x.mkv", map)).toBe("/data/tv/x.mkv");
    expect(mapPath("/downloadsX/y", map)).toBe("/downloadsX/y");
    expect(mapPath("/other/y", map)).toBe("/other/y");
  });

  it("legt einen Job an, der wie ein Watch-Job läuft", async () => {
    await touch("dl/Severance.S02.German.DL.1080p.WEB-GRP/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv");
    await touch("dl/Severance.S02.German.DL.1080p.WEB-GRP/severance.204-205.720p.mkv");
    const folder = createWatchFolder(db, {
      name: "Serien",
      path: path.join(tmp, "dl"),
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      options: { action: "copy" },
    });
    const job = await createHookJob(rt(), { path: "/downloads/Severance.S02.German.DL.1080p.WEB-GRP", watchFolder: "serien" });
    expect(job).toMatchObject({
      kind: "hook",
      watchFolderId: folder.id,
      sourcePaths: [path.join(tmp, "dl/Severance.S02.German.DL.1080p.WEB-GRP")],
    });
    await jobs.idle();
    expect(getJob(db, job.id)?.status).toBe("done");
    expect(await exists(path.join(tmp, "media/Severance (2022)/Season 02/Severance (2022) - S02E01 - Hallo, Frau Cobel.mkv"))).toBe(true);
    // The uncertain double episode waits in the inbox
    expect(listInbox(db).map((e) => path.basename(e.item.sourcePath))).toEqual(["severance.204-205.720p.mkv"]);
    // … and the notification says which file, with its match and why
    expect(inboxNotes).toEqual([
      {
        jobId: job.id,
        source: path.join(tmp, "dl/Severance.S02.German.DL.1080p.WEB-GRP"),
        items: [
          expect.objectContaining({ file: "severance.204-205.720p.mkv", title: "Severance", year: 2022, reason: expect.any(String) }),
        ],
      },
    ]);
  });

  it("Der Download-Hook übernimmt Seerr und den Schwellenwert und erkennt Folgen nach Datum und Staffelversatz", async () => {
    const catalogue = syntheticShows([
      {
        id: "43",
        title: "DatedShow",
        year: 2026,
        episodes: [{ season: 2, episode: 4, title: "Dated episode", airDate: "2026-09-28" }],
      },
      {
        id: "44",
        title: "OffsetShow",
        year: 2022,
        episodes: [{ season: 3, episode: 1, title: "Offset episode" }],
      },
    ]);
    jobs = new JobService({ db, bus: new EventBus(), provider: () => catalogue.provider, log, notify: async () => {} });
    setSettings(db, { language: "de-DE", seriesProvider: "tmdb", movieProvider: "tmdb" });
    saveOverride(db, { pattern: "OffsetShow", provider: "seerr", externalId: "44", seasonOffset: 1 });
    const dl = path.join(tmp, "dl-hook-seerr");
    createWatchFolder(db, {
      name: "Seerr Hook",
      path: dl,
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      options: { provider: "seerr", action: "copy" },
      autoThreshold: 0,
    });
    const dated = await touch("dl-hook-seerr/DatedShow.2026.09.28.mkv");
    const offset = await touch("dl-hook-seerr/OffsetShow.S02E01.mkv");
    const datedJob = await createHookJob(rt(), { path: dated, watchFolder: "seerr hook" });
    const offsetJob = await createHookJob(rt(), { path: offset, watchFolder: "seerr hook" });
    await jobs.idle();

    for (const job of [datedJob, offsetJob]) {
      expect(getJob(db, job.id)).toMatchObject({ kind: "hook", status: "done" });
      expect(getJob(db, job.id)!.config).toMatchObject({ provider: "seerr", autoThreshold: 0, action: "copy" });
      expect(getJob(db, job.id)!.config.sourceSnapshot).toMatchObject({ series: "seerr" });
    }
    const datedItem = allItems(db, datedJob.id)[0]!;
    const offsetItem = allItems(db, offsetJob.id)[0]!;
    expect(datedItem).toMatchObject({ state: "done" });
    expect(datedItem.targetPath).toContain("S02E04 - Dated episode.mkv");
    expect(offsetItem).toMatchObject({ state: "done" });
    expect(offsetItem.targetPath).toContain("S03E01 - Offset episode.mkv");
    expect(listInbox(db)).toEqual([]);
    expect(catalogue.searchSeries.mock.calls.some((call) => String(call[0]) === "OffsetShow")).toBe(false);
    expect(catalogue.details.mock.calls.some((call) => String(call[1]) === "44")).toBe(true);
  });

  it("übernimmt Format, Ziel und Schwelle eines Watch-Folders, review hält alles an", async () => {
    await touch("dl/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv");
    createWatchFolder(db, {
      name: "TV",
      path: path.join(tmp, "dl"),
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      autoThreshold: 0.95,
    });
    const job = await createHookJob(rt(), {
      path: path.join(tmp, "dl/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv"),
      watchFolder: "tv",
      review: true,
    });
    expect(job.config).toMatchObject({
      targets: { movie: path.join(tmp, "media"), series: path.join(tmp, "media") },
      alwaysReview: true,
      action: "move",
    });
    await jobs.idle();
    expect(listInbox(db)).toHaveLength(1);
    expect(inboxNotes.flatMap((n) => n.items.map((i) => i.episode))).toEqual(["S02E01"]);
    await expect(fs.readdir(path.join(tmp, "media")).catch(() => [])).resolves.toEqual([]);
  });

  it("verständliche Fehler mit HTTP-Status", async () => {
    await touch("dl/a.mkv");
    const err = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: HookError) => [e.status, e.message],
      );
    expect(await err(createHookJob(rt(), { path: path.join(tmp, "dl/a.mkv") }))).toEqual([
      400,
      expect.stringContaining("No target folder"),
    ]);
    expect(await err(createHookJob(rt(), { path: "/etc/passwd", target: path.join(tmp, "media") }))).toEqual([
      403,
      expect.stringContaining("outside"),
    ]);
    // Missing or not: outside the folders it is always 403, never "not found".
    expect(await err(createHookJob(rt(), { path: "/etc/does-not-exist", target: path.join(tmp, "media") }))).toEqual([
      403,
      expect.stringContaining("outside"),
    ]);
    expect(await err(createHookJob(rt(), { path: path.join(tmp, "dl/missing.mkv"), target: path.join(tmp, "media") }))).toEqual([
      404,
      expect.stringContaining("not found"),
    ]);
    expect(await err(createHookJob(rt(), { path: path.join(tmp, "dl/a.mkv"), watchFolder: "Gibt es nicht" }))).toEqual([
      404,
      "Unknown watch folder: Gibt es nicht",
    ]);
    // Profiles are gone: an old hook call says what to send instead.
    expect(await err(createHookJob(rt(), { path: path.join(tmp, "dl/a.mkv"), profile: "Serien" }))).toEqual([
      400,
      expect.stringContaining("watchFolder"),
    ]);
  });

  it("a path named through a symlink alias of the root passes the pre-check (Fedora Atomic: /home → /var/home)", async () => {
    // The settings name the root through tmp/home, the download client sends the real tmp/var/home.
    await fs.mkdir(path.join(tmp, "var/home"), { recursive: true });
    await fs.symlink(path.join(tmp, "var/home"), path.join(tmp, "home"));
    setSettings(db, { folders: [{ path: path.join(tmp, "home"), name: "home", kind: "folder" }] });
    await touch("var/home/dl/Severance.S02.German.DL.1080p.WEB-GRP/Severance.S02E01.German.DL.1080p.WEB.h264-GRP.mkv");
    const job = await createHookJob(rt(), {
      path: path.join(tmp, "var/home/dl/Severance.S02.German.DL.1080p.WEB-GRP"),
      target: path.join(tmp, "home/media"),
      review: true,
    });
    expect(job.sourcePaths).toEqual([path.join(tmp, "var/home/dl/Severance.S02.German.DL.1080p.WEB-GRP")]);
    await jobs.idle();
  });
});
