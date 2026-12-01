// 複数論文 RAG 画面。Documents で選んだフォルダ（Zotero コレクション）または論文（10〜30本を想定）を段落単位で横断検索し、
// 回答中の [S3] から根拠の段落へ飛べるようにする。単一論文の読解は 50_article-json 側の全文検索に任せる。
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "./api.js";
import { documentLabel } from "./documents.js";
import { MarkdownText, PassageMapContext, type PassageMap } from "./markdown.js";
import { MAIN_ARTICLE_TYPE_LABEL, type MainArticleType } from "../shared/articleType.js";
import { modelLabel } from "../shared/modelLabel.js";
import { ArticleTypeBadge } from "./ArticleTypeBadge.js";
import { CorpusSourceCard, SECTION_GROUP_LABEL } from "./Sources.js";
import type { ArticleSetSummary, CorpusPrepareResult, CorpusQueryResult, PreviewTarget, SectionGroup } from "./types.js";

const SECTION_GROUPS = Object.keys(SECTION_GROUP_LABEL) as SectionGroup[];
// これを超えると上位段落が一部の論文に偏りやすい。検索は止めず注意だけ出す。
const CORPUS_SOFT_LIMIT = 30;

interface RagScreenProps {
  rxfp1: boolean;
  // 選択中の論文（corpus）
  papers: ArticleSetSummary[];
  // 対象の説明（"Folder: …" / "Custom selection"）。画面と保存する md に出す。
  scopeLabel: string;
  active: boolean;
  onRemove: (id: string) => void;
  // 論文を Preview で開く（段落から開いたときはその段落へ飛ぶ）
  onPreview: (articleId: string, passage?: PreviewTarget["passage"]) => void;
  onBackToLibrary: () => void;
}

export function RagScreen({ papers, scopeLabel, rxfp1, active, onRemove, onPreview, onBackToLibrary }: RagScreenProps) {
  const [query, setQuery] = useState("");
  const [topK, setTopK] = useState(10);
  const [perPaper, setPerPaper] = useState(3);
  const [translate, setTranslate] = useState(true);
  // 空 = すべての論文種別（Original / Review）
  const [articleTypes, setArticleTypes] = useState<MainArticleType[]>([]);
  // 空 = すべての節
  const [groups, setGroups] = useState<SectionGroup[]>([]);
  const [prepared, setPrepared] = useState<CorpusPrepareResult | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [savedFile, setSavedFile] = useState("");
  const [result, setResult] = useState<CorpusQueryResult | null>(null);
  const [flash, setFlash] = useState(0);
  const flashTimer = useRef<number | undefined>(undefined);

  const ids = useMemo(() => papers.map((p) => p.id), [papers]);
  const idsKey = ids.join("|");

  // 画面を開いた時点で埋め込みを用意しておく（初回だけ時間がかかる）。
  useEffect(() => {
    if (!active || !ids.length) return;
    let cancelled = false;
    setPreparing(true);
    setPrepared(null);
    setError("");
    api
      .corpusPrepare(ids)
      .then((data) => !cancelled && setPrepared(data))
      .catch((e) => !cancelled && setError(errorMessage(e)))
      .finally(() => !cancelled && setPreparing(false));
    return () => {
      cancelled = true;
    };
  }, [active, idsKey]);

  const preparedById = useMemo(() => new Map(prepared?.papers.map((p) => [p.id, p]) ?? []), [prepared]);
  const hitsById = useMemo(() => new Map(result?.papers.map((p) => [p.id, p.hits]) ?? []), [result]);

  const passageMap = useMemo<PassageMap>(
    () => ({
      sources: new Map(result?.sources.map((s) => [s.n, s]) ?? []),
      onOpen: (n) => {
        document.getElementById(`passage-${n}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
        setFlash(n);
        window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlash(0), 1600);
      },
    }),
    [result],
  );

  function toggleArticleType(type: MainArticleType) {
    setArticleTypes((prev) => (prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]));
  }

  function toggleGroup(group: SectionGroup) {
    setGroups((prev) => (prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]));
  }

  async function search() {
    if (!query.trim() || busy || !ids.length) return;
    setBusy(translate ? "Translating & searching..." : "Searching...");
    setError("");
    try {
      const data = await api.corpusQuery({
        articleIds: ids,
        scopeLabel,
        query: query.trim(),
        topK,
        perPaper,
        articleTypes,
        sectionGroups: groups,
        translate,
      });
      setResult(data);
      const saved = await api.saveSession(data);
      setSavedFile(saved.file ?? "");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  function onQueryKey(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      search();
    }
  }

  if (!papers.length) {
    return (
      <section className="main-panel">
        <div className="empty-state">
          <h2>No papers selected</h2>
          <p>Open a folder on the Documents screen and press “Ask this folder”, or tick papers one by one.</p>
          <button className="primary" onClick={onBackToLibrary}>
            Go to Documents
          </button>
        </div>
      </section>
    );
  }

  const skipped = result?.skipped ?? prepared?.skipped ?? [];
  const searchNotes = [...new Set([...(prepared?.rxfp1?.notes ?? []), ...(result?.searchNotes ?? [])])];

  return (
    <section className="main-panel">
      <div className="rag-toolbar">
        <button className="ghost" onClick={onBackToLibrary}>
          ← Documents
        </button>
        <strong className="rag-scope">{scopeLabel}</strong>
        <span className="panel-note">
          {papers.length} papers
          {prepared ? ` · ${prepared.totalParagraphs} paragraphs indexed` : ""}
          {prepared?.rxfp1?.store && ` · ${prepared.rxfp1.vectors} passages with RXFP1 vectors`}
        </span>
      </div>
      {!rxfp1 && papers.length > CORPUS_SOFT_LIMIT && (
        <div className="panel-note warn-text">
          {papers.length} papers in scope — this RAG is tuned for 10–{CORPUS_SOFT_LIMIT}. Answers may lean on a few papers;
          a subfolder or a lower “Per paper” keeps them balanced.
        </div>
      )}

      {preparing && (
        <div className="loading inline-loading">
          <div className="spinner" />
          <span>{rxfp1 ? "Loading RXFP1 vectors…" : `Embedding ${papers.length} papers (cached papers are instant)...`}</span>
        </div>
      )}
      {busy && (
        <div className="loading inline-loading">
          <div className="spinner" />
          <span>{busy}</span>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {searchNotes.map((note) => <div className="panel-note" key={note}>{note}</div>)}
      {skipped.length > 0 && (
        <div className="error">
          Skipped: {skipped.map((s) => `${s.id} (${s.error})`).join(", ")}
        </div>
      )}

      <details className="corpus-papers" open={papers.length <= 12}>
        <summary>
          <h2>Papers ({papers.length})</h2>
          <span className="panel-note">Removing a paper turns the folder scope into a custom selection</span>
        </summary>
        <ul className="paper-list">
          {papers.map((paper) => {
            const info = preparedById.get(paper.id);
            const hits = hitsById.get(paper.id) ?? 0;
            return (
              <li key={paper.id} className={hits ? "paper-row hit" : "paper-row"}>
                <button className="paper-label" onClick={() => onPreview(paper.id)} title="Open in Preview">
                  {info?.label ?? paper.id}
                </button>
                <span className="paper-title" title={documentLabel(paper)}>
                  {documentLabel(paper)}
                </span>
                <span className="paper-meta">
                  <ArticleTypeBadge type={info?.articleType ?? paper.articleType} />{" "}
                  {[info?.year, info ? `${info.paragraphs} ¶` : ""].filter(Boolean).join(" · ")}
                </span>
                {result && <span className={hits ? "pill ok" : "pill"}>{hits} hits</span>}
                <button className="link-btn" onClick={() => onRemove(paper.id)} aria-label={`Remove ${paper.id}`}>
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      </details>

      <section className="query-panel embedded-query">
        <textarea
          className="query-input"
          placeholder="Ask across the selected papers (Ctrl/⌘+Enter)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onQueryKey}
          rows={3}
        />
        <div className="controls">
          <label className="ctrl">
            <input type="checkbox" checked={translate} onChange={(e) => setTranslate(e.target.checked)} />
            JA→EN
          </label>
          <label className="ctrl" title="Paragraphs passed to the answer model">
            Top-K
            <input className="topk" type="number" min={1} max={40} value={topK} onChange={(e) => setTopK(Number(e.target.value))} />
          </label>
          <label className="ctrl" title="Most paragraphs taken from one paper (0 = no limit)">
            Per paper
            <input className="topk" type="number" min={0} max={40} value={perPaper} onChange={(e) => setPerPaper(Number(e.target.value))} />
          </label>
          <button className="primary" onClick={search} disabled={Boolean(busy) || !query.trim()}>
            Search
          </button>
        </div>
        <div className="section-filter">
          <span className="section-filter-label">Articles</span>
          <button className={articleTypes.length ? "fchip" : "fchip active"} onClick={() => setArticleTypes([])}>
            All
          </button>
          <button
            className={articleTypes.includes("original") ? "fchip active" : "fchip"}
            onClick={() => toggleArticleType("original")}
          >
            Original article
          </button>
          <button
            className={articleTypes.includes("review") ? "fchip active" : "fchip"}
            onClick={() => toggleArticleType("review")}
          >
            Review
          </button>
          <button
            className={articleTypes.includes("manuscript") ? "fchip active" : "fchip"}
            onClick={() => toggleArticleType("manuscript")}
          >
            Manuscript
          </button>
        </div>
        <div className="section-filter">
          <span className="section-filter-label">Sections</span>
          <button className={groups.length ? "fchip" : "fchip active"} onClick={() => setGroups([])}>
            All
          </button>
          {SECTION_GROUPS.map((group) => (
            <button key={group} className={groups.includes(group) ? "fchip active" : "fchip"} onClick={() => toggleGroup(group)}>
              {SECTION_GROUP_LABEL[group]}
            </button>
          ))}
        </div>
      </section>

      {result && (
        <PassageMapContext.Provider value={passageMap}>
          <section className="result">
            <div className="answer-card">
              <div className="answer-head">
                <h2>Answer</h2>
                {result.model && (
                  <span className="trans" title={result.model}>
                    {result.model.split(/,\s*/).map(modelLabel).join(", ")}
                  </span>
                )}
                {result.enQuery !== result.originalQuery && <span className="trans">EN: {result.enQuery}</span>}
                {result.articleTypes?.length ? (
                  <span className="trans">
                    Articles: {result.articleTypes.map((t) => MAIN_ARTICLE_TYPE_LABEL[t]).join(", ")}
                  </span>
                ) : null}
                {result.sectionGroups.length ? (
                  <span className="trans">Sections: {result.sectionGroups.map((g) => SECTION_GROUP_LABEL[g]).join(", ")}</span>
                ) : null}
              </div>
              <MarkdownText className="answer-text" text={result.answer} cite />
              {savedFile && <div className="saved-note">Saved: {savedFile}</div>}
            </div>
            <div className="sources-head">
              <h2>
                Passages ({result.sources.length}) · {result.sources.filter((s) => s.cited).length} cited
              </h2>
            </div>
            <div className="sources">
              {result.sources.map((source) => (
                <CorpusSourceCard
                  key={source.n}
                  source={source}
                  flash={flash === source.n}
                  onPreview={() =>
                    onPreview(source.articleId, {
                      section: source.section,
                      subsection: source.subsection,
                      paragraphIndex: source.paragraphIndex,
                      text: source.text,
                    })
                  }
                />
              ))}
            </div>
          </section>
        </PassageMapContext.Provider>
      )}
    </section>
  );
}
