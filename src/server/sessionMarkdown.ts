// RAG 画面の検索1回分を Obsidian の md にする。残すのは質問と、ブラウザの LLM に渡した段落だけ（回答は残さない）。
import { passageCitationLabel } from "../shared/citationLabel.js";
import type { CorpusQueryResult, CorpusSource } from "./corpusRag.js";

function formatTimestamp(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function sourceMarkdown(source: CorpusSource): string {
  const section = source.subsection ? `${source.section} > ${source.subsection}` : source.section;
  const cite = [source.journal, source.year].filter(Boolean).join(" · ");
  const links = [
    source.doi ? `[DOI](https://doi.org/${source.doi})` : "",
    source.sourceUrl ? `[Source](${source.sourceUrl})` : "",
  ].filter(Boolean).join(" ");
  const rankText =
    source.ranking === "legacy_vector"
      ? "RXFP1 vector"
      : source.ranking === "text_match"
        ? "Text match"
        : source.ranking === "hybrid"
          ? `Hybrid (RRF ${source.score.toFixed(4)})`
          : source.ranking === "vector"
            ? `Vector (${source.score.toFixed(4)})`
            : `Score: ${source.score.toFixed(4)}`;
  const head = [
    `#### [${passageCitationLabel(source)}] (S${source.n}) — ${section}`,
    `- ${rankText} · Paragraph ${source.paragraphIndex}/${source.totalParagraphs} · ${source.sectionGroup}`,
    source.title ? `- Title: ${source.title}` : "",
    cite ? `- Journal: ${cite}` : "",
    links ? `- Links: ${links}` : "",
  ].filter(Boolean).join("\n");
  // ±1 ¶ で前後の段落も渡したときは、どれが一致した段落かを残す。
  const text = source.beforeText || source.afterText
    ? [
      source.beforeText ? `[Previous ¶] ${source.beforeText}` : "",
      `[Matched ¶] ${source.text}`,
      source.afterText ? `[Next ¶] ${source.afterText}` : "",
    ].filter(Boolean).join("\n\n")
    : source.text;
  return `${head}\n\n${text}`;
}

export function sessionMarkdown(result: CorpusQueryResult, now = new Date()): string {
  const parts = ["---", "", `## Q: ${result.originalQuery}`];
  if (result.enQuery && result.enQuery !== result.originalQuery) parts.push("", `*EN: ${result.enQuery}*`);
  parts.push("", `*Date: ${formatTimestamp(now)}*`);
  if (result.scopeLabel) parts.push("", `*Scope: ${result.scopeLabel}*`);
  for (const note of result.searchNotes ?? []) parts.push("", note);
  const settings = [
    result.searchMode ?? "",
    `Top-K ${result.topK}`,
    result.perPaper ? `max ${result.perPaper}/paper` : "",
    result.articleTypes?.length ? `articles: ${result.articleTypes.join(", ")}` : "",
    result.sectionGroups?.length ? `sections: ${result.sectionGroups.join(", ")}` : "",
  ].filter(Boolean).join(" · ");
  parts.push("", `*Papers (${result.papers.length}): ${result.papers.map((p) => p.label).join(", ")} — ${settings}*`);
  parts.push("", `### Passages (${result.sources.length})`, "", result.sources.map(sourceMarkdown).join("\n\n"), "");
  return parts.join("\n");
}
