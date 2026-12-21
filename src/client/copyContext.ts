// 抽出した段落を、ブラウザの LLM（Monica / ChatGPT / Claude / Gemini 等）のテキストボックスに貼り付ける md に整形する。
// LLM 入力は 5 項目（段落ID・論文ラベル・論文種別・セクション種別・本文）に最小化し、
// タイトル・雑誌名・DOI・著者一覧・検索クエリ・フォルダ名は含めない。
import { MAIN_ARTICLE_TYPE_LABEL } from "../shared/articleType.js";
import { formatPassageId, llmSectionLabel } from "../shared/citationLabel.js";
import type { CorpusQueryResult, CorpusSource } from "./types.js";

export const QA_INSTRUCTIONS = [
  "提供された抜粋だけを使い、質問と同じ言語で答えてください。最初に結論を述べ、各主張の直後に根拠となる段落IDを角括弧で付けてください（例：[S1]、[S1, S2]）。引用には段落見出しのIDだけを使い、本文内の参考文献番号は使わないでください。",
  "主要な知見は論文ラベルで帰属を示してください。原著が直接報告した結果と、序論・考察・総説における先行研究の紹介や解釈を区別してください。同じ研究の再引用を独立した確認として扱わないでください。",
  "結論に関わる対象種、細胞・組織、処置、測定対象を明示してください。たとえば、mRNAの増加をタンパク質量の増加と言い換えないでください。知見が食い違う場合は、その論文・セクション・条件を示してください。質問対象について根拠が足りない場合は、別の対象から推定で埋めず、判断できないと明記してください。",
].join("\n\n");

export function formatPassageBlock(source: CorpusSource, includeNeighbors = true): string {
  const id = formatPassageId(source.n);
  const articleType = source.articleType ? MAIN_ARTICLE_TYPE_LABEL[source.articleType] : "Unknown";
  const sectionType = llmSectionLabel(source);
  const header = `[${id}] ${source.label} | ${articleType} | ${sectionType}`;

  const mainText = source.llmText ?? source.text;
  const beforeText = source.llmBeforeText ?? source.beforeText;
  const afterText = source.llmAfterText ?? source.afterText;

  if (includeNeighbors && (beforeText || afterText)) {
    const body = [
      beforeText ? `[Previous ¶] ${beforeText}` : "",
      `[Matched ¶] ${mainText}`,
      afterText ? `[Next ¶] ${afterText}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return `${header}\n${body}`;
  }
  return `${header}\n${mainText}`;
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

  return `## Instructions\n\n${QA_INSTRUCTIONS}\n\n## Question\n\n${result.originalQuery}\n\n## Passages\n\n${passages}`;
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
