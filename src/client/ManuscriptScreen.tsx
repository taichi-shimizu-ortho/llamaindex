// 原稿の 1 段落と文献の抜粋を、ブラウザの LLM（Monica など）に貼り付ける md としてコピーする。ここでは判定を作らない。
import { useState } from "react";
import type { FormEvent } from "react";
import { api, errorMessage } from "./api.js";
import { estimateTokens } from "./copyContext.js";
import { documentsInFolder, flattenFolders, folderPath, zoteroFoldersOnly } from "./documents.js";
import type { ArticleSetSummary, LibraryState } from "./types.js";
import { manuscriptPrompt } from "../shared/manuscriptPrompt.js";
import { REVIEW_MODES, type Manuscript, type ManuscriptEvidence, type ReviewMode, type ReviewScope } from "../shared/manuscript.js";

const MODE_LABEL: Record<ReviewMode, string> = {
  intro_fact_check: "Introduction fact check",
  discussion_draft: "Draft Discussion",
  discussion_verify: "Verify Discussion",
};

function EvidenceLinks({ ids }: { ids: string[] }) {
  return <>{ids.map((id, i) => (
    <span key={id}>{i > 0 && ", "}<a href={`#${id}`} onClick={() => {
      const passage = document.getElementById(id);
      if (passage instanceof HTMLDetailsElement) passage.open = true;
    }}>{id}</a></span>
  ))}</>;
}

function EvidenceView({ review }: { review: ManuscriptEvidence }) {
  return (
    <section className="manuscript-result" aria-label="Evidence">
      {review.notes.length > 0 && <ul>{review.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
      {review.targets.map((target) => (
        <article className="answer-card manuscript-claim" key={target.location}>
          <strong>{target.location}</strong>
          <blockquote>{target.text}</blockquote>
          {review.mode !== "discussion_draft" && !target.citations.length && <p className="panel-note">No citation in this sentence.</p>}
          {target.source_checks.map((check) => (
            <div key={check.source_id}>
              [{check.source_id}] {check.title ?? review.references[check.source_id]} · {check.status.replaceAll("_", " ")}
            </div>
          ))}
          {target.evidence_ids.length > 0 && <p>Passages <EvidenceLinks ids={target.evidence_ids} /></p>}
        </article>
      ))}
      {review.evidence.length > 0 && <h3>Passages ({review.evidence.length})</h3>}
      {review.evidence.map((record) => (
        <details id={record.evidence_id} className="manuscript-evidence" key={record.evidence_id}>
          <summary>
            {record.evidence_id} · {record.retrieval_origin === "cited_source" ? `[${record.source_id}]` : "related"} · {record.title ?? record.article_id}
          </summary>
          <p className="panel-note">
            {[record.authors.join(", "), record.year, record.doi_or_pmid, record.locator.section, record.locator.subsection,
              `chunk ${record.locator.chunk_id}`, record.evidence_type.replaceAll("_", " ")].filter(Boolean).join(" · ")}
          </p>
          <blockquote className="manuscript-text">{record.excerpt}</blockquote>
          {record.limitations.map((note) => <p key={note} className="panel-note">{note}</p>)}
        </details>
      ))}
    </section>
  );
}

// 原稿の題名 → その原稿の文献を入れたフォルダ。1 つの原稿につき 1 つ。
const FOLDERS_KEY = "manuscriptFolders";

function savedFolders(): Record<string, string> {
  try {
    const saved = JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

export function ManuscriptScreen({ articleSets, library }: { articleSets: ArticleSetSummary[]; library: LibraryState }) {
  const [manuscript, setManuscript] = useState<Manuscript | null>(null);
  const [mode, setMode] = useState<ReviewMode>("intro_fact_check");
  const [scope, setScope] = useState<ReviewScope>("cited_only");
  const [chosenFolder, setChosenFolder] = useState("");
  const [location, setLocation] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [savedFile, setSavedFile] = useState("");
  const [only, setOnly] = useState("");
  // 段落の場所ごとの抜粋と、コピーを終えた段落。別の段落に移っても残す。
  const [results, setResults] = useState<Record<string, ManuscriptEvidence>>({});
  const [copied, setCopied] = useState<Set<string>>(new Set());
  const folders = zoteroFoldersOnly(library.folders);
  // 消えたフォルダは選ばれていない扱いにする。
  const folderId = folders.some((folder) => folder.id === chosenFolder) ? chosenFolder : "";
  const paperCount = folderId ? documentsInFolder(articleSets, library, folderId, true).length : 0;
  const isRxfp1 = /^rxfp1\b/i.test(folderPath(folders, folderId));
  const target = mode === "intro_fact_check" ? "intro" : mode === "discussion_verify" ? "discussion" : "results";
  const paragraphs = manuscript?.sections[target] ?? [];
  const current = location || (paragraphs[0]?.location ?? "");
  const position = paragraphs.findIndex((block) => block.location === current);
  const selected = paragraphs[position];
  const next = paragraphs[position + 1];
  const result = results[current];
  const prompt = result ? manuscriptPrompt(result, only) : "";
  const copyKey = `${current} ${only}`;

  function reset() {
    setResults({});
    setCopied(new Set());
    setOnly("");
    setError("");
    setSavedFile("");
  }

  function select(value: string) {
    setLocation(value);
    setOnly("");
    setError("");
    setSavedFile("");
  }

  async function load(file: File | undefined) {
    setManuscript(null);
    setLocation("");
    reset();
    if (!file) return;
    setBusy("Reading Word document…");
    try {
      const next = await api.readManuscript(file);
      setManuscript(next);
      setChosenFolder(savedFolders()[next.title] ?? "");
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function collect(event: FormEvent) {
    event.preventDefault();
    if (!manuscript || busy || !folderId) return;
    setBusy("Finding passages… A cited paper takes about 10 seconds the first time it is searched.");
    setError("");
    setSavedFile("");
    try {
      const answer = await api.manuscriptEvidence(manuscript, mode, scope, current, folderId);
      setResults((previous) => ({ ...previous, [current]: answer }));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function copy() {
    setError("");
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied((previous) => new Set(previous).add(copyKey));
    } catch (error) {
      setError(`Clipboard copy failed: ${errorMessage(error)}`);
    }
  }

  async function save() {
    if (!result || busy) return;
    setBusy("Saving Markdown…");
    setError("");
    try {
      setSavedFile((await api.saveManuscriptReview(prompt, current)).file);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="main-panel manuscript-panel">
      <div className="panel-head"><h2>Manuscript review</h2></div>
      <form onSubmit={collect}>
        <label className="field">
          Word manuscript
          <input type="file" accept=".docx" disabled={Boolean(busy)} onChange={(event) => void load(event.target.files?.[0])} />
        </label>
        {manuscript && (
          <>
            <p><strong>{manuscript.title}</strong></p>
            <div className="manuscript-controls">
              <label className="field">
                Review mode
                <select value={mode} disabled={Boolean(busy)} onChange={(event) => {
                  setMode(event.target.value as ReviewMode);
                  setLocation("");
                  reset();
                }}>
                  {REVIEW_MODES.map((item) => <option value={item} key={item}>{MODE_LABEL[item]}</option>)}
                </select>
              </label>
              <label className="field">
                Literature
                <select value={mode === "discussion_draft" ? "cited_and_related" : scope}
                  disabled={Boolean(busy) || mode === "discussion_draft"} onChange={(event) => {
                    setScope(event.target.value as ReviewScope);
                    reset();
                  }}>
                  <option value="cited_only">Intended citations only</option>
                  <option value="cited_and_related">Include other papers in the folder</option>
                </select>
              </label>
              <label className="field">
                Library folder
                <select value={folderId} disabled={Boolean(busy)} onChange={(event) => {
                  setChosenFolder(event.target.value);
                  localStorage.setItem(FOLDERS_KEY, JSON.stringify({ ...savedFolders(), [manuscript.title]: event.target.value }));
                  reset();
                }}>
                  <option value="">Choose the folder of this manuscript</option>
                  {flattenFolders(folders).map(({ folder, depth }) => (
                    <option value={folder.id} key={folder.id}>{"\u00a0\u00a0".repeat(depth)}{folder.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                Word paragraph
                <select value={current} disabled={Boolean(busy) || !paragraphs.length} onChange={(event) => select(event.target.value)}>
                  {!paragraphs.length && <option value="">No section text detected</option>}
                  {paragraphs.map(({ location, text }) => (
                    <option value={location} key={location}>{[...copied].some((key) => key.startsWith(`${location} `)) ? "✓ " : ""}{location} · {text.slice(0, 75)}</option>
                  ))}
                </select>
              </label>
            </div>
            {selected && <blockquote>{selected.text}</blockquote>}
            <p className="panel-note">
              {Object.keys(manuscript.references).length} numbered references.
              {folderId && ` Only the ${paperCount} papers in this folder are searched.`} Passages are found on this computer, without the Claude API. They come from the Results and Methods of each paper, not its Introduction or Discussion.
              {isRxfp1 && (scope === "cited_and_related" || mode === "discussion_draft")
                && " RXFP1 related search sends focused search terms to the configured OpenAI embeddings API."}
            </p>
            <button className="primary" disabled={Boolean(busy) || !paragraphs.length || !folderId}>
              Find passages{current && ` for ${current}`}
            </button>
          </>
        )}
      </form>
      {busy && <p role="status">{busy}</p>}
      {error && <div className="error" role="alert">{error}</div>}
      {result && (
        <>
          <div className="copy-bar">
            <div className="copy-bar-info">
              <strong>Prompt for a browser LLM</strong>
              <span className="panel-note">{prompt.length.toLocaleString()} characters · ~{estimateTokens(prompt).toLocaleString()} tok</span>
              {copied.has(copyKey) && <span className="pill ok">Copied {only || current}</span>}
            </div>
            <div className="copy-bar-actions">
              {result.targets.length > 1 && (
                <select aria-label="Sentences to include" value={only} onChange={(event) => { setOnly(event.target.value); setSavedFile(""); }}>
                  <option value="">All {result.targets.length} sentences</option>
                  {result.targets.map((target) => <option value={target.location} key={target.location}>{target.location} only</option>)}
                </select>
              )}
              <button className="primary" onClick={() => void copy()} title="Paste it into Monica / ChatGPT / Claude / Gemini. Choose one sentence if the text box is too small.">
                Copy prompt
              </button>
              <button className="primary secondary" onClick={() => void save()} disabled={Boolean(busy)}>Save Markdown</button>
              {next && <button className="link-btn" onClick={() => select(next.location)} disabled={Boolean(busy)}>Next paragraph ({next.location})</button>}
            </div>
          </div>
          {savedFile && <div className="saved-note" role="status">Saved to {savedFile}</div>}
          <EvidenceView review={result} />
        </>
      )}
    </section>
  );
}
