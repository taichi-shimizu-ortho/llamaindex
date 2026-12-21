// CLI 取り込み（npm run ingest / ingest:offline）で共有するファイル操作と Zotero 登録。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchCollections, fetchItems } from "article-ingest/zotero";
import type { ZoteroItem } from "article-ingest/zotero";
import { doiKey as normalizeDoi } from "../../src/server/canonicalStore.js";
import { addToZotero as saveToZotero, resolveTarget, zoteroItemFromDoi } from "article-ingest/zoteroAdd";
import type { ZoteroTarget } from "article-ingest/zoteroAdd";

// MHTML を落とす場所。Dropbox の「デスクトップとダウンロード」同期を使っている Mac では
// ~/Library/CloudStorage/Dropbox/Mac (2)/Downloads が実体になる。INGEST_DOWNLOADS_DIR で差し替え可。
export function downloadsDir(): string {
  if (process.env.INGEST_DOWNLOADS_DIR) return process.env.INGEST_DOWNLOADS_DIR;
  const home = os.homedir();
  const candidates = [path.join(home, "Library", "CloudStorage", "Dropbox", "Mac (2)", "Downloads"), path.join(home, "Downloads")];
  return candidates.find((dir) => fs.existsSync(dir)) ?? candidates[candidates.length - 1];
}

// ~/Dropbox は ~/Library/CloudStorage/Dropbox へのシンボリックリンクなので、パス文字列ではなく実体で比べる
export function isSameFile(a: string, b: string): boolean {
  if (!fs.existsSync(b)) return false;
  return fs.realpathSync(a) === fs.realpathSync(b);
}

export function isInside(file: string, dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// 移動は rename、別ボリューム（Dropbox ↔ ローカル）なら copy + unlink にする。
export function moveFile(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (e: any) {
    if (e?.code !== "EXDEV") throw e;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}

export interface ZoteroContext {
  target: ZoteroTarget;
  collectionNames: Map<string, string>;
  items: ZoteroItem[];
}

export async function zoteroContext(collection: string): Promise<ZoteroContext> {
  const target = await resolveTarget(collection);
  const collections = await fetchCollections();
  return {
    target,
    collectionNames: new Map(collections.map((c) => [c.key, c.name])),
    items: (await fetchItems()).items,
  };
}

function findByDoi(items: ZoteroItem[], doi: string): ZoteroItem | undefined {
  return items.find((item) => normalizeDoi(item.doi) === doi);
}

// Zotero への書き込みは article-ingest/zoteroAdd が行う（書き込む場所を 1 つにするため）。
// DOI で Zotero に登録して指定コレクションへ入れる。同じ DOI が既にあれば登録しない。
export async function addToZotero(doi: string, ctx: ZoteroContext, dryRun: boolean) {
  doi = normalizeDoi(doi);
  const existing = findByDoi(ctx.items, doi);
  if (existing) {
    const names = existing.collections.map((key) => ctx.collectionNames.get(key) ?? key);
    console.log(`  Zotero: already in library (${existing.key}; ${names.join(", ") || "no collection"})`);
    if (!existing.collections.includes(ctx.target.key)) {
      console.log(`  Zotero: ⚠ not in "${ctx.target.path}". Add it to the collection in Zotero by hand (the connector cannot edit existing items).`);
    }
    return;
  }
  const item = await zoteroItemFromDoi(doi);
  if (dryRun) {
    console.log(`  Zotero: would add "${item.title}" to "${ctx.target.path}"`);
    return;
  }
  const saved = await saveToZotero({ doi, title: item.title }, item, ctx.target);
  ctx.items.push(saved);
  console.log(`  Zotero: added ${saved.key} to "${ctx.target.path}"`);
}
