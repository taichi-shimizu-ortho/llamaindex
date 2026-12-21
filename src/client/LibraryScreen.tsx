// ドキュメント選択・取り込み画面。
// フォルダ分けは Zotero コレクションに一元化し、未出版原稿（Manuscript）のみ別枠で管理する。
// 基本はフォルダ（Zotero コレクション）単位で「Ask this folder」、細かく足し引きしたいときはチェックで選ぶ。
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "./api.js";
import type { ImportRequest } from "./api.js";
import {
  childFolders,
  documentFolderIds,
  documentLabel,
  documentSourceLink,
  documentsInFolder,
  folderPath,
  formatDate,
  isManuscriptArticle,
  manuscriptArticles,
  matchingReferenceSet,
  shortName,
  sourceLabel,
  unfiledArticles,
  zoteroFoldersOnly,
} from "./documents.js";
import type {
  ArticleSetSummary,
  CorpusScope,
  ImportReport,
  LibraryFolder,
  LibraryState,
  ReferenceSetSummary,
} from "./types.js";
import { ArticleTypeBadge } from "./ArticleTypeBadge.js";
import { JournalMetricsBadges } from "./JournalMetricsBadges.js";
import { ZoteroPanel } from "./ZoteroPanel.js";

// corpus RAG が想定する本数の上限。超えても検索はできるが、ボタンで注意を出す。
const CORPUS_SOFT_LIMIT = 30;

// 左ペインで選択中の絞り込み。Zotero フォルダIDそのものも入る。
type FolderView = "all" | "manuscripts" | "unfiled" | string;

interface LibraryScreenProps {
  articleSets: ArticleSetSummary[];
  referenceSets: ReferenceSetSummary[];
  library: LibraryState;
  // RAG の対象（corpus）に入っている論文
  selectedIds: string[];
  // フォルダ単位で対象にしているときのスコープ（手動選択なら null）
  scope: CorpusScope | null;
  scopeLabel: string;
  loading: string;
  onLibraryChange: (next: LibraryState) => void;
  onRefresh: () => Promise<void>;
  onSelect: (ids: string[], selected: boolean) => void;
  onClearSelection: () => void;
  onAsk: () => void;
  onAskFolder: (scope: CorpusScope) => void;
  rxfp1Count: number;
  onAskRxfp1: () => void;
  onPreview: (articleId: string) => void;
  onError: (message: string) => void;
}

function ImportPanel({
  onImported,
  onError,
}: {
  onImported: (report: ImportReport) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [mode, setMode] = useState<"url" | "html">("url");
  const [sourceUrl, setSourceUrl] = useState("");
  const [html, setHtml] = useState("");
  const [title, setTitle] = useState("");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);

  const canSubmit = mode === "url" ? Boolean(sourceUrl.trim()) : Boolean(html.trim());

  async function submit() {
    if (busy || !canSubmit) return;
    const body: ImportRequest = {};
    if (sourceUrl.trim()) body.sourceUrl = sourceUrl.trim();
    if (mode === "html") body.html = html;
    if (title.trim()) body.title = title.trim();
    const parsedLimit = Number(limit);
    if (limit.trim() && Number.isFinite(parsedLimit) && parsedLimit > 0) body.limit = parsedLimit;

    setBusy(true);
    setReport(null);
    try {
      const result = await api.importDocument(body);
      setReport(result);
      await onImported(result);
      if (mode === "html") setHtml("");
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="tool-panel import-panel">
      <div className="panel-head">
        <h2>Import</h2>
        <span className="panel-note">Article JSON + reference JSON are created together</span>
      </div>

      <div className="import-modes">
        <button className={mode === "url" ? "fchip active" : "fchip"} onClick={() => setMode("url")}>
          From URL
        </button>
        <button className={mode === "html" ? "fchip active" : "fchip"} onClick={() => setMode("html")}>
          From HTML
        </button>
      </div>

      <div className="import-grid">
        <label className="field">
          <span>{mode === "url" ? "Article URL" : "Source URL (optional)"}</span>
          <input
            value={sourceUrl}
            placeholder="https://..."
            onChange={(e) => setSourceUrl(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Title (optional)</span>
          <input value={title} placeholder="Auto-detected" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span>Reference limit (optional)</span>
          <input
            type="number"
            min={1}
            value={limit}
            placeholder="All"
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
      </div>

      {mode === "html" && (
        <label className="field">
          <span>Article HTML</span>
          <textarea
            value={html}
            placeholder="Paste the page source of a logged-in article page"
            onChange={(e) => setHtml(e.target.value)}
          />
        </label>
      )}

      <div className="controls compact-controls">
        <span className="panel-note">
          The ORS bookmarklet posts to <code>/api/import/ors</code> and shows up here after a refresh.
        </span>
        <button className="primary" onClick={submit} disabled={busy || !canSubmit}>
          {busy ? "Importing..." : "Import"}
        </button>
      </div>

      {busy && (
        <div className="loading inline-loading">
          <div className="spinner" />
          <span>Fetching references and PubMed abstracts...</span>
        </div>
      )}

      {report && (
        <div className="import-report">
          {report.article && (
            <div className="import-report-row">
              <span className="pill ok">Article</span>
              <span>{documentLabel(report.article)}</span>
              <span className="panel-note">{report.article.chunkCount} paragraphs</span>
            </div>
          )}
          {report.reference && (
            <div className="import-report-row">
              <span className="pill ok">References</span>
              <span>{report.reference.totalReferences} references</span>
            </div>
          )}
          {report.articleError && <div className="warn-text">Article: {report.articleError}</div>}
          {report.referenceError && <div className="warn-text">References: {report.referenceError}</div>}
        </div>
      )}
    </section>
  );
}

function FolderNode({
  folder,
  folders,
  depth,
  counts,
  view,
  expanded,
  onToggle,
  onSelect,
}: {
  folder: LibraryFolder;
  folders: LibraryFolder[];
  depth: number;
  counts: Map<string, number>;
  view: FolderView;
  expanded: Set<string>;
  onToggle: (id: string) => void;
  onSelect: (view: FolderView) => void;
}) {
  const children = childFolders(folders, folder.id);
  const isOpen = expanded.has(folder.id);

  return (
    <li className="folder-item">
      <div
        className={view === folder.id ? "folder-row active" : "folder-row"}
        style={{ paddingLeft: `${6 + depth * 14}px` }}
      >
        <button
          className="folder-twisty"
          onClick={() => onToggle(folder.id)}
          disabled={!children.length}
          aria-label={isOpen ? "Collapse" : "Expand"}
        >
          {children.length ? (isOpen ? "▾" : "▸") : "·"}
        </button>

        <button className="folder-open" onClick={() => onSelect(folder.id)} title={folderPath(folders, folder.id)}>
          <span className="folder-name">{folder.name}</span>
          <span className="folder-count">{counts.get(folder.id) ?? 0}</span>
        </button>
      </div>

      {isOpen && children.length > 0 && (
        <ul className="folder-list">
          {children.map((child) => (
            <FolderNode
              key={child.id}
              folder={child}
              folders={folders}
              depth={depth + 1}
              counts={counts}
              view={view}
              expanded={expanded}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function DocumentCard({
  set,
  folders,
  folderIds,
  referenceSet,
  selected,
  zoteroKey,
  zoteroAdded,
  onToggle,
  onPreview,
}: {
  set: ArticleSetSummary;
  folders: LibraryFolder[];
  // 所属する Zotero コレクションの id（複数所属あり）
  folderIds: string[];
  referenceSet?: ReferenceSetSummary;
  selected: boolean;
  zoteroKey?: string;
  zoteroAdded?: string;
  onToggle: () => void;
  onPreview: () => void;
}) {
  const sourceLink = documentSourceLink(set);
  const hasTags = Boolean(set.articleType || set.impactFactor != null || set.jifQuartile || zoteroKey || selected);
  const folderLabel = isManuscriptArticle(set)
    ? "Manuscript"
    : folderIds.length
      ? folderIds.map((id) => folderPath(folders, id)).filter(Boolean).join(", ")
      : "Unfiled";

  return (
    <article className={selected ? "doc-card selected" : "doc-card"}>
      <div className="doc-card-head">
        <input
          className="doc-select"
          type="checkbox"
          checked={selected}
          onChange={onToggle}
          aria-label={`Include ${set.id} in the RAG corpus`}
        />
        <h3 className="doc-title">{documentLabel(set)}</h3>
      </div>

      {/* ラベルはタイトルの横に並べると幅を食うので、タイトルの下に別の行で出す */}
      {hasTags && (
        <div className="doc-tags">
          <ArticleTypeBadge type={set.articleType} />
          <JournalMetricsBadges
            impactFactor={set.impactFactor}
            jifQuartile={set.jifQuartile}
            note={set.metricsNote}
          />
          {zoteroKey && (
            <span className="pill zotero-pill" title={`Linked to Zotero item ${zoteroKey}`}>
              Zotero
            </span>
          )}
          {selected && <span className="pill ok">In corpus</span>}
        </div>
      )}

      {set.journal && (
        <div className="doc-journal" title={set.journal}>
          {set.journal}
        </div>
      )}

      <div className="doc-meta">
        <span className="doc-id" title={set.id}>{shortName(set)}</span>
        {!set.canonicalId && (
          <span className="doc-origin" title={sourceLabel(set).title}>{sourceLabel(set).text}</span>
        )}
        <span>{set.chunkCount} paragraphs</span>
        <span className={referenceSet ? "" : "warn-text"}>
          {referenceSet
            ? `${referenceSet.totalReferences} references${
                // 以前の取り込みでは参照文献の abstract も取っていた
                referenceSet.abstractFound ? ` · ${referenceSet.abstractFound} abstracts` : ""
              }`
            : "No reference JSON"}
        </span>
        {zoteroAdded && <span title="Date added in Zotero">Added {formatDate(zoteroAdded)}</span>}
      </div>

      {sourceLink && (
        <a className="meta-doi doc-source" href={sourceLink.href} target="_blank" rel="noreferrer">
          {sourceLink.label}
        </a>
      )}

      <div className="doc-actions">
        <span
          className="doc-folder-label"
          title={
            isManuscriptArticle(set)
              ? "Managed separately from Zotero collections"
              : "Managed via Zotero collections"
          }
        >
          {folderLabel}
        </span>
        <button className="ghost doc-preview-btn" onClick={onPreview}>
          Preview
        </button>
      </div>
    </article>
  );
}

export function LibraryScreen({
  articleSets,
  referenceSets,
  library,
  selectedIds,
  scope,
  scopeLabel,
  loading,
  onLibraryChange,
  onRefresh,
  onSelect,
  onClearSelection,
  onAsk,
  onAskFolder,
  rxfp1Count,
  onAskRxfp1,
  onPreview,
  onError,
}: LibraryScreenProps) {
  const [view, setView] = useState<FolderView>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [filter, setFilter] = useState("");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");

  const zoteroFolders = useMemo(() => zoteroFoldersOnly(library.folders), [library.folders]);
  const zoteroDates = library.zoteroDates ?? {};

  const referenceByDocument = useMemo(() => {
    const map = new Map<string, ReferenceSetSummary>();
    for (const set of articleSets) {
      const match = matchingReferenceSet(set.id, referenceSets);
      if (match) map.set(set.id, match);
    }
    return map;
  }, [articleSets, referenceSets]);

  // 各 Zotero フォルダの件数は子孫を含めた合計で出す（畳んでいても中身の量が分かる）。
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const folder of zoteroFolders) {
      map.set(folder.id, documentsInFolder(articleSets, library, folder.id, true).length);
    }
    return map;
  }, [articleSets, library, zoteroFolders]);

  const manuscriptsCount = useMemo(() => manuscriptArticles(articleSets).length, [articleSets]);
  const unfiledCount = useMemo(() => unfiledArticles(articleSets, library).length, [articleSets, library]);

  const visibleDocuments = useMemo(() => {
    const base =
      view === "all"
        ? articleSets
        : view === "manuscripts"
          ? manuscriptArticles(articleSets)
          : view === "unfiled"
            ? unfiledArticles(articleSets, library)
            : documentsInFolder(articleSets, library, view, includeSubfolders);
    const needle = filter.trim().toLowerCase();
    const filtered = needle
      ? base.filter((set) =>
          `${set.title ?? ""} ${set.journal ?? ""} ${set.id} ${set.authorYear ?? ""} ${set.doi ?? ""} ${set.jifQuartile ?? ""} ${set.sourceUrl ?? ""}`
            .toLowerCase()
            .includes(needle),
        )
      : base;

    // Zoteroへの登録日で並べる。文字列比較だと "…+00:00" と "…Z" の混在で
    // 順序が崩れるため、必ずタイムスタンプに変換して比較する。
    const added = (id: string) => {
      const value = Date.parse(zoteroDates[id] ?? "");
      return Number.isNaN(value) ? null : value;
    };
    return [...filtered].sort((a, b) => {
      const va = added(a.id);
      const vb = added(b.id);
      // Zotero未リンクなど日付が無いものは、昇順・降順どちらでも末尾に置く。
      if (va === null && vb === null) return documentLabel(a).localeCompare(documentLabel(b));
      if (va === null) return 1;
      if (vb === null) return -1;
      if (va === vb) return documentLabel(a).localeCompare(documentLabel(b));
      return sortDir === "desc" ? vb - va : va - vb;
    });
  }, [articleSets, library, view, includeSubfolders, filter, sortDir, zoteroDates]);

  // 「Ask this folder」の対象。タイトル絞り込みは表示用なので、フォルダの中身全体を数える。
  const folderView = view !== "all" && view !== "manuscripts" && view !== "unfiled" ? view : null;
  const folderDocuments = useMemo(
    () => (folderView ? documentsInFolder(articleSets, library, folderView, includeSubfolders) : []),
    [articleSets, library, folderView, includeSubfolders],
  );
  const isCurrentScope =
    folderView !== null && scope?.folderId === folderView && scope.includeSubfolders === includeSubfolders;

  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleSelected = visibleDocuments.filter((set) => selected.has(set.id)).length;
  const allVisibleSelected = visibleDocuments.length > 0 && visibleSelected === visibleDocuments.length;

  const viewTitle =
    view === "all"
      ? "All documents"
      : view === "manuscripts"
        ? "Manuscripts"
        : view === "unfiled"
          ? "Unfiled"
          : folderPath(zoteroFolders, view) || "Folder";

  // Zotero同期などで表示中のフォルダが消えたら全件表示に戻す。
  useEffect(() => {
    if (folderView && !zoteroFolders.some((folder) => folder.id === folderView)) {
      setView("all");
    }
  }, [zoteroFolders, folderView]);

  function toggleFolder(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleImported(report: ImportReport) {
    await onRefresh();
    if (report.article?.id) setView("unfiled");
  }

  return (
    <div className="library-screen">
      <div className="library-top">
        <ImportPanel onImported={handleImported} onError={onError} />
        <ZoteroPanel library={library} onLibraryChange={onLibraryChange} onError={onError} />
      </div>

      <div className="library-body">
        <aside className="tool-panel folder-pane">
          <div className="panel-head">
            <h2>Folders</h2>
            <span className="panel-note" title="Collections are synced from Zotero">Zotero</span>
          </div>

          <ul className="folder-list">
            <li className="folder-item">
              <div className={view === "all" ? "folder-row active" : "folder-row"}>
                <span className="folder-twisty" aria-hidden="true">
                  ·
                </span>
                <button className="folder-open" onClick={() => setView("all")}>
                  <span className="folder-name">All documents</span>
                  <span className="folder-count">{articleSets.length}</span>
                </button>
              </div>
            </li>

            <li className="folder-item">
              <div className={view === "manuscripts" ? "folder-row active" : "folder-row"}>
                <span className="folder-twisty" aria-hidden="true">
                  ·
                </span>
                <button
                  className="folder-open"
                  onClick={() => setView("manuscripts")}
                  title="Unpublished manuscripts (managed separately from Zotero)"
                >
                  <span className="folder-name">Manuscripts</span>
                  <span className="folder-count">{manuscriptsCount}</span>
                </button>
              </div>
            </li>

            <li className="folder-item">
              <div className={view === "unfiled" ? "folder-row active" : "folder-row"}>
                <span className="folder-twisty" aria-hidden="true">
                  ·
                </span>
                <button
                  className="folder-open"
                  onClick={() => setView("unfiled")}
                  title="Papers not assigned to any Zotero collection"
                >
                  <span className="folder-name">Unfiled</span>
                  <span className="folder-count">{unfiledCount}</span>
                </button>
              </div>
            </li>

            {zoteroFolders.length > 0 && <li className="folder-divider" aria-hidden="true" />}

            {childFolders(zoteroFolders, null).map((folder) => (
              <FolderNode
                key={folder.id}
                folder={folder}
                folders={zoteroFolders}
                depth={0}
                counts={counts}
                view={view}
                expanded={expanded}
                onToggle={toggleFolder}
                onSelect={setView}
              />
            ))}
          </ul>

          {!zoteroFolders.length && (
            <p className="panel-note folder-hint">
              Sync with Zotero above to load collections. Organize folders in Zotero.
            </p>
          )}
        </aside>

        <section className="main-panel doc-pane">
          <div className="panel-head doc-pane-head">
            <div>
              <h2>{viewTitle}</h2>
              <span className="panel-note">{visibleDocuments.length} documents</span>
            </div>
            <div className="doc-pane-tools">
              <input
                className="doc-filter"
                value={filter}
                placeholder="Filter by title, journal, or ID"
                onChange={(e) => setFilter(e.target.value)}
              />
              {folderView && (
                <label className="ctrl">
                  <input
                    type="checkbox"
                    checked={includeSubfolders}
                    onChange={(e) => setIncludeSubfolders(e.target.checked)}
                  />
                  Subfolders
                </label>
              )}
              <label className="ctrl">
                Zotero added
                <select
                  value={sortDir}
                  onChange={(e) => setSortDir(e.target.value as "desc" | "asc")}
                  aria-label="Sort by date added in Zotero"
                >
                  <option value="desc">Newest first</option>
                  <option value="asc">Oldest first</option>
                </select>
              </label>
              <button className="ghost" onClick={() => onRefresh().catch((e) => onError(errorMessage(e)))}>
                Refresh
              </button>
            </div>
          </div>

          <div className="corpus-bar">
            {rxfp1Count > 0 && (
              <button className="ghost" onClick={onAskRxfp1}>Ask RXFP1 ({rxfp1Count}) →</button>
            )}
            {folderView && (
              <button
                className="primary"
                onClick={() => onAskFolder({ folderId: folderView, includeSubfolders })}
                disabled={!folderDocuments.length}
                title={
                  folderDocuments.length > CORPUS_SOFT_LIMIT
                    ? `${folderDocuments.length} papers — corpus RAG is tuned for 10–${CORPUS_SOFT_LIMIT}. A subfolder may answer better.`
                    : "Search every paper in this folder; the scope follows the folder when Zotero is re-synced"
                }
              >
                Ask this folder ({folderDocuments.length}) →
              </button>
            )}
            <label className="ctrl">
              <input
                type="checkbox"
                checked={allVisibleSelected}
                disabled={!visibleDocuments.length}
                onChange={(e) => onSelect(visibleDocuments.map((set) => set.id), e.target.checked)}
              />
              Select all {visibleDocuments.length} here
            </label>
            <span className="panel-note" title={scopeLabel}>
              {selectedIds.length
                ? `RAG: ${scope ? scopeLabel : `${selectedIds.length} selected`}${isCurrentScope ? " (this folder)" : ""}`
                : "Nothing selected for RAG"}
              {selectedIds.length > visibleSelected ? ` · ${selectedIds.length - visibleSelected} outside this view` : ""}
            </span>
            {selectedIds.length > 0 && (
              <button className="ghost" onClick={onClearSelection}>
                Clear
              </button>
            )}
            <button className={folderView ? "ghost" : "primary"} onClick={onAsk} disabled={!selectedIds.length}>
              Ask {selectedIds.length || ""} {scope ? "papers" : "selected"} →
            </button>
          </div>

          {loading && (
            <div className="loading inline-loading">
              <div className="spinner" />
              <span>{loading}</span>
            </div>
          )}

          {visibleDocuments.length ? (
            <div className="doc-grid">
              {visibleDocuments.map((set) => (
                <DocumentCard
                  key={set.id}
                  set={set}
                  folders={zoteroFolders}
                  folderIds={documentFolderIds(library, set.id)}
                  referenceSet={referenceByDocument.get(set.id)}
                  selected={selected.has(set.id)}
                  zoteroKey={library.zoteroLinks?.[set.id]}
                  zoteroAdded={zoteroDates[set.id]}
                  onToggle={() => onSelect([set.id], !selected.has(set.id))}
                  onPreview={() => onPreview(set.id)}
                />
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <h2>No documents here</h2>
              <p>
                {articleSets.length
                  ? "Nothing matches this folder or filter."
                  : "Import an article above, or run the ORS bookmarklet and refresh."}
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
