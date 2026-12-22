// Word 原稿の読み込み。1 段目: article-ingest の変換器で構造化 JSON（Article）にする（保存しない）。
// 2 段目: そこから、レビューに使う節・段落・引用だけを取り出す。
// 見出しと引用の判定は変換器（article-ingest/src/tools/importDocx.py）にだけ置く。
import { readDocx, type DocxManuscript } from "article-ingest/docx";
import type { Paragraph, Section, SectionType } from "article-ingest/types";
import type { Manuscript, ManuscriptBlock, ManuscriptSection } from "../shared/manuscript.js";
import { PATHS } from "./config.js";

const REVIEW_SECTION: Partial<Record<SectionType, ManuscriptSection>> = {
  introduction: "intro", methods: "methods", results: "results", case: "results",
  discussion: "discussion", limitations: "discussion", conclusions: "conclusion",
};

function block(paragraph: Paragraph): ManuscriptBlock {
  const citations = paragraph.marks.filter((mark) => mark.type === "xref" && mark.refType === "bibr");
  return {
    location: paragraph.xmlId ?? paragraph.id,
    text: paragraph.text,
    sentences: paragraph.sentences.map(({ span: [start, end] }) => ({
      text: paragraph.text.slice(start, end),
      // A range such as 3-5 keeps its inner references on the last number: "ref4 ref5".
      citations: [...new Set(citations.filter(({ span }) => span[0] >= start && span[0] < end)
        .flatMap(({ rid }) => (rid ?? "").split(/\s+/)).filter(Boolean).map((rid) => rid.replace(/^ref/, "")))],
    })),
  };
}

const plainBlock = (location: string, text: string): ManuscriptBlock => ({ location, text, sentences: [{ text, citations: [] }] });
const paragraphsOf = (section: Section): Paragraph[] => [...section.paragraphs, ...section.sections.flatMap(paragraphsOf)];

export function toManuscript({ article, locators, warnings, embeddedImages }: DocxManuscript): Manuscript {
  const sections: Manuscript["sections"] = {};
  const notes = [...warnings];
  const add = (name: ManuscriptSection, blocks: ManuscriptBlock[]) => {
    if (blocks.length) (sections[name] ??= []).push(...blocks);
  };
  for (const section of article.sections) {
    const name = REVIEW_SECTION[section.type];
    if (name) add(name, paragraphsOf(section).map(block));
    else if (section.type === "other" && !/^(?:statements?|declarations?)\b/i.test(section.title ?? "")) notes.push(`Section "${section.title ?? "(untitled)"}" is not part of the review.`);
  }
  for (const table of article.tables) {
    const place = locators[table.xmlId ?? ""];
    if (!place || !("table" in place)) continue;
    const caption = [table.label, table.caption].filter(Boolean).join(". ");
    if (place.caption) add("tables", [plainBlock(`P${place.caption}`, caption)]);
    add("tables", table.rows.flatMap((row, i) => row.some(Boolean) ? [plainBlock(`T${place.table}R${i + 1}`, row.join(" | "))] : []));
    add("tables", table.footnotes.flatMap((text, i) => place.notes[i] ? [plainBlock(`P${place.notes[i]}`, text)] : []));
  }
  for (const figure of article.figures) {
    const place = locators[figure.xmlId ?? ""];
    if (!place || !("paragraphs" in place)) continue;
    add("figures", [plainBlock(`P${place.paragraphs[0]}`, [figure.label, figure.caption].filter(Boolean).join(". "))]);
  }
  if (embeddedImages) notes.push("Embedded images were not analyzed. Figure legends and Word table cells were extracted.");
  return {
    title: article.meta.title ?? "", sections, notes,
    references: Object.fromEntries(article.references.flatMap(({ label, raw }) => label && raw ? [[label, raw]] : [])),
  };
}

export async function readManuscript(docx: Buffer): Promise<Manuscript> {
  return toManuscript(await readDocx(docx, { python: PATHS.manuscriptPython }));
}
