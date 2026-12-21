// 検索結果のソースカード（複数論文 RAG の 1段落）。
import { useState } from "react";
import { ArticleTypeBadge } from "./ArticleTypeBadge.js";
import { CitedText } from "./markdown.js";
import type { CorpusSource, SectionGroup } from "./types.js";

export const SECTION_GROUP_LABEL: Record<SectionGroup, string> = {
  intro: "Intro",
  methods: "Methods",
  results: "Results",
  discussion: "Discussion",
  conclusion: "Conclusion",
  review: "Review",
  figure: "Figures",
  table: "Tables",
  other: "Other",
};

function ScoreBar({ score }: { score: number }) {
  const pct = Math.max(0, Math.min(100, score * 100));
  return (
    <div className="scorebar" title={`score: ${score.toFixed(4)}`}>
      <div className="scorebar-fill" style={{ width: `${pct}%` }} />
      <span className="scorebar-label">{score.toFixed(3)}</span>
    </div>
  );
}

const RANKING_LABEL: Record<NonNullable<CorpusSource["ranking"]>, string> = {
  hybrid: "Hybrid",
  vector: "Vector",
  legacy_vector: "RXFP1 vector",
  text_match: "Keyword",
};

export function CorpusSourceCard({
  source,
  flash,
  selected,
  onToggleSelect,
  onPreview,
}: {
  source: CorpusSource;
  flash?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  // 論文の本文の中でこの段落を開く
  onPreview: () => void;
}) {
  const [open, setOpen] = useState(false);
  const preview = source.text.length > 420 ? `${source.text.slice(0, 420)}...` : source.text;
  const section = source.subsection ? `${source.section} > ${source.subsection}` : source.section;
  const classes = [
    "source-card",
    source.cited ? "cited" : "",
    flash ? "flash" : "",
    selected === false ? "deselected" : "",
  ].filter(Boolean).join(" ");
  return (
    <div className={classes} id={`passage-${source.n}`}>
      <div className="source-head">
        {onToggleSelect && (
          <input
            type="checkbox"
            className="source-check"
            checked={selected !== false}
            onChange={onToggleSelect}
            aria-label={`Include S${source.n} in copy`}
          />
        )}
        <span className="source-idx">S{source.n}</span>
        <div className="source-cite">
          <div className="source-citekey">
            {source.label}
            <ArticleTypeBadge type={source.articleType} />
            <span className="pill group-pill">{SECTION_GROUP_LABEL[source.sectionGroup]}</span>
            {source.cited && <span className="pill ok">Cited</span>}
          </div>
          <div className="source-title">{source.title}</div>
          <div className="source-journal">
            {section} · ¶{source.paragraphIndex}/{source.totalParagraphs}
          </div>
        </div>
        {source.ranking ? <span className="pill">{RANKING_LABEL[source.ranking]}</span>
          : <ScoreBar score={source.score} />}
      </div>
      <div className="source-meta">
        {source.doi && (
          <a className="meta-doi" href={`https://doi.org/${source.doi}`} target="_blank" rel="noreferrer">
            DOI
          </a>
        )}
        {[source.journal, source.year].filter(Boolean).join(" · ") && (
          <span>{[source.journal, source.year].filter(Boolean).join(" · ")}</span>
        )}
        <button className="link-btn source-preview" onClick={onPreview}>
          Open in paper →
        </button>
      </div>
      {source.beforeText && (
        <div className="source-neighbor">
          <span className="neighbor-tag">Prev ¶</span> {source.beforeText}
        </div>
      )}
      <CitedText className="source-text" text={open ? source.text : preview} />
      {source.afterText && (
        <div className="source-neighbor">
          <span className="neighbor-tag">Next ¶</span> {source.afterText}
        </div>
      )}
      {source.text.length > 420 && (
        <button className="link-btn" onClick={() => setOpen((v) => !v)}>
          {open ? "Close" : "Show paragraph"}
        </button>
      )}
    </div>
  );
}
