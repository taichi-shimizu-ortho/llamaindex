import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// 原稿（manuscript）が一覧に種別付きで出ること、出版版へ移したら原稿が消えて古い id が出版版に解決されること、
// library.json の割り当てが新しい id に移ることを確かめる。実データは読まない。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "manuscript-test-"));
process.env.OBSIDIAN_DIR = root;
process.env.ARTICLE_JSON_DATA_HOME = path.join(root, "article-json");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { PATHS } = await import("./config.js");
const { listArticleSets, loadArticleSet, resolveArticleId } = await import("./articleHarvester.js");
const { readLibrary, writeLibrary, renameDocument } = await import("./library.js");
const { markManuscript, publishManuscript } = await import("article-ingest/manuscript");

const dir = path.join(root, "article-json", "articles");
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(PATHS.articleOutputDir, { recursive: true });

const para = (id: string, text: string) => ({ id, text, marks: [], refIds: [], figIds: [], tableIds: [], sentences: [] });
const article = (id: string, doi: string | undefined) => ({
  id,
  meta: { ...(doi ? { doi } : {}), title: `Title ${id}`, authors: [], keywords: [], funding: [], year: "2026" },
  abstract: [],
  sections: [{ id: "s1", title: "Introduction", level: 1, type: "introduction", paragraphs: [para("p1", `Body of ${id}.`)], sections: [] }],
  figures: [],
  tables: [],
  references: [],
  warnings: [],
  source: { flavor: "jats", file: `${id}.xml`, parsedAt: "2026-11-27T00:00:00.000Z" },
});
const write = (id: string, data: unknown) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(data, null, 2) + "\n");

write("ms-career", article("ms-career", undefined));
markManuscript("ms-career", dir);
writeLibrary({ folders: [{ id: "f1", name: "Career", parentId: null, createdAt: "2026-11-27T00:00:00.000Z" }], assignments: { "ms-career": "f1" } });

test("a manuscript is listed with the manuscript type", () => {
  const row = listArticleSets().find((s) => s.id === "ms-career");
  assert.ok(row);
  assert.equal(row.articleType, "manuscript");
  assert.equal(loadArticleSet("ms-career").articleTypeSource, "manual");
});

test("after publishing, the manuscript leaves the list and its id resolves to the published article", () => {
  write("10-1177-career", article("10-1177-career", "10.1177/career"));
  const plan = publishManuscript("ms-career", "10-1177-career", { key: "Murata2027", dir });
  assert.equal(plan.previousPrimary, "ms-career");
  assert.equal(plan.nextPrimary, "Murata2027");
  const moved = renameDocument(plan.previousPrimary, plan.nextPrimary);
  assert.deepEqual(moved, ["assignments"]);

  const ids = listArticleSets().map((s) => s.id);
  assert.deepEqual(ids, ["Murata2027"]);
  assert.equal(resolveArticleId("ms-career"), "Murata2027");
  assert.equal(loadArticleSet("Murata2027").canonicalId, "10-1177-career");
  assert.deepEqual(readLibrary().assignments, { Murata2027: "f1" });
});
