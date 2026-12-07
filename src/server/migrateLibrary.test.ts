import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// 旧 library.json を共有の <DATA_HOME>/library.json へマージする（npm run migrate:library）。
// 実データは読まない：OBSIDIAN_DIR と ARTICLE_JSON_DATA_HOME を一時フォルダにする。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-library-test-"));
const dataHome = path.join(root, "article-json");
process.env.OBSIDIAN_DIR = root;
process.env.ARTICLE_JSON_DATA_HOME = dataHome;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { PATHS } = await import("./config.js");
const { assignDocument, libraryFile, readLibrary } = await import("./library.js");
const { migrateLibrary } = await import("./migrateLibrary.js");

const articlesDir = path.join(dataHome, "articles");
fs.mkdirSync(articlesDir, { recursive: true });
fs.mkdirSync(PATHS.articleOutputDir, { recursive: true });

const canonical = (id: string, doi: string, aliases: string[]) => ({
  id,
  aliases,
  meta: { doi, title: `Title ${id}`, authors: [], keywords: [], funding: [], year: "2020" },
  abstract: [],
  sections: [],
  figures: [],
  tables: [],
  references: [],
  warnings: [],
  source: { flavor: "jats", file: `${id}.xml`, parsedAt: "2026-12-07T00:00:00.000Z" },
});
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

// Alpha2020 / Beta2021 は正本にある（正本 id は DOI 由来）。Legacy2019 は旧 article_sets だけ。
writeJson(path.join(articlesDir, "10-1000-alpha.json"), canonical("10-1000-alpha", "10.1000/alpha", ["Alpha2020"]));
writeJson(path.join(articlesDir, "10-1000-beta.json"), canonical("10-1000-beta", "10.1000/beta", ["Beta2021"]));
writeJson(path.join(PATHS.articleOutputDir, "Legacy2019.json"), { id: "Legacy2019", title: "Legacy", sections: [] });

const created = "2026-11-01T00:00:00.000Z";
const legacyLibrary = {
  folders: [
    { id: "f_wiley", name: "Wiley・Arthroscopy系", parentId: null, createdAt: created },
    { id: "f_sage", name: "SAGE・AJSM系", parentId: null, createdAt: created },
    { id: "z_AAA", name: "Old name", parentId: null, createdAt: created, source: "zotero", zoteroKey: "AAA" },
  ],
  assignments: { Alpha2020: "f_wiley", "10-1000-beta": "z_AAA", Legacy2019: "f_sage" },
  zoteroLinks: { Alpha2020: "ITEMA", "10-1000-beta": "ITEMB" },
  zoteroDates: { Alpha2020: "2026-01-01T00:00:00Z" },
  zoteroFolders: { "10-1000-beta": ["z_AAA"] },
  zoteroSyncedAt: "2026-11-30T15:22:15.766Z",
};
// 50_article-json で先に Zotero 同期していた共有ファイル。
const sharedLibrary = {
  folders: [
    { id: "z_AAA", name: "Renamed in Zotero", parentId: null, createdAt: created, source: "zotero", zoteroKey: "AAA" },
    { id: "f_article_json", name: "From article-json", parentId: null, createdAt: created },
  ],
  assignments: { "10-1000-beta": "f_article_json" },
  zoteroLinks: { "10-1000-beta": "ITEMB" },
  zoteroSyncedAt: "2026-12-01T00:00:00.000Z",
  futureKey: { kept: true },
};
writeJson(PATHS.legacyLibraryFile, legacyLibrary);
writeJson(libraryFile, sharedLibrary);
const legacyText = fs.readFileSync(PATHS.legacyLibraryFile, "utf8");
const now = new Date(2026, 11, 7, 18, 30, 0);
const readShared = () => JSON.parse(fs.readFileSync(libraryFile, "utf8"));

test("the shared library lives under DATA_HOME, not next to the old file", () => {
  assert.equal(libraryFile, path.join(dataHome, "library.json"));
  assert.notEqual(libraryFile, PATHS.legacyLibraryFile);
});

test("a dry run reports the merge and writes nothing", () => {
  const sharedText = fs.readFileSync(libraryFile, "utf8");
  const report = migrateLibrary({ dryRun: true, now });
  assert.equal(report.dryRun, true);
  assert.equal(report.changed, true);
  assert.deepEqual(report.unconverted, ["Legacy2019"]);
  assert.equal(fs.readFileSync(libraryFile, "utf8"), sharedText);
  assert.deepEqual(report.backups, []);
  assert.deepEqual(fs.readdirSync(path.dirname(PATHS.legacyLibraryFile)).filter((f) => f.includes("premerge")), []);
});

test("merging converts alias keys to canonical ids, unions folders, and keeps the shared side on conflicts", () => {
  const report = migrateLibrary({ now });
  const shared = readShared();

  // 手動フォルダは和集合。Zotero 由来の z_AAA は同じ id なので重複せず、共有側の名前が残る。
  assert.deepEqual(shared.folders.map((f: { id: string }) => f.id).sort(), ["f_article_json", "f_sage", "f_wiley", "z_AAA"]);
  assert.equal(shared.folders.find((f: { id: string }) => f.id === "z_AAA").name, "Renamed in Zotero");
  assert.deepEqual(report.folderConflicts, [{ id: "z_AAA", fields: [{ field: "name", shared: "Renamed in Zotero", legacy: "Old name" }] }]);

  // 別名（Alpha2020）は正本 id に、正本の無い Legacy2019 はそのまま。
  assert.deepEqual(shared.assignments, { "10-1000-beta": "f_article_json", "10-1000-alpha": "f_wiley", Legacy2019: "f_sage" });
  assert.deepEqual(shared.zoteroLinks, { "10-1000-beta": "ITEMB", "10-1000-alpha": "ITEMA" });
  assert.deepEqual(shared.zoteroDates, { "10-1000-alpha": "2026-01-01T00:00:00Z" });
  assert.deepEqual(shared.zoteroFolders, { "10-1000-beta": ["z_AAA"] });
  // 衝突は共有側を残して報告する。同じ値（zoteroLinks の ITEMB）は衝突にしない。
  assert.deepEqual(report.conflicts, [{ field: "assignments", documentId: "10-1000-beta", shared: "f_article_json", legacy: "z_AAA" }]);
  // 新しい方の zoteroSyncedAt、知らない最上位キーは残る。
  assert.equal(shared.zoteroSyncedAt, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(shared.futureKey, { kept: true });

  // 旧ファイルはそのまま。旧ファイルと共有ファイルのバックアップができる。
  assert.equal(fs.readFileSync(PATHS.legacyLibraryFile, "utf8"), legacyText);
  const legacyBackup = path.join(path.dirname(PATHS.legacyLibraryFile), "library.json.premerge-2026-12-07_183000.bak");
  const sharedBackup = path.join(dataHome, "backups", "library-2026-12-07_183000.json");
  assert.deepEqual(report.backups, [legacyBackup, sharedBackup]);
  assert.equal(fs.readFileSync(legacyBackup, "utf8"), legacyText);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedBackup, "utf8")), sharedLibrary);

  // 本アプリからは本アプリの id で見える。
  const library = readLibrary();
  assert.deepEqual(library.assignments, { Beta2021: "f_article_json", Alpha2020: "f_wiley", Legacy2019: "f_sage" });
  assert.deepEqual(library.zoteroFolders, { Beta2021: ["z_AAA"] });
});

test("running the migration again changes nothing", () => {
  const before = fs.readFileSync(libraryFile, "utf8");
  const backups = fs.readdirSync(path.join(dataHome, "backups"));
  const report = migrateLibrary({ now: new Date(2026, 11, 7, 19, 0, 0) });
  assert.equal(report.changed, false);
  assert.deepEqual(report.backups, []);
  assert.equal(fs.readFileSync(libraryFile, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.join(dataHome, "backups")), backups);
});

test("the app writes canonical ids into the shared file", () => {
  assignDocument("Alpha2020", "f_sage");
  assert.equal(readShared().assignments["10-1000-alpha"], "f_sage");
  assert.equal(readShared().assignments.Alpha2020, undefined);
  assert.equal(readLibrary().assignments.Alpha2020, "f_sage");
});
