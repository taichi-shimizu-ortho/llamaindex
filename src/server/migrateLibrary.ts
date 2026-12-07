// 旧 library.json（Obsidian の 50_coding/llamaindex/library.json）を、50_article-json と共有する
// <DATA_HOME>/library.json へマージする（npm run migrate:library）。
//
// - 旧ファイルの文献キー（本アプリの id）を正本 id に直してから足す。正本の無い旧 article_sets だけの文献はそのまま。
// - folders は id で和集合。同じ id で中身が違えば共有側を残し、差分を報告する。
// - assignments / zoteroLinks / zoteroDates / zoteroFolders は共有側に無いキーだけ足す。値が違えば共有側を残し、衝突として報告する。
// - zoteroSyncedAt は新しい方。知らない最上位キーは共有側に無ければ足す。
// - 書く前に旧ファイルと共有ファイルのバックアップを取る。旧ファイルは消さない。
// - 足す物が無ければ何も書かない（2 回目は何もしない）。
import fs from "node:fs";
import path from "node:path";
import { normalizeLibrary } from "article-ingest/library";
import type { LibraryFolder, LibraryState } from "article-ingest/library";
import { libraryIdMaps } from "./articleHarvester.js";
import { PATHS } from "./config.js";
import { libraryFile, libraryStore, toStoreId } from "./library.js";

const DOCUMENT_MAPS = ["assignments", "zoteroLinks", "zoteroDates", "zoteroFolders"] as const;
type DocumentMap = (typeof DOCUMENT_MAPS)[number];
const KNOWN_KEYS = new Set<string>(["folders", ...DOCUMENT_MAPS, "zoteroSyncedAt"]);
// フォルダの差分として見る項目。createdAt と zoteroVersion は同期のたびに変わりうるので見ない。
const FOLDER_FIELDS = ["name", "parentId", "source", "zoteroKey"] as const;

export interface LibraryCounts {
  folders: number;
  manualFolders: number;
  zoteroFolders: number;
  assignments: number;
  zoteroLinks: number;
  memberships: number;
}

export interface FolderConflict {
  id: string;
  fields: { field: string; shared: unknown; legacy: unknown }[];
}

export interface EntryConflict {
  field: DocumentMap;
  documentId: string;
  shared: unknown;
  legacy: unknown;
}

export interface MergeResult {
  addedFolders: string[];
  added: Record<DocumentMap, number>;
  addedExtraKeys: string[];
  zoteroSyncedAt?: string;
  folderConflicts: FolderConflict[];
  conflicts: EntryConflict[];
  changed: boolean;
}

export interface MigrationReport extends MergeResult {
  dryRun: boolean;
  legacyFile: string;
  sharedFile: string;
  sharedExisted: boolean;
  legacy: LibraryCounts;
  sharedBefore: LibraryCounts;
  sharedAfter: LibraryCounts;
  // 正本 id に直せなかった（旧 article_sets だけの）文献キー。そのまま足す。
  unconverted: string[];
  // 旧ファイルで別々のキーだったが同じ正本 id に寄ったもの。最初の 1 つ（正本 id そのものがあればそれ）を使う。
  merged: { storeId: string; legacyIds: string[] }[];
  backups: string[];
}

export function countLibrary(state: LibraryState): LibraryCounts {
  const zotero = state.folders.filter((folder) => folder.source === "zotero").length;
  return {
    folders: state.folders.length,
    manualFolders: state.folders.length - zotero,
    zoteroFolders: zotero,
    assignments: Object.keys(state.assignments).length,
    zoteroLinks: Object.keys(state.zoteroLinks ?? {}).length,
    memberships: Object.keys(state.zoteroFolders ?? {}).length,
  };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// 旧ファイル（本アプリの id）の文献キーを正本 id に直す。
export function convertLegacy(legacy: LibraryState): {
  state: LibraryState;
  unconverted: string[];
  merged: { storeId: string; legacyIds: string[] }[];
} {
  const { fromStore } = libraryIdMaps();
  const state: LibraryState = { ...legacy };
  const unconverted = new Set<string>();
  const sources = new Map<string, Set<string>>();
  for (const name of DOCUMENT_MAPS) {
    const map = legacy[name] as Record<string, unknown> | undefined;
    if (!map) continue;
    const next: Record<string, unknown> = {};
    // 正本 id そのもののキーを先に入れて、別名のキーより優先する。
    const entries = Object.entries(map).sort(([a], [b]) => Number(toStoreId(b) === b) - Number(toStoreId(a) === a));
    for (const [key, value] of entries) {
      const id = toStoreId(key);
      if (id === key && !fromStore.has(key)) unconverted.add(key);
      if (!sources.has(id)) sources.set(id, new Set());
      sources.get(id)!.add(key);
      if (!(id in next)) next[id] = value;
    }
    (state as Record<string, unknown>)[name] = next;
  }
  const merged = [...sources]
    .filter(([, ids]) => ids.size > 1)
    .map(([storeId, ids]) => ({ storeId, legacyIds: [...ids].sort() }));
  return { state, unconverted: [...unconverted].sort(), merged };
}

// shared（共有側。キーは正本 id）に legacy を足す。shared をその場で書き換える。
export function mergeLibraries(shared: LibraryState, legacy: LibraryState): MergeResult {
  const result: MergeResult = {
    addedFolders: [],
    added: { assignments: 0, zoteroLinks: 0, zoteroDates: 0, zoteroFolders: 0 },
    addedExtraKeys: [],
    folderConflicts: [],
    conflicts: [],
    changed: false,
  };

  const sharedFolders = new Map(shared.folders.map((folder) => [folder.id, folder]));
  for (const folder of legacy.folders) {
    const existing = sharedFolders.get(folder.id);
    if (!existing) {
      shared.folders.push({ ...folder });
      sharedFolders.set(folder.id, folder);
      result.addedFolders.push(folder.name);
      continue;
    }
    const fields = FOLDER_FIELDS
      .filter((field) => !same(existing[field as keyof LibraryFolder], folder[field as keyof LibraryFolder]))
      .map((field) => ({ field, shared: existing[field] ?? null, legacy: folder[field] ?? null }));
    if (fields.length) result.folderConflicts.push({ id: folder.id, fields });
  }

  for (const name of DOCUMENT_MAPS) {
    const from = legacy[name] as Record<string, unknown> | undefined;
    if (!from) continue;
    const to = ((shared as Record<string, unknown>)[name] ??= {}) as Record<string, unknown>;
    for (const [documentId, value] of Object.entries(from)) {
      if (!(documentId in to)) {
        to[documentId] = value;
        result.added[name]++;
      } else if (!same(to[documentId], value)) {
        result.conflicts.push({ field: name, documentId, shared: to[documentId], legacy: value });
      }
    }
  }

  const legacyTime = Date.parse(legacy.zoteroSyncedAt ?? "");
  const sharedTime = Date.parse(shared.zoteroSyncedAt ?? "");
  if (Number.isFinite(legacyTime) && (!Number.isFinite(sharedTime) || legacyTime > sharedTime)) {
    shared.zoteroSyncedAt = legacy.zoteroSyncedAt;
    result.zoteroSyncedAt = legacy.zoteroSyncedAt;
  }

  for (const [key, value] of Object.entries(legacy)) {
    if (KNOWN_KEYS.has(key) || key in shared) continue;
    shared[key] = value;
    result.addedExtraKeys.push(key);
  }

  result.changed = Boolean(
    result.addedFolders.length ||
      Object.values(result.added).some(Boolean) ||
      result.addedExtraKeys.length ||
      result.zoteroSyncedAt,
  );
  return result;
}

// ローカル時刻のファイル名用スタンプ（例 2026-12-07_174738）。
export function localStamp(date = new Date()): string {
  return date.toLocaleString("sv-SE").replace(" ", "_").replace(/:/g, "");
}

function backup(from: string, to: string): string {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  return to;
}

export function migrateLibrary(options: { dryRun?: boolean; legacyFile?: string; now?: Date } = {}): MigrationReport {
  const dryRun = Boolean(options.dryRun);
  const legacyFile = options.legacyFile ?? PATHS.legacyLibraryFile;
  if (!fs.existsSync(legacyFile)) throw new Error(`The old library.json was not found: ${legacyFile}`);
  const legacyApp = normalizeLibrary(JSON.parse(fs.readFileSync(legacyFile, "utf8")));
  const { state: legacy, unconverted, merged } = convertLegacy(legacyApp);

  const sharedExisted = fs.existsSync(libraryFile);
  const before = libraryStore.read();
  const preview = structuredClone(before);
  const plan = mergeLibraries(preview, legacy);
  const report: MigrationReport = {
    ...plan,
    dryRun,
    legacyFile,
    sharedFile: libraryFile,
    sharedExisted,
    legacy: countLibrary(legacyApp),
    sharedBefore: countLibrary(before),
    sharedAfter: countLibrary(normalizeLibrary(preview)),
    unconverted,
    merged,
    backups: [],
  };
  if (dryRun || !plan.changed) return report;

  const stamp = localStamp(options.now);
  report.backups.push(backup(legacyFile, path.join(path.dirname(legacyFile), `library.json.premerge-${stamp}.bak`)));
  if (sharedExisted) {
    report.backups.push(backup(libraryFile, path.join(path.dirname(libraryFile), "backups", `library-${stamp}.json`)));
  }
  let applied = plan;
  const after = libraryStore.update((state) => {
    applied = mergeLibraries(state, legacy);
  });
  return { ...report, ...applied, sharedAfter: countLibrary(after) };
}

function list(values: string[], limit = 30): string {
  if (!values.length) return "(none)";
  const shown = values.slice(0, limit).join(", ");
  return values.length > limit ? `${shown} …and ${values.length - limit} more` : shown;
}

function countLine(label: string, c: LibraryCounts): string {
  return `${label.padEnd(14)} folders ${c.folders} (manual ${c.manualFolders}, Zotero ${c.zoteroFolders}) · ` +
    `assignments ${c.assignments} · Zotero links ${c.zoteroLinks} · memberships ${c.memberships}`;
}

export function formatMigrationReport(report: MigrationReport): string {
  const lines = [
    report.dryRun ? "DRY RUN — nothing was written." : report.changed ? "Merged." : "Nothing to merge; nothing was written.",
    `old file:    ${report.legacyFile}`,
    `shared file: ${report.sharedFile}${report.sharedExisted ? "" : " (new)"}`,
    "",
    countLine("old", report.legacy),
    countLine("shared before", report.sharedBefore),
    countLine(report.dryRun ? "shared after*" : "shared after", report.sharedAfter),
    "",
    `folders added (${report.addedFolders.length}): ${list(report.addedFolders)}`,
    `added: assignments ${report.added.assignments}, Zotero links ${report.added.zoteroLinks}, ` +
      `Zotero dates ${report.added.zoteroDates}, memberships ${report.added.zoteroFolders}`,
  ];
  if (report.addedExtraKeys.length) lines.push(`other keys added: ${report.addedExtraKeys.join(", ")}`);
  if (report.zoteroSyncedAt) lines.push(`zoteroSyncedAt → ${report.zoteroSyncedAt}`);
  lines.push(`kept as-is (only in article_sets, ${report.unconverted.length}): ${list(report.unconverted)}`);
  if (report.merged.length) {
    lines.push(`several old keys for one paper (${report.merged.length}):`);
    for (const entry of report.merged) lines.push(`  ${entry.storeId} ← ${entry.legacyIds.join(", ")}`);
  }
  lines.push(`folder conflicts — shared kept (${report.folderConflicts.length}):`);
  for (const conflict of report.folderConflicts) {
    const fields = conflict.fields.map((f) => `${f.field}: shared ${JSON.stringify(f.shared)} / old ${JSON.stringify(f.legacy)}`);
    lines.push(`  ${conflict.id}: ${fields.join("; ")}`);
  }
  lines.push(`entry conflicts — shared kept (${report.conflicts.length}):`);
  for (const conflict of report.conflicts) {
    lines.push(`  ${conflict.field} ${conflict.documentId}: shared ${JSON.stringify(conflict.shared)} / old ${JSON.stringify(conflict.legacy)}`);
  }
  if (report.backups.length) lines.push("", "backups:", ...report.backups.map((file) => `  ${file}`));
  return lines.join("\n");
}
