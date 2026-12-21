// 抽出した段落を、ブラウザの LLM（Monica / ChatGPT / Claude / Gemini 等）のテキストボックスに貼り付ける md に整形する。
import { MAIN_ARTICLE_TYPE_LABEL } from "../shared/articleType.js";
import { passageCitationLabel } from "../shared/citationLabel.js";
import type { CorpusQueryResult, CorpusSource } from "./types.js";

function sectionPath(source: CorpusSource): string {
  return source.subsection ? `${source.section} > ${source.subsection}` : source.section;
}

export function formatPassageBlock(source: CorpusSource, includeNeighbors = true): string {
  const firstAuthor = source.authors.split(",")[0]?.trim();
  const meta = [
    source.articleType ? `${MAIN_ARTICLE_TYPE_LABEL[source.articleType]} article` : "",
    firstAuthor ? `${firstAuthor} et al.` : "",
    source.year,
    source.journal,
    source.doi ? `DOI: ${source.doi}` : "",
  ]
    .filter(Boolean)
    .join(", ");

  const tag = passageCitationLabel(source);
  const lines = [
    `### [${tag}] — ${source.title}${meta ? ` (${meta})` : ""}`,
    `Section: ${sectionPath(source)} (${source.sectionGroup}), ¶${source.paragraphIndex}/${source.totalParagraphs}`,
    "",
  ];

  if (includeNeighbors && (source.beforeText || source.afterText)) {
    if (source.beforeText) lines.push(`[Previous ¶] ${source.beforeText}`, "");
    lines.push(`[Matched ¶] ${source.text}`);
    if (source.afterText) lines.push("", `[Next ¶] ${source.afterText}`);
  } else {
    lines.push(source.text);
  }
  return lines.join("\n");
}

export function formatCopyContext(
  result: CorpusQueryResult,
  selectedNs: ReadonlySet<number>,
  options: { includePrompt: boolean; includeNeighbors?: boolean } = { includePrompt: true },
): string {
  const picked = result.sources.filter((s) => selectedNs.has(s.n));
  if (!picked.length) return "";
  const includeNeighbors = options.includeNeighbors ?? true;
  const passages = picked.map((s) => formatPassageBlock(s, includeNeighbors)).join("\n\n");

  if (!options.includePrompt) {
    return passages;
  }

  const instructions = [
    "Answer the question below using ONLY the provided research article passages; do not add outside knowledge.",
    "Cite supporting passages using their [AuthorYear Section] tag in square brackets after each claim (e.g., [Wu2017 Results] or [Wu2017 Results; Roux2023 Discussion]). Use the exact bracketed tag shown at the start of each passage, and deduplicate identical tags within the same brackets.",
    "Do not use S-numbers or numeric reference brackets inside the article text (e.g., [12]) as citations.",
    "Attribute findings to each paper by its label (e.g., Montiel2026), compare agreements/discrepancies, and note when a statement relies on a Review, Introduction, or Discussion citation rather than direct Results in an Original article.",
    "If the provided passages do not contain enough information to answer part of the question, state that clearly.",
    "Reply in the same language as the Question.",
  ].map((line) => `- ${line}`).join("\n");

  const queryLines = [result.originalQuery];
  if (result.enQuery && result.enQuery !== result.originalQuery) {
    queryLines.push("", `Search query (EN): ${result.enQuery}`);
  }
  if (result.scopeLabel) {
    queryLines.push("", `Scope: ${result.scopeLabel} (${picked.length} passages from ${new Set(picked.map((p) => p.label)).size} papers)`);
  }

  return `## Instructions\n\n${instructions}\n\n## Question\n\n${queryLines.join("\n")}\n\n## Passages\n\n${passages}`;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}
