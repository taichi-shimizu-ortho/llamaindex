// 正本（article-ingest の Article JSON）に構造化マーク（InlineMark）が付いている場合に限り、
// 数値のみの参考文献マーカー（xref[refType="bibr"]）を LLM 向け本文から安全に除去する。
// - 著者名・年表記（例: "James et al., 1977" や "Clohisy et al. (2009)" の年単独マーク）は保持する。
// - 図表参照（fig / table）や構造化マークの無いプレーンテキスト中の "[20]" / "(23)" は削除しない。
// - 原文データ・ビューア表示用テキスト・埋め込み用テキストは変更しない。
import type { Article, InlineMark, Section } from "article-ingest/types";

const NUMERIC_REF_SLICE = /^[\[\(]?\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*[\]\)]?$/;
const SEPARATOR_BETWEEN_REFS = /^\s*[,;–—-]\s*$/;
// 文中の語として参照番号を直接指す場合（例: "Reference 12 showed"）は削らない。
const REFERENTIAL_PREFIX = /\b(?:ref(?:erence)?s?|stud(?:y|ies)|article|paper|no\.?)\s+$/i;

interface Span {
  start: number;
  end: number;
}

function isSafeNumericBibrMark(text: string, mark: InlineMark): Span | null {
  if (mark.type !== "xref" || mark.refType !== "bibr") return null;
  if (!Array.isArray(mark.span) || mark.span.length !== 2) return null;
  const [start, end] = mark.span;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
    return null;
  }
  const slice = text.slice(start, end).trim();
  if (!NUMERIC_REF_SLICE.test(slice)) return null;
  // 4桁年号は上の \d{1,3} で既に弾かれるが、念のため明示的に数値範囲も確認する。
  const nums = (slice.match(/\d+/g) ?? []).map(Number);
  if (!nums.length || nums.some((n) => n <= 0 || n >= 1000)) return null;
  const before = text.slice(Math.max(0, start - 20), start);
  if (REFERENTIAL_PREFIX.test(before)) return null;
  return { start, end };
}

function mergeAdjacentRefSpans(text: string, spans: Span[]): Span[] {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const groups: Span[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    const prev = groups[groups.length - 1];
    if (next.start <= prev.end) {
      prev.end = Math.max(prev.end, next.end);
      continue;
    }
    const gap = text.slice(prev.end, next.start);
    if (SEPARATOR_BETWEEN_REFS.test(gap)) {
      prev.end = next.end;
    } else {
      groups.push({ ...next });
    }
  }
  return groups;
}

// グループ全体が丸ごと [ ... ] または ( ... ) に包まれていて、括弧内に他テキストが無ければ括弧ごと除去範囲に含める。
function expandEnclosingBrackets(text: string, group: Span): Span {
  let left = group.start;
  while (left > 0 && /\s/.test(text[left - 1])) left--;
  let right = group.end;
  while (right < text.length && /\s/.test(text[right])) right++;

  const open = left > 0 ? text[left - 1] : "";
  const close = right < text.length ? text[right] : "";
  if ((open === "[" && close === "]") || (open === "(" && close === ")")) {
    // 括弧直前にスペースがあれば 1 つ含めて綺麗にする（例: "soccer [6, 28]." -> "soccer."）
    let cutStart = left - 1;
    while (cutStart > 0 && text[cutStart - 1] === " ") cutStart--;
    return { start: cutStart, end: right + 1 };
  }
  return group;
}

export function stripStructuredNumericRefMarkers(text: string, marks?: readonly InlineMark[]): string {
  if (!text || !marks?.length) return text;
  const numericSpans = marks
    .map((mark) => isSafeNumericBibrMark(text, mark))
    .filter((span): span is Span => span !== null);
  if (!numericSpans.length) return text;

  const groups = mergeAdjacentRefSpans(text, numericSpans);
  const cuts = groups.map((g) => expandEnclosingBrackets(text, g));

  // 重なりをマージしてから後ろ向きに適用する代わりに前から組み立てる。
  const mergedCuts: Span[] = [];
  for (const cut of cuts.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const prev = mergedCuts[mergedCuts.length - 1];
    if (prev && cut.start <= prev.end) prev.end = Math.max(prev.end, cut.end);
    else mergedCuts.push({ ...cut });
  }

  let out = "";
  let cursor = 0;
  for (const cut of mergedCuts) {
    out += text.slice(cursor, cut.start);
    const leftChar = out.at(-1) ?? "";
    const rightChar = text[cut.end] ?? "";
    // 裸の数値マーカー除去で前後が密着しないようにする（例: "arthroplasty. 1 The" -> "arthroplasty. The"）
    const needsSpace =
      Boolean(leftChar && rightChar) &&
      /[A-Za-z0-9.,;:?!)\]]/.test(leftChar) &&
      /[A-Za-z0-9(\[]/.test(rightChar);
    if (needsSpace) out += " ";
    cursor = cut.end;
  }
  out += text.slice(cursor);

  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([.,;:?!])/g, "$1")
    .trim();
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// 正本 Article の本文段落から「正規化済み原文 -> 構造化数値参考文献マーカー除去済み本文」の対応表を作る。
// 変化があった段落のみ登録する。
export function canonicalLlmParagraphMap(article: Article): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (sections: readonly Section[]) => {
    for (const section of sections) {
      for (const para of section.paragraphs ?? []) {
        if (!para.text || !para.marks?.length) continue;
        const stripped = normalizeSpace(stripStructuredNumericRefMarkers(para.text, para.marks));
        const original = normalizeSpace(para.text);
        if (stripped && stripped !== original && !map.has(original)) {
          map.set(original, stripped);
        }
      }
      if (section.sections?.length) walk(section.sections);
    }
  };
  walk(article.sections ?? []);
  return map;
}

// 段落の LLM 向け本文。除去するマーカーが無い段落は undefined。
export function llmTextOf(text: string | undefined, lookup: Map<string, string>): string | undefined {
  if (!text || !lookup.size) return undefined;
  const stripped = lookup.get(normalizeSpace(text));
  return stripped && stripped !== text ? stripped : undefined;
}
