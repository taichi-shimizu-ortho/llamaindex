// 主論文JSON（ドキュメント）と参照文献JSONの対応付け、表示用の整形。
import type { ArticleSetSummary, LibraryFolder, LibraryState, ReferenceSetSummary } from "./types.js";

// 一覧や見出しに出す短い名前。正本から読む論文は著者と年から作った名前、無ければ id。
export function shortName(set: { id: string; authorYear?: string }): string {
  return set.authorYear ?? set.id;
}

// 取り込み時に付く連番サフィックス（-2 など）を落として同一論文を突き合わせる。
// AuthorYear の id だけが対象。DOI 由来の id は「-<数字>」で終わるのが普通なので、落とすと別の論文と混ざる。
export function datasetBaseId(id: string): string {
  return id.replace(/^(.*[A-Za-z]\d{4})-\d{1,2}$/, "$1");
}

export function matchingReferenceSet(
  articleId: string,
  summaries: ReferenceSetSummary[],
): ReferenceSetSummary | undefined {
  const exact = summaries.find((set) => set.id === articleId);
  if (exact) return exact;
  const baseId = datasetBaseId(articleId);
  return summaries
    .filter((set) => datasetBaseId(set.id) === baseId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

export function documentLabel(set: { title?: string; id: string }): string {
  return set.title?.trim() || set.id;
}

function authorSurname(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  const suffixRe = /^(jr|sr|ii|iii|iv|md|phd|msc|frcs|mba|do|dds|dvm)\.?$/i;
  // 出版社メタデータ（Frontiers / MDPI 等）の "Family, Given" 形式はカンマの前が姓。
  // ただし "John Smith, Jr." のようにカンマ後ろが称号サフィックスのみの場合は前半の末尾単語を姓とする。
  if (trimmed.includes(",")) {
    const [before, after = ""] = trimmed.split(",", 2).map((s) => s.trim());
    if (before && !suffixRe.test(after)) return before;
    return before.split(/\s+/).filter((part) => !suffixRe.test(part)).at(-1) ?? "";
  }
  return trimmed.split(/\s+/).filter((part) => !suffixRe.test(part)).at(-1) ?? "";
}

// どこから読んだ論文か。正本（article-ingest）なら正本 id、そうでなければ article_sets/ の取り込み経路。
export function sourceLabel(set: { canonicalId?: string; extractionSource?: string }): { text: string; title: string } {
  if (set.canonicalId) {
    return { text: `canonical ${set.canonicalId}`, title: `Read from the shared article JSON (${set.extractionSource ?? "article-json"})` };
  }
  return { text: `article_sets${set.extractionSource ? ` · ${set.extractionSource}` : ""}`, title: "Read from article_sets/ (not migrated to the shared article JSON)" };
}

// 「Altschuler et al., 2026」形式。著者が取れていない論文は id（取り込み時の AuthorYear）で代用する。
export function authorYearLabel(set: { id: string; authors?: string[]; year?: string }): string {
  const surnames = (set.authors ?? []).map(authorSurname).filter(Boolean);
  if (!surnames.length) return set.id;
  const who =
    surnames.length === 1 ? surnames[0] : surnames.length === 2 ? `${surnames[0]} & ${surnames[1]}` : `${surnames[0]} et al.`;
  const year = set.year?.match(/\d{4}/)?.[0];
  return year ? `${who}, ${year}` : who;
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString();
}

export function cleanDoi(value: string | undefined): string {
  return (value ?? "")
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "");
}

// カードや詳細に表示する論文リンク。DOI があれば doi.org リンクに統一し、無ければ sourceUrl を使う。
export function documentSourceLink(set: {
  doi?: string;
  sourceUrl?: string;
}): { href: string; label: string; isDoi: boolean } | null {
  const doi = cleanDoi(set.doi);
  if (doi) return { href: `https://doi.org/${doi}`, label: `doi:${doi}`, isDoi: true };
  const url = (set.sourceUrl ?? "").trim();
  if (url) return { href: url, label: url, isDoi: false };
  return null;
}

// ---- フォルダツリー ----

export function childFolders(folders: LibraryFolder[], parentId: string | null): LibraryFolder[] {
  return folders
    .filter((folder) => (folder.parentId ?? null) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function folderDescendants(folders: LibraryFolder[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const folder of folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        added = true;
      }
    }
  }
  return ids;
}

export function folderPath(folders: LibraryFolder[], id: string): string {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const names: string[] = [];
  let current = byId.get(id);
  const guard = new Set<string>();
  while (current && !guard.has(current.id)) {
    guard.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return names.join(" / ");
}

// フォルダ選択セレクト用に、ツリーを深さ付きの一次元配列へ展開する。
export function flattenFolders(
  folders: LibraryFolder[],
  parentId: string | null = null,
  depth = 0,
): { folder: LibraryFolder; depth: number }[] {
  return childFolders(folders, parentId).flatMap((folder) => [
    { folder, depth },
    ...flattenFolders(folders, folder.id, depth + 1),
  ]);
}

// 文献が入っているフォルダすべて。置き場所（assignments）に加え、Zotero で複数コレクションに
// 入っている文献はそのすべてに属するものとして扱う（Zotero のサイドバーと同じ見え方にする）。
export function documentFolderIds(library: LibraryState, documentId: string): string[] {
  const ids = new Set(library.zoteroFolders?.[documentId] ?? []);
  const primary = library.assignments[documentId];
  if (primary) ids.add(primary);
  return [...ids];
}

// 指定フォルダに属するドキュメント。includeSubfolders で子孫フォルダの分も含める。
export function documentsInFolder(
  sets: ArticleSetSummary[],
  library: LibraryState,
  folderId: string,
  includeSubfolders: boolean,
): ArticleSetSummary[] {
  const targets = includeSubfolders ? folderDescendants(library.folders, folderId) : new Set([folderId]);
  return sets.filter((set) => documentFolderIds(library, set.id).some((id) => targets.has(id)));
}

// RAG 画面・保存する md に出すスコープ名。
export function scopeLabel(folders: LibraryFolder[], folderId: string, includeSubfolders: boolean): string {
  const path = folderPath(folders, folderId) || folderId;
  const hasChildren = folders.some((folder) => folder.parentId === folderId);
  return `Folder: ${path}${includeSubfolders && hasChildren ? " (with subfolders)" : ""}`;
}
