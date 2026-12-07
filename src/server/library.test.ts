import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Zotero 同期（article-ingest/zotero）を本アプリの id で使えること。モックの Zotero ローカル API を立てる。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "library-test-"));
const dataHome = path.join(root, "article-json");
process.env.OBSIDIAN_DIR = root;
process.env.ARTICLE_JSON_DATA_HOME = dataHome;

const { libraryFile, readLibrary, syncZotero, zoteroStatus } = await import("./library.js");

const articlesDir = path.join(dataHome, "articles");
fs.mkdirSync(articlesDir, { recursive: true });
fs.writeFileSync(path.join(articlesDir, "10-1000-alpha.json"), JSON.stringify({
  id: "10-1000-alpha",
  aliases: ["Alpha2020"],
  meta: { doi: "10.1000/alpha", title: "Alpha", authors: [], keywords: [], funding: [], year: "2020" },
  abstract: [], sections: [], figures: [], tables: [], references: [], warnings: [],
  source: { flavor: "jats", file: "alpha.xml", parsedAt: "2026-12-07T00:00:00.000Z" },
}));

const collections = [{ key: "COLL1", version: 1, data: { key: "COLL1", version: 1, name: "Hip", parentCollection: false } }];
const items: Record<string, unknown> = {
  ITEMA: { key: "ITEMA", version: 1, data: { key: "ITEMA", version: 1, itemType: "journalArticle", title: "Alpha", DOI: "10.1000/alpha", dateAdded: "2026-01-01T00:00:00Z", collections: ["COLL1"] } },
};
const broken = "BROKEN";

const zotero = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const json = (body: unknown, total: number) => {
    res.writeHead(200, { "Content-Type": "application/json", "Total-Results": String(total) });
    res.end(JSON.stringify(body));
  };
  if (url.pathname.endsWith("/collections")) return json(collections, collections.length);
  if (url.pathname.endsWith("/items/top") && url.searchParams.get("format") === "keys") {
    const keys = [...Object.keys(items), broken];
    res.writeHead(200, { "Content-Type": "text/plain", "Total-Results": String(keys.length) });
    return res.end(keys.join("\n"));
  }
  if (url.pathname.endsWith("/items/top")) {
    const keys = (url.searchParams.get("itemKey") ?? "").split(",");
    // 添付の保存先が切れているアイテムは Zotero が 500 を返す（バッチごと）。
    if (keys.includes(broken)) {
      res.writeHead(500);
      return res.end("error");
    }
    return json(keys.map((key) => items[key]).filter(Boolean), keys.length);
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => zotero.listen(0, "127.0.0.1", resolve));
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${(zotero.address() as AddressInfo).port}/api/users/0`;
after(() => {
  zotero.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test("Zotero sync writes canonical ids and reports app ids", async () => {
  const { library, report } = await syncZotero();
  assert.deepEqual(report.matched.map((m) => m.documentId), ["Alpha2020"]);
  assert.deepEqual(report.unreadable, [broken]);
  assert.equal(report.unreadableTotal, 1);
  assert.equal(library.assignments.Alpha2020, "z_COLL1");

  const shared = JSON.parse(fs.readFileSync(libraryFile, "utf8"));
  assert.deepEqual(shared.assignments, { "10-1000-alpha": "z_COLL1" });
  assert.deepEqual(shared.zoteroLinks, { "10-1000-alpha": "ITEMA" });
  assert.deepEqual(readLibrary().zoteroFolders, { Alpha2020: ["z_COLL1"] });
});

test("an unreachable Zotero gives the Japanese hint", async () => {
  const base = process.env.ZOTERO_API_BASE;
  process.env.ZOTERO_API_BASE = "http://127.0.0.1:9/api/users/0";
  try {
    await assert.rejects(syncZotero({ dryRun: true }), /Zotero に接続できません/);
    const status = await zoteroStatus();
    assert.equal(status.available, false);
    assert.match(status.error ?? "", /Zotero に接続できません/);
  } finally {
    process.env.ZOTERO_API_BASE = base;
  }
});
