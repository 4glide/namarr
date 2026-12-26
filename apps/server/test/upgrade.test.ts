import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { EpisodeInfo, MediaCandidate, MetadataProvider } from "@namarr/core";
import {
  allItems,
  createJob,
  createWatchFolder,
  type Db,
  getJob,
  getSettings,
  insertItems,
  listJobs,
  listOperations,
  listOverrides,
  listWatchFolders,
  openDatabase,
  type Settings,
  setSettings,
} from "@namarr/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "~/server/events.server";
import { JobService } from "~/server/jobs.server";
import type { ProviderChoice } from "~/server/providers.server";
import { WatchService } from "~/server/watch.server";

const MIGRATIONS = fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url));
const directories: string[] = [];
const databases: Db[] = [];
const log = { info: () => {}, error: () => {} };

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "namarr-o01-runtime-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const database of databases.splice(0)) database.$client.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Aktualisierung einer bestehenden Installation", () => {
  it("führt vorhandene Aufträge, Ordnerüberwachung, Verlauf und Rückgängigmachen ohne Seerr-Anfrage aus", async () => {
    const directory = temporaryDirectory();
    const oldMigrations = path.join(directory, "drizzle-0005");
    fs.cpSync(MIGRATIONS, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, "meta/_journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    journal.entries = journal.entries.filter((entry: { tag: string }) => entry.tag < "0006");
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    const databaseFile = path.join(directory, "namarr.sqlite");
    const before = openDatabase(databaseFile, { migrationsFolder: oldMigrations });

    const downloads = path.join(directory, "downloads");
    const media = path.join(directory, "media");
    const legacySource = path.join(downloads, "legacy", "Severance.S02E01.mkv");
    const legacyTarget = path.join(media, "legacy", "Severance.S02E01.mkv");
    for (const file of [legacySource, legacyTarget]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `legacy ${path.basename(file)}`);
    }
    setSettings(before, {
      language: "en-US",
      seriesProvider: "tvmaze",
      movieProvider: "tmdb",
      folders: [{ path: directory, name: "root", kind: "folder" }],
      defaultFormats: { series: "plex" },
      notifications: [],
      libraryRefresh: [],
    });
    const watchFolder = createWatchFolder(before, {
      name: "Legacy TV",
      path: path.join(downloads, "watch"),
      targets: { series: path.join(media, "watch") },
      options: { provider: "tvmaze", action: "copy" },
      autoThreshold: 0,
      stableSeconds: 0,
    });
    const watchSource = path.join(downloads, "watch", "Severance.S02E01.mkv");
    fs.mkdirSync(path.dirname(watchSource), { recursive: true });
    fs.writeFileSync(watchSource, "missed while the prior server was down");
    // This is a real prior row: no sourceSnapshot is injected into the old database.
    const legacyJob = createJob(before, {
      sourcePaths: [path.dirname(legacySource)],
      config: { mode: "media", action: "copy", conflictPolicy: "skip", provider: "tvmaze", targets: { series: media } },
    });
    const [legacyItem] = insertItems(before, [
      {
        jobId: legacyJob.id,
        sourcePath: legacySource,
        targetPath: legacyTarget,
        state: "done",
        matchJson: {
          best: { provider: "tvmaze", id: "42", kind: "series", title: "Severance", year: 2022 },
          episodes: [],
          alternatives: [],
          confidence: 1,
          reasons: [],
        },
      },
    ]);
    const targetStat = fs.statSync(legacyTarget);
    // The old schema predates operations.mtime and match_overrides.title.
    before.$client
      .query("INSERT INTO operations (job_id, job_item_id, action, from_path, to_path, size, inode) VALUES (?, ?, 'copy', ?, ?, ?, ?)")
      .run(legacyJob.id, legacyItem!.id, legacySource, legacyTarget, targetStat.size, targetStat.ino);
    before.$client.run("INSERT INTO match_overrides (pattern, provider, external_id) VALUES ('Severance', 'tvmaze', '42')");
    before.$client.close();

    const db = openDatabase(databaseFile, { migrationsFolder: MIGRATIONS });
    databases.push(db);
    expect(getSettings(db)).toMatchObject({ language: "en-US", seriesProvider: "tvmaze", movieProvider: "tmdb" });
    expect(listWatchFolders(db)[0]).toMatchObject({ id: watchFolder.id, options: { provider: "tvmaze", action: "copy" } });
    expect(getJob(db, legacyJob.id)!.config.sourceSnapshot).toBeUndefined();
    expect(listOperations(db)).toHaveLength(1);
    expect(listOverrides(db)).toHaveLength(1);

    const candidate: MediaCandidate = { provider: "tvmaze", id: "42", kind: "series", title: "Severance", year: 2022 };
    const episodes: EpisodeInfo[] = [{ season: 2, episode: 1, title: "Hallo, Frau Cobel" }];
    const legacySearch = vi.fn(async (..._args: Parameters<MetadataProvider["searchSeries"]>) => [candidate]);
    const legacyDetails = vi.fn(async (..._args: Parameters<MetadataProvider["details"]>) => ({ ...candidate, ids: { tmdb: "42" } }));
    const legacyEpisodes = vi.fn(async (..._args: Parameters<MetadataProvider["episodes"]>) => episodes);
    const legacyProvider: MetadataProvider = {
      name: "tvmaze",
      searchMovie: vi.fn(async () => []),
      searchSeries: legacySearch,
      details: legacyDetails,
      episodes: legacyEpisodes,
    };
    const seerrSearch = vi.fn(async (..._args: Parameters<MetadataProvider["searchSeries"]>) => []);
    const seerrDetails = vi.fn(async (..._args: Parameters<MetadataProvider["details"]>) => {
      throw new Error("Seerr must not be called");
    });
    const seerrEpisodes = vi.fn(async (..._args: Parameters<MetadataProvider["episodes"]>) => {
      throw new Error("Seerr must not be called");
    });
    const seerrProvider: MetadataProvider = {
      name: "seerr",
      searchMovie: vi.fn(async () => []),
      searchSeries: seerrSearch,
      details: seerrDetails,
      episodes: seerrEpisodes,
    };
    const provider = vi.fn((settings: Settings, choice?: ProviderChoice) =>
      (choice?.series ?? settings.seriesProvider) === "seerr" ? seerrProvider : legacyProvider,
    );
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const jobs = new JobService({ db, bus: new EventBus(), provider, log, notify: async () => {} });
    let watch: WatchService | undefined;
    try {
      // The prior operation is real and can be undone after the upgrade.
      await jobs.undo({ jobId: legacyJob.id });
      expect(fs.existsSync(legacySource)).toBe(true);
      expect(fs.existsSync(legacyTarget)).toBe(false);
      const history = listOperations(db, { includeUndone: true });
      expect(history).toHaveLength(1);
      expect(history[0]!.undoneAt).not.toBeNull();

      // A new job uses the upgraded settings and the non-Seerr provider spy.
      const manualDirectory = path.join(downloads, "manual");
      const manualSource = path.join(manualDirectory, "Severance.S02E01.mkv");
      fs.mkdirSync(manualDirectory, { recursive: true });
      fs.writeFileSync(manualSource, "upgraded manual");
      const manual = await jobs.create({
        paths: [manualDirectory],
        config: { mode: "media", action: "copy", conflictPolicy: "skip", provider: "tvmaze", targets: { series: media }, autoThreshold: 0 },
      });
      await jobs.idle();
      expect(getJob(db, manual.id)!.status).toBe("ready");
      await jobs.executeNow(manual.id);
      await jobs.idle();
      expect(getJob(db, manual.id)!.status).toBe("done");
      const manualItem = allItems(db, manual.id)[0]!;
      expect(manualItem.state).toBe("done");
      expect(fs.existsSync(manualItem.targetPath!)).toBe(true);
      expect(legacyDetails).toHaveBeenCalled();

      // The watch folder and its missed file both predate the upgrade; catch-up processes them after reopen.
      watch = new WatchService({ db, bus: new EventBus(), jobs, log }, 10);
      expect(await watch.catchUp(watchFolder)).toEqual([watchSource]);
      await watch.flush(watchFolder.id);
      await jobs.idle();
      const upgradedWatch = listJobs(db).find((job) => job.watchFolderId === watchFolder.id)!;
      expect(upgradedWatch).toMatchObject({ kind: "watch", status: "done" });
      expect(upgradedWatch.config.provider).toBe("tvmaze");
      expect(upgradedWatch.config.sourceSnapshot?.series).toBe("tvmaze");
      const watchItem = allItems(db, upgradedWatch.id)[0]!;
      expect(watchItem.state).toBe("done");
      expect(fs.existsSync(watchItem.targetPath!)).toBe(true);

      expect(seerrSearch).not.toHaveBeenCalled();
      expect(seerrDetails).not.toHaveBeenCalled();
      expect(seerrEpisodes).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await watch?.stop();
      await jobs.idle();
    }
  });
});
