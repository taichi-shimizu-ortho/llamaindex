// ドキュメント選択画面のフォルダ構成（library.json）。
//
// 本体は article-ingest の共通モジュールで、50_article-json と同じ <DATA_HOME>/library.json を読み書きする。
// ここはその薄いアダプタ:
//   - 共有ファイルの文献キーは正本 id。本アプリの id（旧 id / aliases[0] / 正本 id）とは読み書きの境界で変換する。
//     呼び出し側（server.ts・corpusMcp.ts・corpusRag.ts・scripts/* など）は本アプリの id のまま使う。
//   - 正本の無い旧 article_sets だけの文献は、本アプリの id をそのままキーにする。
//   - Zotero 同期（article-ingest/zotero）も、文献一覧とレポートの id をここで変換する。
// 旧ファイル（PATHS.legacyLibraryFile）は npm run migrate:library の入力としてだけ使い、ここでは読まない。
import { createLibraryStore, descendantIds, renameDocumentInState } from "article-ingest/library";
import type { LibraryFolder, LibraryState } from "article-ingest/library";
import {
  syncZotero as syncZoteroShared,
  zoteroStatus as zoteroStatusShared,
  ZoteroUnavailableError,
} from "article-ingest/zotero";
import type { ZoteroStatus, ZoteroSyncReport } from "article-ingest/zotero";
import { libraryIdMaps, listArticleSets } from "./articleHarvester.js";
import type { LibraryIdMaps } from "./articleHarvester.js";

export { descendantIds };
export type { LibraryFolder, LibraryState, ZoteroStatus, ZoteroSyncReport };

// 文献 id をキーに持つ項目。
const DOCUMENT_MAPS = ["assignments", "zoteroLinks", "zoteroDates", "zoteroFolders"] as const;

// libraryIdMaps() は呼ぶたびに論文ファイルを全部 stat する（Dropbox 上だと数 ms 単位）ので、
// 1 回の読み書きで文献キーの数だけ呼ばないよう、同じ同期処理の間は同じ表を使い回す。
let idMapsSnapshot: LibraryIdMaps | null = null;
function idMaps(): LibraryIdMaps {
  if (!idMapsSnapshot) {
    idMapsSnapshot = libraryIdMaps();
    setImmediate(() => {
      idMapsSnapshot = null;
    });
  }
  return idMapsSnapshot;
}

// 本アプリの id（または正本の別名）→ 共有ファイルのキー（正本 id）。
export function toStoreId(id: string): string {
  return idMaps().toStore.get(id) ?? id;
}

// 共有ファイルのキー → 本アプリの id。
export function fromStoreId(id: string): string {
  return idMaps().fromStore.get(id) ?? id;
}

const store = createLibraryStore({ resolveId: toStoreId });
// キーを変換しないストア（同じファイル）。renameDocument でファイル上の古いキーを書き換えるのに使う。
const rawStore = createLibraryStore({ file: store.file });

// 共有ファイルの場所（<DATA_HOME>/library.json）。
export const libraryFile = store.file;
export { store as libraryStore };

// 文献キーを付け替えた複製を返す。同じキーに 2 つ寄ったら、もとからそのキーだったものを残す。
function rekey(state: LibraryState, convert: (id: string) => string): LibraryState {
  const out: LibraryState = { ...state };
  for (const name of DOCUMENT_MAPS) {
    const map = state[name] as Record<string, unknown> | undefined;
    if (!map) continue;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(map)) if (convert(key) === key) next[key] = value;
    for (const [key, value] of Object.entries(map)) {
      const id = convert(key);
      if (!(id in next)) next[id] = value;
    }
    (out as Record<string, unknown>)[name] = next;
  }
  return out;
}

// 共有ファイルの形（キーは正本 id）→ 本アプリの形。
export function toAppState(state: LibraryState): LibraryState {
  return rekey(state, fromStoreId);
}

// 本アプリの形 → 共有ファイルの形。
export function toStoreState(state: LibraryState): LibraryState {
  return rekey(state, toStoreId);
}

export function readLibrary(): LibraryState {
  return toAppState(store.read());
}

// 全置換。同期の途中で相手のアプリが書いた分を消さないよう、普段は個別の操作（createFolder など）を使う。
export function writeLibrary(state: LibraryState): LibraryState {
  return toAppState(store.write(toStoreState(state)));
}

// 指定したフォルダと、その子フォルダに入っている文献。
function documentIdsIn(state: LibraryState, folderIds: string[]): Set<string> {
  const scope = new Set(folderIds.flatMap((id) => [...descendantIds(state, id)]));
  return new Set([...Object.keys(state.assignments), ...Object.keys(state.zoteroFolders ?? {})]
    .filter((id) => scope.has(state.assignments[id]) || state.zoteroFolders?.[id]?.some((folder) => scope.has(folder))));
}

export function rxfp1DocumentIds(state = readLibrary()): Set<string> {
  return documentIdsIn(state, state.folders.filter((folder) => folder.name.toLowerCase() === "rxfp1").map((folder) => folder.id));
}

export function folderDocuments(folderId: string, state = readLibrary()): { name: string; ids: Set<string> } | undefined {
  const folder = state.folders.find((item) => item.id === folderId);
  return folder && { name: folder.name, ids: documentIdsIn(state, [folder.id]) };
}

export function createFolder(name: unknown, parentId: unknown): LibraryState {
  return toAppState(store.createFolder(name, parentId));
}

export function renameFolder(id: unknown, name: unknown): LibraryState {
  return toAppState(store.renameFolder(id, name));
}

export function moveFolder(id: unknown, parentId: unknown): LibraryState {
  return toAppState(store.moveFolder(id, parentId));
}

export function deleteFolder(id: unknown): LibraryState {
  return toAppState(store.deleteFolder(id));
}

// folderId が空なら未分類に戻す。
export function assignDocument(docId: unknown, folderId: unknown): LibraryState {
  return toAppState(store.assignDocument(docId, folderId));
}

// 文献の id を付け替える（原稿 → 出版版で引用キーが変わったとき）。振り分けと Zotero の対応を移し、移した項目名を返す。
// 出版後は原稿の id も出版版の正本 id に寄るので、正本 id で見れば移す物は無いことが多い。
// それでもファイルに残っている古いキー（原稿の正本 id など）は出版版の正本 id に書き換えて、
// 50_article-json からも同じ文献として見えるようにする。write=false なら書かずに結果だけ返す。
export function renameDocument(from: string, to: string, write = true): string[] {
  const source = toStoreId(from);
  const target = toStoreId(to);
  const moved = new Set<string>();
  const apply = (state: LibraryState) => {
    const keys = new Set<string>([from, source]);
    for (const name of DOCUMENT_MAPS) {
      for (const key of Object.keys((state[name] as Record<string, unknown> | undefined) ?? {})) {
        const id = toStoreId(key);
        if (id === source || id === target) keys.add(key);
      }
    }
    keys.delete(target);
    for (const key of keys) for (const name of renameDocumentInState(state, key, target).moved) moved.add(name);
  };
  if (write) rawStore.update(apply);
  else apply(rawStore.read());
  return [...moved];
}

/* ------------------------------------------------------------------ *
 * Zotero 同期（article-ingest/zotero）
 * ------------------------------------------------------------------ */

function zoteroUnavailableMessage(base: string): string {
  // 未起動・通信許可オフのどちらも接続拒否として出るので、UI で次の手が分かる文面にする。
  return `Zotero に接続できません（${base}）。Zotero 7 を起動し、設定 > 詳細 で ` +
    "「他のアプリケーションがこのコンピュータ上の Zotero と通信することを許可」を有効にしてください。";
}

// 接続できないときも throw せず available=false を返す（画面の状態表示用）。
export async function zoteroStatus(): Promise<ZoteroStatus> {
  const status = await zoteroStatusShared({ store });
  if (!status.available && /^Cannot connect to Zotero/.test(status.error ?? "")) {
    return { ...status, error: zoteroUnavailableMessage(status.base) };
  }
  return status;
}

function appReport(report: ZoteroSyncReport): ZoteroSyncReport {
  return {
    ...report,
    moved: report.moved.map((entry) => ({ ...entry, documentId: fromStoreId(entry.documentId) })),
    matched: report.matched.map((entry) => ({ ...entry, documentId: fromStoreId(entry.documentId) })),
    multiCollection: report.multiCollection.map((entry) => ({ ...entry, documentId: fromStoreId(entry.documentId) })),
  };
}

// Zotero から読んだ内容でフォルダ構成を作り直す。dryRun なら書かずにレポートだけ返す。
export async function syncZotero(options: { dryRun?: boolean } = {}): Promise<{
  library: LibraryState;
  report: ZoteroSyncReport;
}> {
  const documents = listArticleSets().map((set) => ({
    id: toStoreId(set.id),
    title: set.title ?? "",
    doi: set.doi ?? "",
  }));
  try {
    const { library, report } = await syncZoteroShared({ documents, store, dryRun: Boolean(options.dryRun) });
    return { library: toAppState(library), report: appReport(report) };
  } catch (e) {
    if (e instanceof ZoteroUnavailableError) throw new Error(zoteroUnavailableMessage(e.base), { cause: e });
    throw e;
  }
}
