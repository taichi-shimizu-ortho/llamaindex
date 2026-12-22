import fs from "node:fs";
import path from "node:path";
import { isSupersededManuscript } from "article-ingest/manuscript";
import { assertNotBotCheckPage } from "./botCheck.js";
import { canonicalEntries, doiKey, projectCanonical, type CanonicalEntry } from "./canonicalStore.js";
import { citationBaseId, uniqueJsonId } from "./citationId.js";
import { PATHS } from "./config.js";
import { lookupJournalMetrics } from "./journalMetrics.js";
import type { MainArticleType } from "../shared/articleType.js";

const EXCLUDED_SECTION_TYPES = new Set(["references", "acknowledgements", "excluded"]);

export interface ArticleSubsection {
  title: string;
  content: string;
  paragraphs: string[];
}

export interface ArticleSection {
  title: string;
  type: string;
  content: string;
  paragraphs: string[];
  subsections: ArticleSubsection[];
}

export interface ArticleSet {
  id: string;
  sourceUrl: string;
  title: string;
  authors: string[];
  journal: string;
  year: string;
  doi: string;
  createdAt: string;
  sections: ArticleSection[];
  chunkCount: number;
  extractionSource?: string;
  legacyRxfp1Ids?: string[];
  // CLI 取り込みの元 MHTML（PATHS.outputDir からの相対パス）
  sourceMhtml?: string;
  // PDF取り込み原本（PATHS.outputDirからの相対パス）。
  sourcePdf?: string;
  // PubMed での分類（articleClassifier.ts が書く）。見つからなければ articleType は null
  pmid?: string;
  publicationTypes?: string[];
  articleType?: MainArticleType | null;
  // "manual" は PubMed に未収載の論文（accept 直後の原稿など）に手で付けた種別。分類し直さない
  articleTypeSource?: "pubmed" | "jats" | "manual";
  pubmedCheckedAt?: string;
  // 正本（article-ingest）から射影した論文だけが持つ。extractionSource は "article-json:<flavor>"
  canonicalId?: string;
  // 表示用の「Xiao2021」。article-ingest が著者と年から毎回作る（保存しない・鍵に使わない）。正本から読む論文だけが持つ
  authorYear?: string;
  qualityWarnings?: string[];
}

export interface ArticleHarvestOptions {
  sourceUrl?: string;
  html?: string;
  title?: string;
  jatsXml?: string;
}

function ensureOutputDir() {
  fs.mkdirSync(PATHS.articleOutputDir, { recursive: true });
}

function decodeHtmlEntities(s: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return s
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (match, code: string) => {
      const value = code.toLowerCase().startsWith("x")
        ? Number.parseInt(code.slice(1), 16)
        : Number.parseInt(code, 10);
      return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : match;
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match);
}

// <sub> はタグ除去でスペース化されると "H 2 O 2" のように壊れるため、
// 先にUnicodeの下付き文字へ変換する。<sup> は本文中の引用上付き番号なので除去する。
const SUBSCRIPT_MAP: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎",
};
function convertSub(s: string): string {
  return s.replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_m, inner: string) =>
    Array.from(decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")))
      .map((ch) => SUBSCRIPT_MAP[ch] ?? ch)
      .join(""),
  );
}

function formatHtmlCitations(s: string): string {
  let cited = s.replace(/<a\b[^>]*href=["']#(?:bibr|ref|R)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, "[$1]");
  cited = cited.replace(/<a\b[^>]*class=["'][^"']*\b(?:bibr|ref-link|citation)\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, "[$1]");
  return cited;
}

function stripTags(s: string): string {
  const cited = formatHtmlCitations(s);
  // 実体参照はタグを除いた後で戻す。先に戻すと "P &lt; .01 … (P &gt;" の間がタグと見なされて消える。
  const text = convertSub(cited)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<table\b[\s\S]*?<\/table>/gi, " ")
    .replace(/<figcaption\b[\s\S]*?<\/figcaption>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(text)
    .replace(/\s+/g, " ")
    .trim();
}

function attr(tag: string, name: string): string {
  const re = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, "i");
  return decodeHtmlEntities(tag.match(re)?.[1]?.trim() ?? "");
}

function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/https?:\/\//g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "article";
}

function classifySection(title: string): string {
  const t = title.toLowerCase().replace(/:$/, "").trim();
  if (t.includes("method") || t.includes("material") || t.includes("study design")) return "materials|methods";
  if (t.includes("result")) return "results";
  if (t.includes("discussion")) return "discussion";
  if (t.includes("conclusion")) return "conclusion";
  if (t.includes("introduction") || t === "intro") return "intro";
  if (t.includes("abstract")) return "abstract";
  if (t.includes("reference")) return "references";
  if (t.includes("acknowledg") || t.includes("supporting information") || t.includes("supplementary")) return "excluded";
  if (t.includes("outline") || t.includes("cited by") || t.includes("article metrics") || t.includes("recommended articles") || t.includes("keywords") || t.includes("cookie")) return "excluded";
  return "other";
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": "llamaindex-article-web/1.0" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

// SAGE / Science（Atypon）のページは citation_* を持たず、Dublin Core（dc.Title / dc.Creator / dc.Date）だけを持つ。
// <title> は「題名 - 著者, …, 年」や「題名 | Science」なので最後の手段にする。
function inferTitle(html: string, fallback = ""): string {
  const citationTitle =
    html.match(/<meta[^>]+name=["']citation_title["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]+name=["']dc\.title["'][^>]+content=["']([^"']+)["']/i)?.[1];
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const title = stripTags(citationTitle ?? h1 ?? titleTag ?? fallback).slice(0, 260);
  return title.replace(/\s*-\s*ScienceDirect$/i, "").trim();
}

function inferAuthors(html: string): string[] {
  const metas = Array.from(html.matchAll(/<meta[^>]+name=["']citation_author["'][^>]+content=["']([^"']+)["'][^>]*>/gi))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
  if (metas.length) return metas;

  const dcCreators = Array.from(html.matchAll(/<meta[^>]+name=["']dc\.creator["'][^>]+content=["']([^"']+)["'][^>]*>/gi))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
  if (dcCreators.length) return dcCreators;

  const sdMatches = Array.from(
    html.matchAll(/<span\b[^>]*class=["'][^"']*given-name[^"']*["'][^>]*>([\s\S]*?)<\/span>\s*<span\b[^>]*class=["'][^"']*surname[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi),
  )
    .map((m) => `${stripTags(m[1])} ${stripTags(m[2])}`.trim())
    .filter(Boolean);
  if (sdMatches.length) return sdMatches;

  return Array.from(html.matchAll(/<span\b[^>]+property=["']author["'][^>]*>([\s\S]*?)<\/span>/gi))
    .map((m) => stripTags(m[1] ?? "").replace(/,\s*(MSc|MD|PhD|FRCS|MBA)\b.*$/i, ""))
    .filter(Boolean);
}

export function inferMeta(html: string, sourceUrl: string) {
  const meta = (name: string) =>
    stripTags(html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']+)["']`, "i"))?.[1] ?? "");
  // dc.Identifier は出版社の記事番号（例: Science の "aaa6090"）のこともあるので、DOI の形のものだけ採る。
  const dcDoi = Array.from(html.matchAll(/<meta[^>]+name=["']dc\.identifier["'][^>]+content=["']([^"']+)["']/gi))
    .map((m) => m[1].trim().replace(/^doi:\s*/i, ""))
    .find((value) => /^10\.\d{4,9}\//.test(value));
  const doi = meta("citation_doi") || dcDoi || sourceUrl.match(/\b10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)?.[0] || "";
  const year =
    [meta("citation_publication_date"), meta("citation_date"), meta("citation_online_date"), meta("dc.Date")]
      .map((value) => value.match(/\d{4}/)?.[0])
      .find(Boolean) ?? "";
  return {
    journal: meta("citation_journal_title"),
    year,
    doi: doi.toLowerCase(),
  };
}

function extractTagContent(html: string, startIndex: number, tag: string): string {
  let depth = 1;
  let i = startIndex;
  const openRegex = new RegExp(`<${tag}\\b`, "ig");
  const closeRegex = new RegExp(`<\/${tag}>`, "ig");
  
  openRegex.lastIndex = startIndex;
  closeRegex.lastIndex = startIndex;
  
  while (depth > 0) {
    const nextOpen = openRegex.exec(html);
    const nextClose = closeRegex.exec(html);
    
    if (!nextClose) return "";
    
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      openRegex.lastIndex = nextOpen.index + 1;
      closeRegex.lastIndex = nextOpen.index + 1;
    } else {
      depth--;
      i = nextClose.index;
      openRegex.lastIndex = nextClose.index + 1;
    }
  }
  return html.slice(startIndex, i);
}

// 開始タグにマッチする要素を、入れ子を数えて丸ごと取り除く。
function removeBlocks(html: string, openTag: RegExp): string {
  let out = html;
  for (let m = out.match(openTag); m && m.index != null; m = out.match(openTag)) {
    const tag = (m[0].match(/^<(\w+)/)?.[1] ?? "div").toLowerCase();
    const start = m.index + m[0].length;
    const inner = extractTagContent(out, start, tag);
    const end = inner ? start + inner.length + `</${tag}>`.length : start;
    out = out.slice(0, m.index) + out.slice(end);
  }
  return out;
}

function inferAbstractParagraphs(html: string): string[] {
  // ScienceDirect は Highlights / Graphical abstract も class="abstract …" で包むので、先に外す。
  const withoutHighlights = removeBlocks(
    html,
    /<(?:div|section)\b[^>]*class=["'][^"']*\b(?:author-highlights|graphical)\b[^"']*["'][^>]*>/i,
  );
  // 1. Try to extract from known abstract sections in body
  const abstractIds = ["abstract", "abstracts", "structured-abstract", "editor-abstract", "abstract-content", "author-highlights"];
  for (const id of abstractIds) {
    // author-highlights は本当の abstract が無いときの最後の手段なので、元の HTML から探す。
    const source = id === "author-highlights" ? html : withoutHighlights;
    const sectionMatch = source.match(new RegExp(`<section\\b[^>]*(?:id=["'](?:[^"']*[-_])?${id}["']|class=["'][^"']*\\b${id}\\b[^"']*["'])[^>]*>`, "i"));
    if (sectionMatch && sectionMatch.index != null) {
      const startIndex = sectionMatch.index + sectionMatch[0].length;
      const inner = extractTagContent(source, startIndex, "section");
      if (inner) {
        const cleanInner = inner.replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, "");
        const paras = paragraphTexts(cleanInner);
        if (paras.length) return paras;
      }
    }
    
    const divMatch = source.match(new RegExp(`<div\\b[^>]*(?:id=["'](?:[^"']*[-_])?${id}["']|class=["'][^"']*\\b${id}\\b[^"']*["'])[^>]*>`, "i"));
    if (divMatch && divMatch.index != null) {
      const startIndex = divMatch.index + divMatch[0].length;
      const inner = extractTagContent(source, startIndex, "div");
      if (inner) {
        const cleanInner = inner.replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, "");
        const paras = paragraphTexts(cleanInner);
        if (paras.length) return paras;
      }
    }
  }

  // 2. Original fallback logic: look for text "Abstract" block markers
  const blocks = Array.from(html.matchAll(/<(h[1-4]|p|div)\b[^>]*>([\s\S]*?)<\/\1>/gi)).map((m) => ({
    tag: (m[1] ?? "").toLowerCase(),
    html: m[0] ?? "",
    text: stripTags(m[2] ?? ""),
    start: m.index ?? 0,
    end: (m.index ?? 0) + (m[0] ?? "").length,
  }));
  const marker = blocks.find((block) => /^abstract:?$/i.test(block.text));
  if (marker) {
    const rest = html.slice(marker.end);
    const paragraphs: string[] = [];
    for (const match of rest.matchAll(/<(h[1-4]|p|div)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const tag = (match[1] ?? "").toLowerCase();
      const text = stripTags(match[2] ?? "");
      if (!text) continue;
      if (/^h[1-4]$/.test(tag)) break;
      if (/^(?:keywords?|key words?|mini review|article type|introduction|background|references?)\b/i.test(text)) break;
      paragraphs.push(text);
    }
    if (paragraphs.length) return paragraphs;
  }

  // 3. Metadata fallback (only if no full text abstract is found)
  const metaAbstract =
    stripTags(
      html.match(/<meta[^>]+(?:name|property)=["'](?:citation_abstract|dc\.description|og:description|description)["'][^>]+content=["']([^"']+)["'][^>]*>/i)?.[1] ?? "",
    );
  if (metaAbstract) {
    if (metaAbstract.endsWith("…") || metaAbstract.endsWith("...")) {
      const prefix = metaAbstract.replace(/…|\.\.\.$/, "").trim();
      if (prefix.length > 20) {
        const bodyMatch = paragraphTexts(html).find(p => 
          p.startsWith(prefix) || 
          p.replace(/\s+/g, " ").startsWith(prefix.replace(/\s+/g, " "))
        );
        if (bodyMatch) return [bodyMatch];
      }
    }
    return [metaAbstract];
  }

  return [];
}

function inferFigureSections(html: string): ArticleSection[] {
  // 1. Try extracting actual <figure> elements from the document
  const figures: ArticleSection[] = [];
  const figMatches = Array.from(html.matchAll(/<figure\b([^>]*?)>([\s\S]*?)<\/figure>/gi));
  
  if (figMatches.length > 0) {
    for (const m of figMatches) {
      const attrs = m[1];
      const content = m[2];
      
      const idMatch = attrs.match(/id=["']([^"']+)["']/i);
      const id = idMatch ? idMatch[1] : "";
      
      const imgMatch = content.match(/<img\b[^>]*?src=["']([^"']+)["']/i);
      const imageUrl = imgMatch ? imgMatch[1] : "";
      
      const figcaptionMatch = content.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);
      let legend = "";
      let title = "";
      
      if (figcaptionMatch) {
        const figcaptionContent = figcaptionMatch[1];
        const titleMatch = figcaptionContent.match(/<span\b[^>]*class=["']heading["'][^>]*>([\s\S]*?)<\/span>/i)
          || figcaptionContent.match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i)
          || figcaptionContent.match(/<b>([\s\S]*?)<\/b>/i);
        
        if (titleMatch) {
          title = stripTags(titleMatch[1]).replace(/[.\s]+$/g, "").trim();
        }
        legend = stripTags(figcaptionContent);
      }
      
      if (!title) {
        title = id ? `Figure ${id}` : "Figure";
      }

      // Skip figure elements that actually represent tables
      const isTableFigure = 
        /\btable\b/i.test(attrs) ||
        /^T\d+/i.test(id) ||
        /^table\b/i.test(title) ||
        /<table\b/i.test(content);
      if (isTableFigure) continue;

      // Normalize "Fig. 1" to "Figure 1" for consistent frontend matching
      title = title.replace(/^fig\b\.?/i, "Figure").trim();
      
      if (!legend) {
        legend = stripTags(content);
      }
      
      const contentText = imageUrl ? `[Image URL: ${imageUrl}]\n\n${legend}` : legend;
      
      figures.push({
        title,
        type: "figure",
        content: contentText,
        paragraphs: [contentText],
        subsections: [],
      });
    }
    return figures;
  }

  // 2. Fallback to old marker-based logic for document structures without <figure> tags
  const marker = html.match(/<p\b[^>]*>\s*(?:<(?:strong|b)\b[^>]*>\s*)?Figure\s+legends?(?:\s*<\/(?:strong|b)>)?\s*<\/p>/i);
  if (!marker || marker.index == null) return [];

  const rest = html.slice(marker.index + marker[0].length);
  const blocks = Array.from(rest.matchAll(/<(h[1-4]|p|div)\b[^>]*>([\s\S]*?)<\/\1>/gi))
    .map((m) => ({
      tag: (m[1] ?? "").toLowerCase(),
      text: stripTags(m[2] ?? ""),
    }))
    .filter((block) => block.text);

  const sections: ArticleSection[] = [];
  let current: ArticleSection | null = null;

  for (const block of blocks) {
    if (/^h[1-4]$/.test(block.tag) || /^(?:References?|Acknowledg|Funding|Conflict)\b/i.test(block.text)) break;
    const figureTitle = block.text.match(/^(Figure\s+\d+[A-Za-z]?\.?\s*)(.*)/i);

    if (figureTitle) {
      if (current) sections.push(current);
      const title = figureTitle[1].replace(/[.\s]+$/g, "").trim();
      const firstLegend = figureTitle[2]?.trim();
      current = {
        title,
        type: "figure",
        content: firstLegend,
        paragraphs: firstLegend ? [firstLegend] : [],
        subsections: [],
      };
      continue;
    }

    if (current) {
      current.paragraphs.push(block.text);
      current.content = current.paragraphs.join("\n\n");
    }
  }

  if (current) sections.push(current);
  return sections;
}

function bodyMatter(html: string): string {
  let rest = html;
  
  const patterns = [
    /<(?:section|div)\b[^>]*(?:id=["'](?:bodymatter|article-body)["']|class=["'][^"']*\barticle(?:__|-)?body\b[^"']*["']|property=["']articleBody["'])/i,
    /<(?:section|div)\b[^>]*(?:class=["'][^"']*\barticle-section__content\b[^"']*["'])/i,
    /<(?:section|div)\b[^>]*(?:id=["']body["']|class=["'][^"']*\bbody-text\b[^"']*["'])/i
  ];
  
  let bodyStart = -1;
  for (const pat of patterns) {
    bodyStart = html.search(pat);
    if (bodyStart >= 0) break;
  }

  if (bodyStart >= 0) {
    rest = html.slice(bodyStart);
  } else {
    const abstractEnd = html.search(/<\/section>\s*<\/section>[\s\S]{0,200}<section\b[^>]*id=["']bodymatter/i);
    if (abstractEnd >= 0) rest = html.slice(abstractEnd);
  }

  const end = rest.search(/<h[2-4]\b[^>]*>(?:<[^>]+>|\s)*(?:Acknowledgements?|Acknowledgments?|Competing\s+Interests|Conflict\s+of\s+Interest|Funding|Author\s+Contributions|Data\s+Availability|ORCID|Footnote|References|Supplementary\s+Materials?|Supporting\s+Information|Article Metrics|Recommended articles)\b/i);
  return rest.slice(0, end > 0 ? end : undefined);
}

function headingMarkers(html: string) {
  return Array.from(html.matchAll(/<h([2-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi))
    .map((m) => ({
      level: Number(m[1]),
      title: stripTags(m[2] ?? ""),
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    }))
    .filter((h) => h.title);
}

function isBoilerplateParagraph(text: string): boolean {
  const t = text.trim();
  return /^https?:\/\/(?:dx\.)?doi\.org\/10\.\d{4,9}\/\S+\s+Digital Object Identifier \(DOI\)$/i.test(t);
}

function stripTagsNoTable(s: string): string {
  const text = convertSub(s)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<figcaption\b[\s\S]*?<\/figcaption>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(text)
    .replace(/\s+/g, " ")
    .trim();
}

function convertTableToMarkdown(tableHtml: string): string {
  const rows = Array.from(tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
  if (rows.length === 0) return "";

  const markdownRows: string[] = [];
  let colCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const rowContent = rows[i][1];
    const cells = Array.from(rowContent.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi))
      .map(m => stripTagsNoTable(m[2]));
    
    if (cells.length === 0) continue;
    if (cells.length > colCount) colCount = cells.length;

    const mdLine = "| " + cells.join(" | ") + " |";
    markdownRows.push(mdLine);

    if (i === 0) {
      const sep = "| " + Array(cells.length).fill("---").join(" | ") + " |";
      markdownRows.push(sep);
    }
  }

  return markdownRows.join("\n");
}

function paragraphTexts(html: string): string[] {
  const items: { index: number; text: string }[] = [];
  const processedRanges: [number, number][] = [];

  // 段落の開始タグ。id は par0010 / p0010（ScienceDirect）/ abspara0010 などを拾う。
  // div は入れ子を数えて閉じタグを探し、段落の中の段落（リスト項目など）は二重に拾わない。
  const paraOpen = /<(div|p)\b[^>]*(?:id=["'](?:[a-z]*para?|p)\d+["']|role=["']paragraph["']|class=["'][^"']*(?:paragraph|para)[^"']*["'])[^>]*>|<(p)\b[^>]*>/gi;
  let consumedUntil = 0;
  for (const m of html.matchAll(paraOpen)) {
    const start = m.index ?? 0;
    if (start < consumedUntil) continue;
    const tag = (m[1] || m[2] || "p").toLowerCase();
    const innerStart = start + m[0].length;
    const inner = extractTagContent(html, innerStart, tag);
    // 段落を包むだけの入れ物（中に段落がある div）は飛ばし、中の段落を拾う。
    if (tag === "div" && new RegExp(paraOpen.source, "i").test(inner)) continue;
    consumedUntil = innerStart + inner.length;
    const text = stripTags(inner);
    if (text && !isBoilerplateParagraph(text)) {
      items.push({ index: start, text });
    }
  }

  // Extract <figure> elements that represent tables (including their <figcaption>)
  const figTableMatches = Array.from(html.matchAll(/<figure\b([^>]*?)>([\s\S]*?)<\/figure>/gi));
  for (const m of figTableMatches) {
    const attrs = m[1];
    const content = m[2];
    const isTable = /\btable\b/i.test(attrs) || /<table\b/i.test(content) || /^T\d+/i.test(attrs);
    if (!isTable) continue;

    const start = m.index ?? 0;
    const end = start + m[0].length;
    processedRanges.push([start, end]);

    const tableMatch = content.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i);
    const figcaptionMatch = content.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);

    const captionText = figcaptionMatch ? stripTagsNoTable(figcaptionMatch[1]) : "";
    const tableMd = tableMatch ? convertTableToMarkdown(tableMatch[0]) : "";

    if (tableMd) {
      const fullText = captionText ? `**${captionText}**\n\n${tableMd}` : tableMd;
      items.push({ index: start, text: fullText });
    }
  }

  // Extract any remaining standalone <table> elements
  const tableMatches = Array.from(html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi));
  for (const m of tableMatches) {
    const start = m.index ?? 0;
    if (processedRanges.some(([rStart, rEnd]) => start >= rStart && start <= rEnd)) {
      continue;
    }
    const md = convertTableToMarkdown(m[0]);
    if (md) {
      items.push({ index: start, text: md });
    }
  }

  items.sort((a, b) => a.index - b.index);
  const results = items.map(item => item.text);

  if (results.length) return results;

  const fallback = stripTags(html);
  return fallback && !isBoilerplateParagraph(fallback) ? [fallback] : [];
}

function sectionContent(html: string): string {
  return paragraphTexts(html).join("\n\n");
}

export function buildSections(html: string): ArticleSection[] {
  const body = bodyMatter(html);
  const headings = headingMarkers(body);
  let h2s = headings.filter((h) => h.level === 2);
  let top = headings.filter((h) => h.level === 2 && !EXCLUDED_SECTION_TYPES.has(classifySection(h.title)));

  if (top.filter((h) => classifySection(h.title) !== "abstract").length === 0) {
    const h3s = headings.filter((h) => h.level === 3);
    if (h3s.length > 0) {
      h2s = [...h2s, ...h3s].sort((a, b) => a.start - b.start);
      top = h2s.filter((h) => !EXCLUDED_SECTION_TYPES.has(classifySection(h.title)));
    }
  }

  const methods = top.find((h) => classifySection(h.title) === "materials|methods");
  const hasIntroHeading = top.some((h) => classifySection(h.title) === "intro");
  const sections: ArticleSection[] = [];
  const abstractParas = inferAbstractParagraphs(html);
  const figureSections = inferFigureSections(html);

  if (abstractParas.length && !top.some((h) => classifySection(h.title) === "abstract")) {
    sections.push({
      title: "Abstract",
      type: "abstract",
      content: abstractParas.join("\n\n"),
      paragraphs: abstractParas,
      subsections: [],
    });
  }

  const firstMain = top.find((h) => classifySection(h.title) !== "abstract");
  if (!hasIntroHeading && firstMain && firstMain.start > 0) {
    const firstType = classifySection(firstMain.title);
    if (firstType === "materials|methods" || firstType === "intro" || firstType === "results" || firstType === "other") {
        const introHtml = body.slice(0, firstMain.start);
        const introParas = paragraphTexts(introHtml);
        const abstractTexts = new Set(abstractParas);
        const uniqueIntro = introParas.filter(p => !abstractTexts.has(p) && p.length > 20);
        if (uniqueIntro.length) {
          sections.push({
            title: "Introduction",
            type: "intro",
            content: uniqueIntro.join("\n\n"),
            paragraphs: uniqueIntro,
            subsections: [],
          });
        }
    }
  }

  for (let i = 0; i < top.length; i += 1) {
    const h = top[i];
    const next = h2s.find((nextH) => nextH.start > h.start)?.start ?? body.length;
    const block = body.slice(h.end, next);
    const subHeads = headingMarkers(block).filter((sub) => sub.level === 3 || sub.level === 4);
    const firstSub = subHeads[0]?.start ?? -1;
    const mainHtml = firstSub >= 0 ? block.slice(0, firstSub) : block;
    const mainParas = paragraphTexts(mainHtml);
    const subsections: ArticleSubsection[] = [];
    let parentSubsection = "";

    for (let j = 0; j < subHeads.length; j += 1) {
      const sub = subHeads[j];
      const nextSub = subHeads[j + 1]?.start ?? block.length;
      const subBlock = block.slice(sub.end, nextSub);
      const subParas = paragraphTexts(subBlock);
      if (sub.level === 3) parentSubsection = sub.title.replace(/:$/, "");
      const title = sub.level === 4 && parentSubsection
        ? `${parentSubsection} > ${sub.title.replace(/:$/, "")}`
        : sub.title.replace(/:$/, "");
      if (!subParas.length) continue;
      subsections.push({
        title,
        content: subParas.join("\n\n"),
        paragraphs: subParas,
      });
    }

    sections.push({
      title: h.title,
      type: classifySection(h.title),
      content: mainParas.join("\n\n"),
      paragraphs: mainParas,
      subsections,
    });
  }

  if (sections.length === 0 || (sections.length === 1 && sections[0].type === "abstract")) {
    const mainParas = paragraphTexts(body);
    const abstractSet = new Set(sections[0]?.paragraphs || []);
    const remainingParas = mainParas.filter((p) => !abstractSet.has(p));
    if (remainingParas.length) {
      sections.push({
        title: "Main Text",
        type: "other",
        content: remainingParas.join("\n\n"),
        paragraphs: remainingParas,
        subsections: [],
      });
    }
  }

  sections.push(...figureSections);

  const validSections = sections.filter((section) => section.paragraphs.length || section.subsections.some((sub) => sub.paragraphs.length));
  
  // If we found abstract paragraphs but no Abstract section survived the filter, add it
  if (abstractParas.length && !validSections.some((s) => s.type === "abstract")) {
    validSections.unshift({
      title: "Abstract",
      type: "abstract",
      content: abstractParas.join("\n\n"),
      paragraphs: abstractParas,
      subsections: [],
    });
  }
  
  return validSections;
}

// 旧形式（article_sets/<id>.json）のパス。取り込み・PDF・分類の書き込み先はこちら。
export function articleSetPath(id: string): string {
  return path.join(PATHS.articleOutputDir, `${id}.json`);
}

/* ------------------------------------------------------------------ *
 * 論文の目録：正本（article-ingest）の射影と旧 article_sets/ を合わせたもの
 *
 * - 同じ DOI が両方にあれば正本を優先し、旧 JSON は読まない（消しもしない）。
 * - 射影の id は同じ DOI の旧 id、無ければ正本の aliases[0]、それも無ければ正本の id。
 *   新しい論文には別名を付けないので、正本の id がそのまま id になる（表示は authorYear）。
 *   別名を持つ既存の論文は id が変わらないので library.json・フォルダ・引用ラベル・保存済みの md・埋め込みはそのまま使える。
 * - DOI の無い論文と、正本に無い論文（PDF 由来など）は article_sets/ から読む。
 * ------------------------------------------------------------------ */

interface LegacyEntry {
  id: string;
  file: string;
  set: ArticleSet;
}

type CatalogEntry =
  | { id: string; source: "canonical"; file: string; canonical: CanonicalEntry }
  | { id: string; source: "legacy"; file: string; legacy: LegacyEntry };

let legacyCache: { stamp: string; entries: LegacyEntry[] } | null = null;

function legacyEntries(): LegacyEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(PATHS.articleOutputDir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const files = names.map((name) => path.join(PATHS.articleOutputDir, name));
  const stamp = files.map((file) => `${file}:${fs.statSync(file).mtimeMs}`).join("|");
  if (legacyCache?.stamp === stamp) return legacyCache.entries;
  const entries: LegacyEntry[] = [];
  for (const file of files) {
    try {
      const set = JSON.parse(fs.readFileSync(file, "utf-8")) as ArticleSet;
      entries.push({ id: path.basename(file, ".json"), file, set });
    } catch {
      // 読めない JSON は一覧に出さない（従来どおり、開こうとしたときにエラーになる）
    }
  }
  legacyCache = { stamp, entries };
  return entries;
}

function catalog(): Map<string, CatalogEntry> {
  const legacy = legacyEntries();
  const legacyById = new Map(legacy.map((entry) => [entry.id, entry]));
  const legacyByDoi = new Map<string, string>();
  for (const entry of legacy) {
    const doi = doiKey(entry.set.doi);
    if (doi && !legacyByDoi.has(doi)) legacyByDoi.set(doi, entry.id);
  }

  const out = new Map<string, CatalogEntry>();
  const shadowed = new Set<string>();
  for (const canonical of canonicalEntries()) {
    // 出版版に移った原稿は出さない。原稿の id と別名は出版版の aliases に移っているので、
    // 古い id で呼ばれても resolveArticleId が出版版に直す。
    if (isSupersededManuscript(canonical.article)) continue;
    const legacyId = canonical.doi ? legacyByDoi.get(canonical.doi) : undefined;
    let id = legacyId ?? canonical.aliases[0] ?? canonical.canonicalId;
    const clash = legacyById.get(id);
    if (clash && doiKey(clash.set.doi) !== canonical.doi) {
      console.warn(`[canonical] alias ${id} of ${canonical.canonicalId} is another paper in article_sets; using ${canonical.canonicalId}`);
      id = canonical.canonicalId;
    }
    if (out.has(id)) {
      console.warn(`[canonical] ${canonical.canonicalId} and ${(out.get(id) as { canonical: CanonicalEntry }).canonical.canonicalId} both map to ${id}; keeping the first`);
      continue;
    }
    out.set(id, { id, source: "canonical", file: canonical.file, canonical });
    if (legacyId) shadowed.add(legacyId);
    if (legacyById.has(id)) shadowed.add(id);
  }
  for (const entry of legacy) {
    if (shadowed.has(entry.id) || out.has(entry.id)) continue;
    out.set(entry.id, { id: entry.id, source: "legacy", file: entry.file, legacy: entry });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * library.json（50_article-json と共有）のキーと本アプリの id の対応
 *
 * 共有ファイルの文献キーは正本 id。本アプリの id（旧 id / aliases[0] / 正本 id）とは
 * library.ts が読み書きの境界でこの表を使って変換する。正本の無い旧 article_sets だけの文献は
 * 表に入れない（どちらの向きでも同じ id のまま）。
 * ------------------------------------------------------------------ */

export interface LibraryIdMaps {
  // 本アプリの id・正本の aliases・正本 id → 正本 id
  toStore: Map<string, string>;
  // 正本 id → 本アプリの id
  fromStore: Map<string, string>;
}

let idMapsCache: { legacy: LegacyEntry[]; canonical: CanonicalEntry[]; maps: LibraryIdMaps } | null = null;

export function libraryIdMaps(): LibraryIdMaps {
  const legacy = legacyEntries();
  const canonical = canonicalEntries();
  if (idMapsCache?.legacy === legacy && idMapsCache.canonical === canonical) return idMapsCache.maps;

  const entries = [...catalog().values()];
  const appIds = new Set(entries.map((entry) => entry.id));
  const toStore = new Map<string, string>();
  const fromStore = new Map<string, string>();
  for (const entry of entries) {
    if (entry.source !== "canonical") continue;
    toStore.set(entry.id, entry.canonical.canonicalId);
    fromStore.set(entry.canonical.canonicalId, entry.id);
  }
  // 別名と正本 id でも引けるようにする。ただし目録にある別の論文の id は奪わない
  // （正本の別名が article_sets の別論文と同じ名前のとき、catalog() は正本 id で出している）。
  // 出版版に移った原稿は飛ばす。原稿の id は出版版の aliases に入っているので、そちらの正本 id に寄る。
  for (const entry of canonical) {
    if (isSupersededManuscript(entry.article)) continue;
    for (const key of [entry.canonicalId, ...entry.aliases]) {
      if (!toStore.has(key) && !appIds.has(key)) toStore.set(key, entry.canonicalId);
    }
  }
  const maps = { toStore, fromStore };
  idMapsCache = { legacy, canonical, maps };
  return maps;
}

function safeArticleId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_.-]/g, "");
}

// 論文の本文がどこにあるか（正本ならそのファイル）。埋め込みのキャッシュの鮮度判定に使う。
export function articleSetSourcePath(id: string): string {
  return catalog().get(safeArticleId(id))?.file ?? articleSetPath(safeArticleId(id));
}

export function canonicalEntryFor(id: string): CanonicalEntry | undefined {
  const entry = catalog().get(safeArticleId(id));
  return entry?.source === "canonical" ? entry.canonical : undefined;
}

export function loadArticleSet(id: string): ArticleSet {
  const safeId = safeArticleId(id);
  const entry = catalog().get(safeId);
  if (entry?.source === "canonical") return projectCanonical(entry.canonical, entry.id);
  // 旧形式は毎回読み直す（呼び出し側が書き換えて保存することがあるので、共有の物を返さない）
  return JSON.parse(fs.readFileSync(articleSetPath(safeId), "utf-8")) as ArticleSet;
}

export interface CatalogArticle {
  id: string;
  canonical?: CanonicalEntry;
  // 返した物は使い回すことがあるので、書き換えない
  load: () => ArticleSet;
}

// 全論文をまとめて読むときに使う。loadArticleSet や canonicalEntryFor を論文ごとに呼ぶと、
// そのたびに全ファイルの更新時刻を調べるので、論文数の 2 乗の時間がかかる。
export function catalogArticles(): CatalogArticle[] {
  return [...catalog().values()].map((entry) => entry.source === "canonical"
    ? { id: entry.id, canonical: entry.canonical, load: () => projectCanonical(entry.canonical, entry.id) }
    : { id: entry.id, load: () => entry.legacy.set });
}

// 論文のファイルが変わらない限り、同じ 2 つの配列を返す。読み込んだ結果を使い回せるかの判定に使う。
export function catalogVersion(): readonly [unknown, unknown] {
  return [legacyEntries(), canonicalEntries()];
}

export function readCatalogArticleSets(ids: ReadonlySet<string>): ArticleSet[] {
  return [...catalog().values()].filter((entry) => ids.has(entry.id))
    .map((entry) => entry.source === "canonical"
      ? projectCanonical(entry.canonical, entry.id)
      : { ...entry.legacy.set, id: entry.id });
}

export function resolveArticleId(id: string): string {
  const safeId = safeArticleId(id);
  const entries = catalog();
  if (entries.has(safeId)) return safeId;
  // 正本の id（DOI 由来）や別名で呼ばれたら、目録の id に直す
  for (const entry of entries.values()) {
    if (entry.source === "canonical" && (entry.canonical.canonicalId === safeId || entry.canonical.aliases.includes(safeId))) {
      return entry.id;
    }
  }
  if (!safeId.startsWith("rxfp1.")) return safeId;
  return listArticleSets().find((set) => set.legacyRxfp1Ids?.includes(safeId))?.id ?? safeId;
}

export function listArticleSets() {
  return [...catalog().values()]
    .map((entry) => {
      const set = entry.source === "canonical" ? projectCanonical(entry.canonical, entry.id) : entry.legacy.set;
      const metrics = lookupJournalMetrics(set.journal);
      return {
        id: entry.id,
        title: set.title,
        // Preview の論文選択で「著者 年」表示に使う。
        authors: set.authors ?? [],
        journal: set.journal ?? "",
        year: set.year ?? "",
        sourceUrl: set.sourceUrl,
        // Zotero同期の突き合わせキー。
        doi: set.doi ?? "",
        articleType: set.articleType ?? null,
        ...(metrics?.impactFactor != null ? { impactFactor: metrics.impactFactor } : {}),
        ...(metrics?.jifQuartile ? { jifQuartile: metrics.jifQuartile } : {}),
        ...(metrics?.note ? { metricsNote: metrics.note } : {}),
        legacyRxfp1Ids: set.legacyRxfp1Ids,
        chunkCount: set.chunkCount,
        createdAt: set.createdAt,
        // どこから読んだか（UI に小さく出す）
        canonicalId: set.canonicalId,
        authorYear: set.authorYear,
        extractionSource: set.extractionSource ?? "",
      };
    })
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

export function articleIdForDoi(doi: string): string | undefined {
  const target = doiKey(doi);
  if (!target) return undefined;
  const entries = [...catalog().values()];
  // 正本を先に見る（同じ DOI の旧 JSON は目録から外れているが、念のため順を決めておく）
  for (const entry of entries) if (entry.source === "canonical" && entry.canonical.doi === target) return entry.id;
  for (const entry of entries) if (entry.source === "legacy" && doiKey(entry.legacy.set.doi) === target) return entry.id;
  return undefined;
}

import { jatsCitationBaseId, parseJatsArticle } from "./sageJatsHarvester.js";

export async function harvestArticle(options: ArticleHarvestOptions): Promise<ArticleSet> {
  if (!options.sourceUrl && !options.html && !options.jatsXml) throw new Error("Enter a URL, HTML, or JATS XML");
  const sourceUrl = options.sourceUrl?.trim() ?? "";
  // JATS があれば本文もメタデータも JATS から取るので、元URLは取りに行かない（HTML は渡されたときだけ図のURL補完に使う）。
  const html = options.html ?? (sourceUrl && !options.jatsXml ? await fetchText(sourceUrl) : "");
  if (html) assertNotBotCheckPage(html, sourceUrl);
  const title = options.title?.trim() || (html ? inferTitle(html, sourceUrl) : "");

  const baseId = html || !options.jatsXml
    ? citationBaseId(html, title, slugify(title || sourceUrl))
    : jatsCitationBaseId(options.jatsXml, slugify(title || sourceUrl));
  
  let set: ArticleSet | null = null;
  let finalDoi = "";
  if (options.jatsXml) {
    // 題名は JATS の article-title を優先する。明示された title だけが上書きできる。
    const parsed = parseJatsArticle(options.jatsXml, { id: "dummy", sourceUrl, title: options.title?.trim() });
    if (parsed) {
      set = parsed as ArticleSet;
      finalDoi = set.doi || "";
      
      // supplement figure absolute URLs from HTML if present
      if (html && set.sections) {
         for (const section of set.sections) {
           if (section.type === "figure") {
             for (let i = 0; i < section.paragraphs.length; i++) {
               const p = section.paragraphs[i];
               const match = p.match(/\[Image URL:\s*(.*?)\]/i);
               if (match) {
                 const relUrl = match[1];
                 // find the absolute URL in HTML that contains this relative ID or filename
                 // The relative URL in JATS might just be "10.1177_...-fig1.tif" but HTML might use ".jpg"
                 const basename = relUrl.replace(/\.[^/.]+$/, "");
                 const escapedRel = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                 const imgRegex = new RegExp(`<img[^>]*src=["']([^"']*${escapedRel}[^"']*)["'][^>]*>`, "i");
                 const imgMatch = html.match(imgRegex);
                 if (imgMatch) {
                   // プロトコル相対 (//host/path)・ルート相対 (/path)・相対パス・絶対URLを
                   // まとめて解決する。origin を素朴に前置すると //host/path が
                   // https://origin//host/path になり壊れる（Springer/BMCの図が該当）。
                   let absUrl = imgMatch[1];
                   try {
                     absUrl = new URL(absUrl, sourceUrl).href;
                   } catch {
                     // 解決できない場合は元の値を残す（リンク切れの方がデータ消失よりまし）
                   }
                   section.paragraphs[i] = p.replace(relUrl, absUrl);
                   section.content = section.paragraphs.join("\n");
                 }
               }
             }
           }
         }
      }
    }
  }

  if (!set && html) {
    const meta = inferMeta(html, sourceUrl);
    finalDoi = meta.doi || "";
    const sections = buildSections(html);
    if (!sections.length) throw new Error("Could not extract body sections");

    set = {
      id: "dummy",
      sourceUrl,
      title,
      authors: inferAuthors(html),
      journal: meta.journal,
      year: meta.year,
      doi: finalDoi,
      createdAt: new Date().toISOString(),
      sections,
      chunkCount: 0,
      extractionSource: "html"
    };
  }

  if (!set) throw new Error("Failed to extract article content");
  
  const id = articleIdForDoi(finalDoi) ?? uniqueJsonId(PATHS.articleOutputDir, baseId, sourceUrl, finalDoi, set.title || title);
  set.id = id;
  if (fs.existsSync(articleSetPath(id))) {
    const previous = loadArticleSet(id);
    const hasBody = (sections: ArticleSection[]) => sections.some((section) =>
      !["abstract", "figure", "table"].includes(section.type) && !EXCLUDED_SECTION_TYPES.has(section.type)
      && (section.paragraphs.length || section.subsections.some((subsection) => subsection.paragraphs.length)));
    if (hasBody(previous.sections) && !hasBody(set.sections)) {
      throw new Error(`The input has no main text. The existing full text for ${id} was retained.`);
    }
    if (previous.legacyRxfp1Ids?.length) set.legacyRxfp1Ids = previous.legacyRxfp1Ids;
  }

  set.chunkCount = set.sections.reduce(
      (sum, section) => sum + section.paragraphs.length + (section.subsections || []).reduce((n, sub) => n + sub.paragraphs.length, 0),
      0,
  );

  ensureOutputDir();
  fs.writeFileSync(articleSetPath(id), JSON.stringify(set, null, 2), "utf-8");
  return set;
}
