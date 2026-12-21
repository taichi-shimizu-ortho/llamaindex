// 複数論文 RAG 画面。Documents で選んだフォルダ（Zotero コレクション）または論文（10〜30本を想定）を段落単位で横断検索し、
// 見つけた段落を、ブラウザの LLM（Monica など）に貼り付ける md としてコピーする。ここでは回答を作らない。単一論文の読解は 50_article-json 側の全文検索に任せる。
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "./api.js";
import { estimateTokens, formatCopyContext } from "./copyContext.js";
import { documentLabel } from "./documents.js";
import type { MainArticleType } from "../shared/articleType.js";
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
  const [topK, setTopK] = useState(15);
  const [perPaper, setPerPaper] = useState(3);
  const [translate, setTranslate] = useState(true);
  const [extractMode, setExtractMode] = useState<"hybrid" | "keyword">("hybrid");
  const [contextWindow, setContextWindow] = useState<0 | 1>(0);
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
  const [selectedNs, setSelectedNs] = useState<Set<number>>(new Set());
  const [copiedMsg, setCopiedMsg] = useState("");
  const copyTimer = useRef<number | undefined>(undefined);
  // 最後に Obsidian へ記録した検索結果と段落の組。同じものを2度コピーしても1回だけ記録する。
  const recorded = useRef<{ result: CorpusQueryResult; key: string } | null>(null);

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

  function toggleArticleType(type: MainArticleType) {
    setArticleTypes((prev) => (prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]));
  }

  function toggleGroup(group: SectionGroup) {
    setGroups((prev) => (prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]));
  }

  const copyPayload = useMemo(
    () => (result ? formatCopyContext(result, selectedNs, { includePrompt: true }) : ""),
    [result, selectedNs],
  );
  const estimatedTokens = useMemo(() => estimateTokens(copyPayload), [copyPayload]);

  function toggleSelectPassage(n: number) {
    setSelectedNs((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  }

  // LLM に渡した段落だけを、質問と一緒に Obsidian へ追記する。回答は残さない。
  async function record(shown: CorpusQueryResult, picked: ReadonlySet<number>) {
    const key = [...picked].sort((a, b) => a - b).join(",");
    if (recorded.current?.result === shown && recorded.current.key === key) return;
    const previous = recorded.current;
    recorded.current = { result: shown, key };
    try {
      const saved = await api.saveSession({ ...shown, sources: shown.sources.filter((s) => picked.has(s.n)) });
      if (recorded.current?.result === shown) setSavedFile(saved.file ?? "");
    } catch (e) {
      if (recorded.current?.result === shown) recorded.current = previous;
      setError(`Copied, but the Obsidian record failed: ${errorMessage(e)}`);
    }
  }

  async function copyToClipboard(includePrompt: boolean) {
    if (!result || !selectedNs.size) return;
    const text = includePrompt ? copyPayload : formatCopyContext(result, selectedNs, { includePrompt: false });
    setError("");
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      setError(`Clipboard copy failed: ${errorMessage(e)}`);
      return;
    }
    setCopiedMsg(includePrompt ? `Copied prompt + ${selectedNs.size} passages` : `Copied ${selectedNs.size} passages`);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedMsg(""), 2400);
    await record(result, selectedNs);
  }

  async function extract() {
    if (!query.trim() || busy || !ids.length) return;
    setBusy(extractMode === "hybrid" ? "Finding passages (hybrid)..." : "Finding passages (keyword)...");
    setError("");
    setSavedFile("");
    try {
      const data = await api.corpusExtract({
        articleIds: ids,
        scopeLabel,
        query: query.trim(),
        topK,
        perPaper,
        articleTypes,
        sectionGroups: groups,
        translate,
        mode: extractMode,
        contextWindow,
      });
      setResult(data);
      setSelectedNs(new Set(data.sources.map((s) => s.n)));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  function onQueryKey(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      extract();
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
          {papers.length} papers in scope — this RAG is tuned for 10–{CORPUS_SOFT_LIMIT}. The passages may lean on a few papers;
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
          placeholder="Search or ask across the selected papers (Ctrl/⌘+Enter finds passages)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onQueryKey}
          rows={3}
        />
        <div className="controls">
          <label className="ctrl" title="Hybrid ranks by vectors + BM25 keywords; Keyword uses BM25 only">
            Mode
            <select
              className="mode-select"
              value={extractMode}
              onChange={(e) => setExtractMode(e.target.value === "keyword" ? "keyword" : "hybrid")}
            >
              <option value="hybrid">Hybrid (vec + kw)</option>
              <option value="keyword">Keyword</option>
            </select>
          </label>
          <label className="ctrl" title="Translate a Japanese question into English before searching (OpenAI API). English questions are searched as they are.">
            <input type="checkbox" checked={translate} onChange={(e) => setTranslate(e.target.checked)} />
            JA→EN
          </label>
          <label className="ctrl" title="Include the immediately preceding and following paragraph in the same section">
            <input
              type="checkbox"
              checked={contextWindow === 1}
              onChange={(e) => setContextWindow(e.target.checked ? 1 : 0)}
            />
            ±1 ¶
          </label>
          <label className="ctrl" title="Paragraphs to extract">
            Top-K
            <input className="topk" type="number" min={1} max={40} value={topK} onChange={(e) => setTopK(Number(e.target.value))} />
          </label>
          <label className="ctrl" title="Most paragraphs taken from one paper (0 = no limit)">
            Per paper
            <input className="topk" type="number" min={0} max={40} value={perPaper} onChange={(e) => setPerPaper(Number(e.target.value))} />
          </label>
          <button className="primary" onClick={extract} disabled={Boolean(busy) || !query.trim()}>
            Find passages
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
        <section className="result">
          <div className="copy-bar">
            <div className="copy-bar-info">
              <strong>
                {`Prompt for a browser LLM (${result.searchMode === "keyword" ? "keyword" : "hybrid"})`}
              </strong>
              <span className="panel-note">
                {selectedNs.size}/{result.sources.length} selected · ~{estimatedTokens.toLocaleString()} tok
              </span>
              {result.enQuery !== result.originalQuery && <span className="trans">EN: {result.enQuery}</span>}
              {copiedMsg && <span className="pill ok">{copiedMsg}</span>}
            </div>
            <div className="copy-bar-actions">
              <button
                className="primary"
                onClick={() => copyToClipboard(true)}
                disabled={!selectedNs.size}
                title="Copy ready-to-paste instructions, question, and selected passages for Monica / ChatGPT / Claude / Gemini. The question and these passages are also saved to Obsidian."
              >
                Copy prompt + passages ({selectedNs.size})
              </button>
              <button
                className="primary secondary"
                onClick={() => copyToClipboard(false)}
                disabled={!selectedNs.size}
                title="Copy only the selected passages (for follow-up turns)"
              >
                Passages only
              </button>
              <button
                className="link-btn"
                onClick={() => setSelectedNs(new Set(result.sources.map((s) => s.n)))}
                disabled={selectedNs.size === result.sources.length}
              >
                All
              </button>
              <button
                className="link-btn"
                onClick={() => setSelectedNs(new Set())}
                disabled={!selectedNs.size}
              >
                None
              </button>
            </div>
          </div>
          {savedFile && <div className="saved-note">Question and passages saved: {savedFile}</div>}
          <div className="sources-head">
            <h2>Passages ({result.sources.length})</h2>
          </div>
          {result.sources.length === 0 && (
            <div className="panel-note">No matching passages found. Try broader keywords, OR terms, or Hybrid mode.</div>
          )}
          <div className="sources">
            {result.sources.map((source) => (
              <CorpusSourceCard
                key={source.n}
                source={source}
                selected={selectedNs.has(source.n)}
                onToggleSelect={() => toggleSelectPassage(source.n)}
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
      )}
    </section>
  );
}
