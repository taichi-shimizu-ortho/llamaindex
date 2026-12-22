import fs from "node:fs";
import path from "node:path";
import { citationBaseId, uniqueJsonId } from "./citationId.js";
import { PATHS } from "./config.js";
import { canonicalEntryFor, catalogArticles, inferMeta, resolveArticleId } from "./articleHarvester.js";
import { canonicalReferenceSet } from "./canonicalStore.js";
import { classifyArticleType, type ArticleType } from "../shared/articleType.js";

const ENTREZ_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const TOOL = "llamaindex-reference-web";
const EMAIL = process.env.NCBI_EMAIL ?? process.env.ENTREZ_EMAIL ?? "taichi_shimizu@med.uoeh-u.ac.jp";
let lastEntrezRequestAt = 0;

export interface ReferenceRecord {
  index: number;
  text: string;
  sourceUrl: string;
  href: string;
  doi: string;
  pmid: string;
  // HTMLの構造から確定できた論文タイトル（ScienceDirect等）。引用文からの推定より優先する
  citationTitle?: string;
  pubmedFound: boolean;
  pubmed?: {
    pmid: string;
    doi: string;
    title: string;
    abstract: string;
    authors: string[];
    journal: string;
    year: string;
    publicationTypes: string[];
    meshTerms?: string[];
    articleType?: ArticleType;
    source?: string;
  };
  error?: string;
}

export interface ReferenceSet {
  id: string;
  sourceUrl: string;
  title: string;
  doi?: string;
  createdAt: string;
  totalReferences: number;
  pubmedFound: number;
  abstractFound: number;
  records: ReferenceRecord[];
  extractionSource?: string;
}

export interface HarvestOptions {
  sourceUrl?: string;
  html?: string;
  title?: string;
  limit?: number;
  jatsXml?: string;
  articleId?: string;
}

function ensureOutputDir() {
  fs.mkdirSync(PATHS.referenceOutputDir, { recursive: true });
  fs.mkdirSync(PATHS.rawHtmlDir, { recursive: true });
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

// <sub>/<sup> はタグ除去でスペース化されると "H 2 O 2" のように壊れるため、
// 先にUnicodeの下付き/上付き文字へ変換する（化学式・指数表記の維持）。
const SUBSCRIPT_MAP: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎",
};
const SUPERSCRIPT_MAP: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ",
};
function mapChars(text: string, map: Record<string, string>): string {
  return Array.from(text)
    .map((ch) => map[ch] ?? ch)
    .join("");
}
function convertSubSup(s: string): string {
  return s
    .replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_m, inner: string) =>
      mapChars(decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")), SUBSCRIPT_MAP),
    )
    .replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_m, inner: string) =>
      mapChars(decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")), SUPERSCRIPT_MAP),
    );
}

function stripTags(s: string): string {
  // 実体参照はタグを除いた後で戻す。先に戻すと "P &lt; .01 … (P &gt;" の間がタグと見なされて消える。
  const text = convertSubSup(s)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(text)
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntityStrings<T>(value: T): T {
  if (typeof value === "string") return decodeHtmlEntities(value) as T;
  if (Array.isArray(value)) return value.map((item) => decodeEntityStrings(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decodeEntityStrings(item)]),
    ) as T;
  }
  return value;
}

function attr(tag: string, name: string): string {
  const re = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, "i");
  return tag.match(re)?.[1]?.trim() ?? "";
}

function metaContent(tag: string): string {
  return decodeHtmlEntities(attr(tag, "content"));
}

function absoluteUrl(href: string, base: string): string {
  try {
    return new URL(href, base || "https://example.org").toString();
  } catch {
    return href;
  }
}

function extractDoi(text: string): string {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    decoded = text;
  }
  const doi = decoded.match(/\b10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)?.[0] ?? "";
  return doi.replace(/[)\].,;]+$/g, "");
}

function extractPmid(text: string): string {
  return (
    text.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i)?.[1] ??
    text.match(/ncbi\.nlm\.nih\.gov\/pubmed\/(\d+)/i)?.[1] ??
    text.match(/\bPMID[:\s]+(\d{5,})\b/i)?.[1] ??
    ""
  );
}

function cleanReferenceText(text: string): string {
  return text
    .replace(/\b(Google Scholar|CrossRef|PubMed|Article|CAS|PubMed Central|DOI|View Article)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function inferTitle(html: string, fallback = ""): string {
  const citationTitle = html.match(/<meta[^>]+name=["']citation_title["'][^>]+content=["']([^"']+)["']/i)?.[1];
  const dcTitle = html.match(/<meta[^>]+name=["'](?:dc\.title|DC\.Title)["'][^>]+content=["']([^"']+)["']/i)?.[1];
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1];
  const titleTag = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  return stripTags(citationTitle ?? dcTitle ?? ogTitle ?? titleTag ?? fallback).slice(0, 220);
}

function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/https?:\/\//g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "reference-set";
}

function findReferenceRegions(html: string): string[] {
  const regions = [html];
  const patterns = [
    /<(?:h2|h3|h4)[^>]*>\s*(?:References?|Bibliography|Cited Literature)\s*<\/(?:h2|h3|h4)>/gi,
    /<(?:section|div|ol|ul)[^>]*(?:id|class)=["'][^"']*(?:references?|bibliography|ref-list|citation-list|cited-literature)[^"']*["'][^>]*>/gi,
    /\b(?:References?|Bibliography|Cited Literature)\b/gi,
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const start = Math.max(0, (match.index ?? 0) - 1000);
      const rest = html.slice(start);
      const afterMarker = Math.max(1000, (match.index ?? 0) - start + 1000);
      const tail = rest.slice(afterMarker);
      const nextMainHeading = tail.search(/<h[12]\b[^>]*>/i);
      const supplementaryHeading = tail.search(/<h[1-4]\b[^>]*>\s*(?:Supplementary Material|Supplemental Material|Supporting Information)\b/i);
      const candidates = [nextMainHeading, supplementaryHeading].filter((n) => n > 0);
      const end = candidates.length ? afterMarker + Math.min(...candidates) : Math.min(rest.length, 500_000);
      regions.push(rest.slice(0, end));
    }
  }

  return regions;
}

function referenceBlocks(region: string): string[] {
  const blocks: string[] = [];
  for (const m of region.matchAll(/<div\b[^>]*id=["']bibr\d+[^"']*["'][^>]*class=["'][^"']*\bcitations\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi)) {
    blocks.push(m[0]);
  }
  if (blocks.length) return blocks;

  for (const m of region.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const block = m[0];
    if (/doi\.org|pubmed|scholar_lookup|crossref|10\.\d{4,9}\//i.test(block)) blocks.push(block);
  }
  if (blocks.length) return blocks;

  for (const m of region.matchAll(/<(?:div|p)\b[^>]*(?:class|id)=["'][^"']*(?:reference|citation|ref-list|refItem|NLM_citation)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p)>/gi)) {
    const block = m[0];
    if (/doi\.org|pubmed|scholar_lookup|crossref|10\.\d{4,9}\//i.test(block)) blocks.push(block);
  }
  return blocks;
}

function recordFromBlock(block: string, sourceUrl: string, index: number): ReferenceRecord | null {
  const anchors = Array.from(block.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi));
  const hrefs = anchors.map((m) => absoluteUrl(attr(m[1] ?? "", "href"), sourceUrl)).filter(Boolean);
  const haystack = `${stripTags(block)} ${hrefs.join(" ")}`;
  if (isSupplementaryLink(haystack)) return null;
  const pmid = extractPmid(haystack);
  const doi = extractDoi(haystack);
  if (!pmid && !doi && !/scholar_lookup|crossref|scholar.google/i.test(haystack)) return null;

  const href =
    hrefs.find((h) => /pubmed/i.test(h)) ??
    hrefs.find((h) => /scholar\.google/i.test(h)) ??
    hrefs.find((h) => /scholar_lookup/i.test(h)) ??
    hrefs.find((h) => /doi\.org|\/doi\//i.test(h)) ??
    hrefs[0] ??
    "";
  const text = cleanReferenceText(stripTags(block));
  if (/^skip to main content$/i.test(text)) return null;

  return {
    index,
    text: text || href,
    sourceUrl,
    href,
    doi,
    pmid,
    pubmedFound: false,
  };
}

function recordFromText(text: string, sourceUrl: string, index: number): ReferenceRecord | null {
  const cleanText = cleanReferenceText(stripTags(text));
  if (!cleanText || isSupplementaryLink(cleanText)) return null;
  const pmid = extractPmid(cleanText);
  const doi = extractDoi(cleanText);
  if (!pmid && !doi && cleanText.length < 30) return null;

  return {
    index,
    text: cleanText,
    sourceUrl,
    href: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : doi ? `https://doi.org/${doi}` : sourceUrl,
    doi,
    pmid,
    pubmedFound: false,
  };
}

function dedupeRecords(records: ReferenceRecord[]): ReferenceRecord[] {
  const seen = new Set<string>();
  const out: ReferenceRecord[] = [];
  for (const record of records) {
    const key = record.pmid || record.doi.toLowerCase() || record.text.toLowerCase().slice(0, 100);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...record, index: out.length + 1 });
  }
  return out;
}

function sourceDoi(sourceUrl: string, html: string): string {
  return extractDoi(`${sourceUrl} ${html.match(/<meta[^>]+name=["']citation_doi["'][^>]+content=["']([^"']+)["']/i)?.[1] ?? ""}`).toLowerCase();
}

function metaValues(html: string, names: RegExp): string[] {
  return Array.from(html.matchAll(/<meta\b[^>]*>/gi))
    .map((match) => match[0] ?? "")
    .filter((tag) => names.test(attr(tag, "name") || attr(tag, "property")))
    .map(metaContent)
    .filter(Boolean);
}

function detectPublisher(html: string, sourceUrl: string): "sage" | "wiley" | "metadata" | "science" | "sciencedirect" | "generic" {
  const metadata = metaValues(html, /^(?:citation_publisher|citation_journal_title|dc\.publisher)$/i).join(" ");
  const haystack = `${sourceUrl} ${metadata}`;
  if (/sciencedirect\.com|elsevier/i.test(haystack)) return "sciencedirect";
  if (/sagepub|sage publications|american journal of sports medicine/i.test(haystack)) return "sage";
  if (/onlinelibrary\.wiley|wiley|journal of orthopaedic research/i.test(haystack)) return "wiley";
  if (/science\.org/i.test(haystack)) return "science";
  if (metaValues(html, /^(?:citation_reference|dc\.reference|dcterms\.bibliographiccitation|bepress_citation_reference|article_references?)$/i).length) {
    return "metadata";
  }
  return "generic";
}

function isSupplementaryLink(text: string): boolean {
  return /(?:\/doi\/suppl\/|\/suppl_file\/|supplementary-materials|core-supplementary-material|\.docx?\b|\.xlsx?\b|\.pptx?\b|\.zip\b)/i.test(text);
}

function scoreRecord(record: ReferenceRecord): number {
  let score = 0;
  if (record.pubmed?.abstract) score += 100;
  if (record.pubmed?.title) score += 20;
  if (record.pubmed?.authors?.length) score += 10;
  if (record.text && !/^https?:\/\//i.test(record.text)) score += 8;
  if (/pubmed/i.test(record.href)) score += 4;
  if (/doi\.org|\/doi\//i.test(record.href)) score += 2;
  if (record.error) score -= 20;
  return score;
}

function dedupeEnrichedRecords(records: ReferenceRecord[], sourceUrl: string, html: string): ReferenceRecord[] {
  const ownDoi = sourceDoi(sourceUrl, html);
  const best = new Map<string, ReferenceRecord>();

  for (const record of records) {
    const doi = (record.pubmed?.doi || record.doi || "").toLowerCase();
    const pmid = record.pubmed?.pmid || record.pmid || "";
    if (ownDoi && doi === ownDoi) continue;
    if (isSupplementaryLink(`${record.href} ${record.doi} ${record.text}`)) continue;
    if (/^(skip to main content|search this journal)$/i.test(record.text.trim())) continue;

    const key = pmid ? `pmid:${pmid}` : doi ? `doi:${doi}` : `text:${record.text.toLowerCase().slice(0, 120)}`;
    const current = best.get(key);
    if (!current || scoreRecord(record) > scoreRecord(current)) {
      best.set(key, record);
    }
  }

  return Array.from(best.values()).map((record, i) => ({ ...record, index: i + 1 }));
}

// SagePub/Atypon: 参照リストは <div id="bibrN-{suffix}" class="citations"> が1件=1文献。
// bibr番号で決定的に全件取得できる（件数のブレが無くなる）。
function extractBibrReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const markRe = /<div id="bibr(\d+)-([^"]+)" class="citations">/gi;
  const marks: { n: number; start: number }[] = [];
  for (let m = markRe.exec(html); m; m = markRe.exec(html)) {
    marks.push({ n: Number(m[1]), start: m.index });
  }
  if (!marks.length) return [];
  marks.sort((a, b) => a.start - b.start);

  const records: ReferenceRecord[] = [];
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : Math.min(html.length, marks[i].start + 8000);
    const block = html.slice(marks[i].start, end);
    // URLパラメータ抽出のため &amp; を復元
    const links = block.replace(/&amp;/g, "&");

    const content = block.match(/<div class="citation-content">([\s\S]*?)<\/div>/i)?.[1] ?? "";
    const text = cleanReferenceText(stripTags(content.replace(/<span class="label">[^<]*<\/span>/i, "")));

    // PMID: PubMedリンク or Google Scholarの pmid= パラメータ
    const pmid =
      links.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i)?.[1] ?? links.match(/[?&]pmid=(\d+)/i)?.[1] ?? "";

    // DOI: 引用先のDOIのみを採用する。
    // Crossrefのlinkoutは doi=<元論文> & key=<引用先> なので key= を使い、doi= は使わない。
    const scholarDoi = decodeMaybe(links.match(/scholar_lookup\?[^"]*[?&]doi=(10\.[^&"]+)/i)?.[1] ?? "");
    const directDoi = links.match(/doi\.org\/(10\.\d{4,9}\/[^"<\s]+)/i)?.[1] ?? "";
    const keyDoi = decodeMaybe(links.match(/[?&]key=(10\.[^&"]+)/i)?.[1] ?? "");
    const doi = (scholarDoi || directDoi || keyDoi || "").replace(/[)\].,;]+$/g, "");

    const href =
      (links.match(/href="(https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/\d+\/?)"/i)?.[1] ?? "") ||
      (doi ? `https://doi.org/${doi}` : "") ||
      sourceUrl;

    records.push({
      index: marks[i].n,
      text: text || href,
      sourceUrl,
      href,
      doi,
      pmid,
      pubmedFound: false,
    });
  }
  return records;
}

function decodeMaybe(s: string): string {
  try {
    return decodeURIComponent(decodeHtmlEntities(s));
  } catch {
    return decodeHtmlEntities(s);
  }
}

// Wiley/Atypon: references may be inside a collapsed accordion. When they are
// present in the captured DOM, each citation is a <li data-bib-id="...-bib-N">.
function extractWileyBibReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const markRe = /<li\b[^>]*data-bib-id=["'][^"']*\bbib-(\d+)["'][^>]*>/gi;
  const marks: { n: number; start: number }[] = [];
  for (let m = markRe.exec(html); m; m = markRe.exec(html)) {
    marks.push({ n: Number(m[1]), start: m.index });
  }
  if (!marks.length) return [];
  marks.sort((a, b) => a.start - b.start);

  const records: ReferenceRecord[] = [];
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : Math.min(html.length, marks[i].start + 10000);
    const block = html.slice(marks[i].start, end).replace(/&amp;/g, "&");
    const withoutExtraLinks = block
      .replace(/<div\b[^>]*class=["'][^"']*\bextra-links\b[^"']*["'][^>]*>[\s\S]*?<\/div>\s*<\/li>/gi, "</li>")
      .replace(/<div\b[^>]*class=["'][^"']*\bextra-links\b[^"']*["'][^>]*>[\s\S]*$/gi, "");
    const text = cleanReferenceText(stripTags(withoutExtraLinks).replace(/^\d+\s+/, ""));
    const pmid = block.match(/[?&](?:key|pmid)=(\d{5,})\b/i)?.[1] ?? extractPmid(block);
    const doi = extractWileyReferenceDoi(block);
    const href = pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : doi ? `https://doi.org/${doi}` : sourceUrl;

    records.push({
      index: marks[i].n,
      text: text || href,
      sourceUrl,
      href,
      doi,
      pmid,
      pubmedFound: false,
    });
  }
  return records;
}

function extractWileyReferenceDoi(block: string): string {
  const dataDoi = stripTags(block.match(/<span\b[^>]*class=["'][^"']*\bdata-doi\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? "");
  const directDoi = block.match(/href=["']https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^"'<\s]+)["']/i)?.[1] ?? "";
  const refDoi = decodeMaybe(block.match(/[?&]refDoi=([^&"']+)/i)?.[1] ?? "");
  const doiOfLink = decodeMaybe(block.match(/[?&]doiOfLink=([^&"']+)/i)?.[1] ?? "");
  const frontiersDoi = block.match(/frontiersin\.org\/journals\/[^"']+\/articles\/(10\.\d{4,9}\/[^"'<\s]+)/i)?.[1] ?? "";
  return extractDoi(dataDoi || directDoi || refDoi || doiOfLink || frontiersDoi);
}

function extractMetaReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const records: ReferenceRecord[] = [];
  const referenceNameRe =
    /^(?:citation_reference|dc\.reference|dcterms\.bibliographiccitation|bepress_citation_reference|article_references?)$/i;

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0] ?? "";
    const name = attr(tag, "name") || attr(tag, "property");
    if (!referenceNameRe.test(name)) continue;
    const content = metaContent(tag);
    const record = recordFromText(content, sourceUrl, records.length + 1);
    if (record) records.push(record);
  }

  return dedupeRecords(records);
}

// Manuscript exports from Word/Google Docs often contain a plain reference list:
// <p><strong>Reference</strong></p><p>[1] Author, Title. Journal ...</p>
// These entries may not include DOI/PMID links, so the generic link-oriented
// extractor would otherwise fall back to unrelated paragraphs from the body.
function extractScienceReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const markRe = /<div\b[^>]*class=["'][^"']*biblioentry[^"']*["'][^>]*>/gi;
  const marks: { n: number; start: number }[] = [];
  let idx = 1;
  for (let m = markRe.exec(html); m; m = markRe.exec(html)) {
    marks.push({ n: idx++, start: m.index });
  }

  if (!marks.length) return [];

  const records: ReferenceRecord[] = [];
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : Math.min(html.length, marks[i].start + 10000);
    const block = html.slice(marks[i].start, end).replace(/&amp;/g, "&");
    const links = Array.from(block.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi));
    const rawText = stripTags(block).replace(/\s+/g, " ").trim();
    if (!rawText || rawText.length < 10) continue;

    const doiMatch = rawText.match(/10\.\d{4,9}\/[-._;()/:a-z0-9A-Z]+/i);
    const textDoi = doiMatch ? decodeHtmlEntities(doiMatch[0]).toLowerCase() : undefined;

    let href = "";
    let pmid = "";
    let doi = textDoi;
    for (const link of links) {
      const ahref = attr(link[1], "href");
      if (ahref && /doi\.org|\/doi\//i.test(ahref)) doi = extractDoi(ahref);
      if (ahref && /pubmed/i.test(ahref)) pmid = extractPmid(ahref);
      if (ahref && /google\.com\/scholar|webofscience\.com|crossref\.org/i.test(ahref)) continue;
      if (ahref && !href && /^https?:\/\//i.test(ahref)) href = ahref;
    }

    records.push({
      index: marks[i].n,
      pmid,
      doi: doi || "",
      href,
      text: rawText,
      sourceUrl,
      pubmedFound: false,
    });
  }

  return records;
}

function extractPlainNumberedReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const markerRe =
    /<(h[1-4]|p)\b[^>]*>\s*(?:<(?:strong|b)\b[^>]*>\s*)?(?:References?|Bibliography|Cited Literature)(?:\s*<\/(?:strong|b)>)?\s*<\/\1>/gi;
  let best: ReferenceRecord[] = [];

  for (const marker of html.matchAll(markerRe)) {
    const rest = html.slice((marker.index ?? 0) + marker[0].length);
    const records: ReferenceRecord[] = [];
    let started = false;

    for (const paragraph of rest.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
      const rawText = stripTags(paragraph[1] ?? "");
      const text = cleanReferenceText(rawText);
      if (!text) continue;

      const numbered = text.match(/^\s*(?:\[(\d{1,4})\]|(\d{1,4})[.)])\s+(.+)/);
      if (numbered) {
        started = true;
        const n = Number(numbered[1] ?? numbered[2]);
        records.push({
          index: Number.isFinite(n) ? n : records.length + 1,
          text,
          sourceUrl,
          href: sourceUrl,
          doi: extractDoi(text),
          pmid: extractPmid(text),
          pubmedFound: false,
        });
        continue;
      }

      if (started) {
        if (/^(?:Acknowledg|Funding|Author Contributions|Conflict|Supplementary|Figure|Table)\b/i.test(text)) break;
        if (records.length) {
          const last = records[records.length - 1];
          records[records.length - 1] = {
            ...last,
            text: cleanReferenceText(`${last.text} ${text}`),
          };
        }
      }
    }

    const deduped = dedupeRecords(records);
    if (deduped.length > best.length) best = deduped;
  }

  return best;
}

function extractScienceDirectReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const records: ReferenceRecord[] = [];
  let index = 1;
  
  const olMatches = html.matchAll(/<ol\b[^>]*id=["']reference-links-[^"']*["'][^>]*>([\s\S]*?)<\/ol>/gi);
  for (const olMatch of olMatches) {
    const listContent = olMatch[1];
    const liMatches = Array.from(listContent.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi));
    
    for (const liMatch of liMatches) {
      const liContent = liMatch[1];
      // 著者・タイトル・掲載誌は別々のdivに入っている。タグ除去で連結すると
      // "…, H. Zhang Senescence in …" のように区切りが消え、タイトルを推定できなくなる
      const part = (cls: string) =>
        stripTags(liContent.match(new RegExp(`<div\\b[^>]*class=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/div>`, "i"))?.[1] ?? "");
      const citationTitle = part("title").replace(/\.$/, "");
      let text: string;
      if (citationTitle) {
        text = [part("authors"), citationTitle, part("host")]
          .filter(Boolean)
          .map((s) => s.replace(/\.$/, ""))
          .join(". ");
      } else {
        // Remove labels like <span class="label u-font-sans">1.</span>
        const cleanContent = liContent.replace(/<span\b[^>]*class=["'][^"']*\blabel\b[^"']*["'][^>]*>[\s\S]*?<\/span>/i, "");
        text = cleanReferenceText(stripTags(cleanContent));
      }
      if (!text || text.length < 5) continue;

      const pmid = liContent.match(/[?&]pmid=(\d+)/i)?.[1] || extractPmid(liContent);
      const doi = extractDoi(liContent);
      let href = pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : doi ? `https://doi.org/${doi}` : sourceUrl;
      
      if (href === sourceUrl) {
         const aMatch = liContent.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/i);
         if (aMatch) href = absoluteUrl(aMatch[1], sourceUrl);
      }
      
      records.push({
        index: index++,
        text: text || href,
        sourceUrl,
        href,
        doi,
        pmid,
        ...(citationTitle ? { citationTitle } : {}),
        pubmedFound: false,
      });
    }
  }
  return records;
}

export function extractReferenceCandidates(html: string, sourceUrl: string): ReferenceRecord[] {
  const generic = () => extractGenericReferences(html, sourceUrl);
  const publisher = detectPublisher(html, sourceUrl);
  const extractors =
    publisher === "sciencedirect"
      ? [extractScienceDirectReferences, extractMetaReferences, extractPlainNumberedReferences, generic]
      : publisher === "sage"
      ? [extractBibrReferences, extractMetaReferences, extractPlainNumberedReferences, generic]
      : publisher === "wiley"
        ? [extractWileyBibReferences, extractMetaReferences, extractPlainNumberedReferences, generic]
        : publisher === "science"
          ? [extractScienceReferences, extractMetaReferences, extractPlainNumberedReferences, generic]
          : publisher === "metadata"
            ? [extractMetaReferences, extractBibrReferences, extractWileyBibReferences, extractPlainNumberedReferences, generic]
            : [extractBibrReferences, extractWileyBibReferences, extractMetaReferences, extractPlainNumberedReferences, generic];

  for (const extractor of extractors) {
    const records = extractor(html, sourceUrl);
    if (records.length > 1) return records;
  }

  return generic();
}

function extractGenericReferences(html: string, sourceUrl: string): ReferenceRecord[] {
  const regionResults = findReferenceRegions(html)
    .map((region) =>
      dedupeRecords(
        referenceBlocks(region)
          .map((block, i) => recordFromBlock(block, sourceUrl, i + 1))
          .filter((record): record is ReferenceRecord => Boolean(record)),
      ),
    )
    .sort((a, b) => b.length - a.length);

  const blockRecords = regionResults[0] ?? [];
  if (blockRecords.length > 1) return blockRecords;

  const region = findReferenceRegions(html)[0] ?? html;

  const anchors = Array.from(region.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi));
  const candidates: ReferenceRecord[] = [];
  const seen = new Set<string>();

  for (const match of anchors) {
    const tag = match[1] ?? "";
    const hrefRaw = attr(tag, "href");
    if (!hrefRaw) continue;

    const href = absoluteUrl(hrefRaw, sourceUrl);
    const text = cleanReferenceText(stripTags(match[2] ?? ""));
    const haystack = `${href} ${text}`;
    if (isSupplementaryLink(haystack)) continue;
    const pmid = extractPmid(haystack);
    const doi = extractDoi(haystack);
    if (/^skip to main content$/i.test(text)) continue;
    const looksUseful =
      Boolean(pmid || doi) ||
      /pubmed|doi\.org|crossref|ncbi\.nlm\.nih\.gov|\/doi\/|scholar\.google|scholar_lookup/i.test(href) ||
      /\bPMID\b|\bDOI\b/i.test(text);
    if (!looksUseful) continue;

    const key = pmid || doi.toLowerCase() || href;
    if (seen.has(key)) continue;
    seen.add(key);

    candidates.push({
      index: candidates.length + 1,
      text: text || href,
      sourceUrl,
      href,
      doi,
      pmid,
      pubmedFound: false,
    });
  }

  if (candidates.length > 1) return dedupeRecords(candidates);

  const textRecords: ReferenceRecord[] = [];
  for (const match of region.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = stripTags(match[1]);
    const record = recordFromText(text, sourceUrl, textRecords.length + 1);
    if (record) textRecords.push(record);
  }

  return dedupeRecords(textRecords);
}

async function fetchText(url: string, params: Record<string, string>): Promise<string> {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  // NCBIは混雑時に429/5xxを返す。そのまま失敗にすると「PubMedに無い」扱いで保存されるため、待って再試行する
  for (let attempt = 0; ; attempt++) {
    if (url.startsWith(ENTREZ_BASE)) {
      const elapsed = Date.now() - lastEntrezRequestAt;
      const wait = Math.max(0, 380 - elapsed);
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      lastEntrezRequestAt = Date.now();
    }
    const res = await fetch(u, { headers: { "User-Agent": `${TOOL}/1.0 (${EMAIL})` } });
    if (res.ok) return res.text();
    if (attempt >= 4 || !(res.status === 429 || res.status >= 500)) throw new Error(`${res.status} ${res.statusText}`);
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
  }
}

async function doiToPmid(doi: string): Promise<string> {
  if (!doi) return "";
  const raw = await fetchText(`${ENTREZ_BASE}/esearch.fcgi`, {
    db: "pubmed",
    term: `${doi}[doi]`,
    retmode: "json",
    retmax: "1",
    tool: TOOL,
    email: EMAIL,
  });
  const data = JSON.parse(raw);
  return data?.esearchresult?.idlist?.[0] ?? "";
}

async function titleToPmid(text: string): Promise<string> {
  const query = cleanReferenceText(text).slice(0, 240);
  if (query.length < 20) return "";
  const raw = await fetchText(`${ENTREZ_BASE}/esearch.fcgi`, {
    db: "pubmed",
    term: query,
    retmode: "json",
    retmax: "1",
    tool: TOOL,
    email: EMAIL,
  });
  const data = JSON.parse(raw);
  return data?.esearchresult?.idlist?.[0] ?? "";
}

function normalizedTitle(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// 主論文の PubMed レコード。DOI で引き、DOI が無いときだけタイトルで探す。
// タイトル検索は別の論文に当たりやすいので、取れたレコードのタイトルが一致するときだけ採る。
export async function findPubmedRecord(doi: string, title: string): Promise<ReferenceRecord["pubmed"] | undefined> {
  if (doi) return fetchPubmedRecord(await doiToPmid(doi));
  const record = await fetchPubmedRecord(await titleToPmid(title));
  const want = normalizedTitle(title);
  const got = normalizedTitle(record?.title ?? "");
  return want.length >= 20 && got && (got.includes(want) || want.includes(got)) ? record : undefined;
}

function xmlText(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? stripTags(m[1]) : "";
}

function xmlTexts(xml: string, tag: string): string[] {
  return Array.from(xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi")))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
}

async function fetchPubmedRecord(pmid: string): Promise<ReferenceRecord["pubmed"] | undefined> {
  if (!pmid) return undefined;
  const xml = await fetchText(`${ENTREZ_BASE}/efetch.fcgi`, {
    db: "pubmed",
    id: pmid,
    rettype: "xml",
    retmode: "xml",
    tool: TOOL,
    email: EMAIL,
  });

  const abstract = xmlTexts(xml, "AbstractText").join("\n\n");
  const authors = Array.from(xml.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi))
    .map((m) => {
      const block = m[1] ?? "";
      return [xmlText(block, "LastName"), xmlText(block, "ForeName")].filter(Boolean).join(" ");
    })
    .filter(Boolean);
  const articleIdBlocks = Array.from(xml.matchAll(/<ArticleId\b([^>]*)>([\s\S]*?)<\/ArticleId>/gi));
  const doi =
    articleIdBlocks.find((m) => /IdType=["']doi["']/i.test(m[1] ?? ""))?.[2]?.trim() ?? "";
  const year =
    xml.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>[\s\S]*?<\/PubDate>/i)?.[1] ??
    xml.match(/<ArticleDate[^>]*>[\s\S]*?<Year>(\d{4})<\/Year>/i)?.[1] ??
    "";

  // MeSHヘディングのDescriptorName（主標目）を取得する
  const meshTerms = Array.from(xml.matchAll(/<MeshHeading>([\s\S]*?)<\/MeshHeading>/gi))
    .map((m) => xmlText(m[1] ?? "", "DescriptorName"))
    .filter(Boolean);
  const publicationTypes = xmlTexts(xml, "PublicationType");

  return {
    pmid,
    doi,
    title: xmlText(xml, "ArticleTitle"),
    abstract,
    authors,
    journal: xmlText(xml, "Title"),
    year,
    publicationTypes,
    meshTerms,
    articleType: classifyArticleType(publicationTypes),
  };
}

async function fetchJson(url: string, params: Record<string, string>): Promise<any> {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { "User-Agent": `${TOOL}/1.0 (${EMAIL})`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// DOI起点でabstractを補完する（PubMedに無い/abstract欠落の場合のフォールバック）
async function fetchCrossrefMeta(doi: string): Promise<ReferenceRecord["pubmed"] | undefined> {
  if (!doi) return undefined;
  try {
    const data = await fetchJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { mailto: EMAIL });
    const msg = data?.message;
    if (!msg) return undefined;
    const authors = Array.isArray(msg.author)
      ? msg.author.map((a: any) => [a.family, a.given].filter(Boolean).join(" ")).filter(Boolean)
      : [];
    const year = String(
      msg.issued?.["date-parts"]?.[0]?.[0] ?? msg["published-print"]?.["date-parts"]?.[0]?.[0] ?? "",
    );
    return {
      pmid: "",
      doi: String(msg.DOI ?? doi).toLowerCase(),
      title: Array.isArray(msg.title) ? stripTags(msg.title[0] ?? "") : "",
      abstract: msg.abstract ? stripTags(msg.abstract) : "",
      authors,
      journal: Array.isArray(msg["container-title"]) ? msg["container-title"][0] ?? "" : "",
      year,
      publicationTypes: msg.type ? [msg.type] : [],
      articleType: classifyArticleType(msg.type ? [msg.type] : []),
      source: "crossref",
    };
  } catch {
    return undefined;
  }
}

async function fetchEuropePmcMeta(doi: string): Promise<ReferenceRecord["pubmed"] | undefined> {
  if (!doi) return undefined;
  try {
    const data = await fetchJson("https://www.ebi.ac.uk/europepmc/webservices/rest/search", {
      query: `DOI:"${doi}"`,
      format: "json",
      resultType: "core",
      pageSize: "1",
    });
    const r = data?.resultList?.result?.[0];
    if (!r) return undefined;
    return {
      pmid: r.pmid ?? "",
      doi: String(r.doi ?? doi).toLowerCase(),
      title: r.title ? stripTags(r.title) : "",
      abstract: r.abstractText ? stripTags(r.abstractText) : "",
      authors: r.authorString ? r.authorString.split(/,\s*/).filter(Boolean) : [],
      journal: r.journalInfo?.journal?.title ?? "",
      year: String(r.pubYear ?? ""),
      publicationTypes: r.pubTypeList?.pubType ?? [],
      meshTerms: Array.isArray(r.meshHeadingList?.meshHeading)
        ? r.meshHeadingList.meshHeading.map((h: any) => h.descriptorName).filter(Boolean)
        : [],
      articleType: classifyArticleType(r.pubTypeList?.pubType ?? []),
      source: "europepmc",
    };
  } catch {
    return undefined;
  }
}

// Crossref → Europe PMC の順でabstract付きメタデータを探す
async function fetchAbstractByDoi(doi: string): Promise<ReferenceRecord["pubmed"] | undefined> {
  const crossref = await fetchCrossrefMeta(doi);
  if (crossref?.abstract) return crossref;
  const europepmc = await fetchEuropePmcMeta(doi);
  if (europepmc?.abstract) return europepmc;
  return undefined;
}

function parseReference(ref: string): { author: string; year: string } | null {
  const cleanRef = cleanReferenceText(ref);
  
  // Try to find the year first
  let year = "";
  const yearMatch = cleanRef.match(/(?:\b|\()((?:19|20)\d{2})(?:\b|\))/);
  if (yearMatch) {
    year = yearMatch[1];
  } else {
    return null; // No year, can't search author/year
  }

  // Strip leading brackets like [1] or 1.
  let authorStr = cleanRef.replace(/^\[?\d+\]?\.?\s*/, "");
  // Get just the first author part (up to a comma, or ' and ', or if neither, just the first 3 words)
  let firstAuthorPart = authorStr.split(/,| and /i)[0];
  if (!firstAuthorPart.includes(" ")) {
     firstAuthorPart = authorStr.split(/\s+/).slice(0, 3).join(" ");
  }

  // Now extract surname from firstAuthorPart
  // Ignore common prefixes/suffixes
  let words = firstAuthorPart.split(/[\s.]+/).filter(w => w.length > 0 && !/^(MD|PhD|MSc|Jr|Sr)$/i.test(w));
  if (words.length >= 2) {
    // If the first word is initials (e.g. R, R.S.Y, AB), then the last word is the surname
    let surname = "";
    let initials = "";
    if (/^[A-Z]{1,4}$/.test(words[0])) {
       surname = words[words.length - 1];
       initials = words[0];
    } else {
       // Typically Surname Initials
       surname = words[0];
       initials = words[1];
    }
    // Remove non-word chars from surname
    surname = surname.replace(/[^\w\-]/g, "");
    return { author: `${surname} ${initials[0]}`, year };
  }

  return null;
}

async function esearchIds(term: string, retmax: number): Promise<string[]> {
  const raw = await fetchText(`${ENTREZ_BASE}/esearch.fcgi`, {
    db: "pubmed",
    term,
    retmode: "json",
    retmax: String(retmax),
    tool: TOOL,
    email: EMAIL,
  });
  return JSON.parse(raw)?.esearchresult?.idlist ?? [];
}

const TITLE_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "using", "based",
  "study", "analysis", "review", "clinical", "patients", "versus", "after", "among",
]);

function titleTokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (w) => w.length >= 4 && !TITLE_STOPWORDS.has(w),
  );
}

// タイトル語集合のJaccard係数（0〜1）
function titleSimilarity(a: string, b: string): number {
  const x = new Set(titleTokens(a));
  const y = new Set(titleTokens(b));
  const shared = [...y].filter((t) => x.has(t)).length;
  return shared / (x.size + y.size - shared || 1);
}

// 確定したタイトルで検索し、PubMed側のタイトルがほぼ一致するものだけを採用する
async function searchByExactTitle(title: string): Promise<string> {
  const ids = await esearchIds(title.slice(0, 240), 3);
  const titles = await fetchTitlesByIds(ids);
  return ids.find((id) => titleSimilarity(title, titles[id] ?? "") >= 0.8) ?? "";
}

// 引用文から論文タイトル部分を抽出する（"著者, Title. Journal vol (year) pages." 形式想定）
function extractCitationTitle(text: string): string {
  const s = cleanReferenceText(text).replace(/^\[?\d+\]?\.?\s*/, "").trim();
  // 末尾の "… . Journal vol (year) pages." を外して 著者+タイトル を取り出す
  const tail = s.match(/^(.*?)\.\s+[^.]*\(\d{4}\)[^.]*\.?\s*$/);
  let head = tail ? tail[1] : s;
  // 先頭から著者トークン（イニシャル+姓）を順に除去すると、残りがタイトルになる
  const authorTok = /^\s*(?:and\s+)?(?:[A-Z]\.[- ]?){1,4}[A-Z][A-Za-z'’.\-]+\s*,\s*/;
  let prev = "";
  while (head !== prev) {
    prev = head;
    head = head.replace(authorTok, "");
  }
  return head.trim();
}

async function fetchTitlesByIds(ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const raw = await fetchText(`${ENTREZ_BASE}/esummary.fcgi`, {
    db: "pubmed",
    id: ids.join(","),
    retmode: "json",
    tool: TOOL,
    email: EMAIL,
  });
  const result = JSON.parse(raw)?.result ?? {};
  const out: Record<string, string> = {};
  for (const id of ids) if (result[id]?.title) out[id] = result[id].title as string;
  return out;
}

// 著者名+発行年でPMID候補を複数検索し、複数ヒット時はタイトルで絞り込む。
// 同一著者が同年に複数論文を出している場合、[dp] は epub 年も拾うため
// retmax=1 の単純採用では誤マッチする（例: Saltzman 2016）。
async function searchByAuthorYear(
  author: string,
  year: string,
  refText: string,
  title = extractCitationTitle(refText),
): Promise<string> {
  const ids = await esearchIds(`${author}[1au] AND ${year}[dp]`, 20);
  if (ids.length === 0) return "";
  if (ids.length === 1) return ids[0];

  // 複数ヒット → 引用文のタイトルで絞り込む
  const titleToks = titleTokens(title);

  // 1) タイトル検索（著者で限定）して候補集合と突き合わせる
  if (titleToks.length >= 3) {
    const titleIds = await esearchIds(`${author}[1au] AND ${title.slice(0, 200)}[Title]`, 5);
    if (titleIds.length === 1) return titleIds[0];
    if (titleIds.length > 1) {
      // 同著者の似たタイトル（例: Salari 2021 の2本）が並ぶため、先頭ではなくタイトル語の一致度で選ぶ
      const candTitles = await fetchTitlesByIds(titleIds);
      let bestId = "";
      let bestSim = -1;
      for (const id of titleIds) {
        const sim = titleSimilarity(title, candTitles[id] ?? "");
        // 同点なら著者+年の候補集合に入っている方を優先する
        if (sim > bestSim || (sim === bestSim && ids.includes(id) && !ids.includes(bestId))) {
          bestSim = sim;
          bestId = id;
        }
      }
      return bestId;
    }
  }

  // 2) 候補のタイトルを取得し、引用文に含まれる語の割合で一致度を評価する
  const titles = await fetchTitlesByIds(ids);
  const refLower = ` ${refText.toLowerCase()} `;
  let best = "";
  let bestScore = 0;
  for (const id of ids) {
    const cand = titleTokens(titles[id] ?? "");
    if (!cand.length) continue;
    const score = cand.filter((t) => refLower.includes(t)).length / cand.length;
    if (score > bestScore) {
      bestScore = score;
      best = id;
    }
  }
  if (bestScore >= 0.6) return best;

  // 絞り込めない場合は呼び出し側の titleToPmid フォールバックに委ねる
  return "";
}

async function enrichRecord(record: ReferenceRecord): Promise<ReferenceRecord> {
  try {
    let pmid = record.pmid;
    if (!pmid && record.doi) pmid = await doiToPmid(record.doi);
    if (!pmid) {
      // 構造上タイトルから始まる（著者なし。例: WOMAN trial）引用では、タイトル先頭語を著者と誤認しないよう著者検索を飛ばす
      const authorless = Boolean(record.citationTitle && record.text.startsWith(record.citationTitle));
      const parsed = authorless ? null : parseReference(record.text);
      if (parsed?.author && parsed?.year) {
        pmid = await searchByAuthorYear(parsed.author, parsed.year, record.text, record.citationTitle);
      }
      if (!pmid && record.citationTitle) pmid = await searchByExactTitle(record.citationTitle);
      if (!pmid) pmid = await titleToPmid(record.text);
    }

    let pubmed = pmid ? await fetchPubmedRecord(pmid) : undefined;
    if (pubmed) pubmed = { ...pubmed, source: "pubmed" };
    const doi = record.doi || pubmed?.doi || "";

    // PubMedでabstractが取れない場合、DOI起点でCrossref→Europe PMCから補完
    if (!pubmed?.abstract && doi) {
      const fallback = await fetchAbstractByDoi(doi);
      if (fallback?.abstract) {
        pubmed = pubmed
          ? { ...pubmed, abstract: fallback.abstract, source: fallback.source }
          : { ...fallback, pmid: pmid || fallback.pmid };
      }
    }

    if (!pubmed) return { ...record, pubmedFound: false, error: "metadata was not available" };

    return {
      ...record,
      pmid: pmid || pubmed.pmid || "",
      doi,
      pubmedFound: Boolean(pubmed),
      pubmed,
      error: pubmed.abstract ? undefined : "Abstract not found",
    };
  } catch (e: any) {
    return { ...record, error: String(e?.message ?? e) };
  }
}

export function referenceSetPath(id: string): string {
  return path.join(PATHS.referenceOutputDir, `${id}.json`);
}

export function referenceHtmlPath(id: string): string {
  return path.join(PATHS.rawHtmlDir, `${id}.source.html`);
}

function loadLegacyReferenceSet(id: string): ReferenceSet {
  const raw = fs.readFileSync(referenceSetPath(id), "utf-8");
  return decodeEntityStrings(JSON.parse(raw) as ReferenceSet);
}

// 正本から読む論文の参考文献は正本から作り、旧 reference_sets/<id>.json の PubMed 情報を重ねる。
export function loadReferenceSet(id: string): ReferenceSet {
  const safeId = resolveArticleId(id);
  const canonical = canonicalEntryFor(safeId);
  if (!canonical) return loadLegacyReferenceSet(safeId);
  let legacy: ReferenceSet | undefined;
  if (fs.existsSync(referenceSetPath(safeId))) {
    try {
      legacy = loadLegacyReferenceSet(safeId);
    } catch (error) {
      console.warn(`Could not read reference_sets/${safeId}.json.`, error);
    }
  }
  return canonicalReferenceSet(canonical, safeId, legacy);
}

// reference_sets/ のファイルが変わったかを、中身を読まずに調べる。
export function referenceSetsStamp(): string {
  try {
    return fs.readdirSync(PATHS.referenceOutputDir).filter((name) => name.endsWith(".json")).sort()
      .map((name) => `${name}:${fs.statSync(path.join(PATHS.referenceOutputDir, name)).mtimeMs}`).join("|");
  } catch {
    return "";
  }
}

export function readReferenceSets(report: (message: string) => void = console.warn): ReferenceSet[] {
  const byId = new Map<string, ReferenceSet>();
  let files: string[] = [];
  try {
    files = fs.readdirSync(PATHS.referenceOutputDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") report("Could not read reference_sets.");
  }
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    try {
      const set = loadLegacyReferenceSet(file.slice(0, -5));
      byId.set(set.id, set);
    } catch {
      report(`Could not read reference_sets/${file}.`);
    }
  }
  for (const { id, canonical } of catalogArticles()) {
    if (!canonical) continue;
    try {
      byId.set(id, canonicalReferenceSet(canonical, id, byId.get(id)));
    } catch (error) {
      report(`[canonical] references of ${id}: ${String(error)}`);
    }
  }
  return [...byId.values()];
}

export function listReferenceSets() {
  return readReferenceSets()
    .map(({ id, title, sourceUrl, totalReferences, abstractFound, createdAt }) =>
      ({ id, title, sourceUrl, totalReferences, abstractFound, createdAt }))
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

import { assertNotBotCheckPage } from "./botCheck.js";
import { jatsCitationBaseId, parseJatsReferences, parseJatsTitle } from "./sageJatsHarvester.js";

export async function harvestReferences(options: HarvestOptions): Promise<ReferenceSet> {
  if (!options.sourceUrl && !options.html && !options.jatsXml) throw new Error("Enter a URL, HTML, or JATS XML");
  const sourceUrl = options.sourceUrl?.trim() ?? "";
  // JATS があれば参考文献は JATS から取るので、元URLは取りに行かない（harvestArticle と同じ理由）。
  const html = options.html ?? (options.jatsXml ? "" : await fetchText(sourceUrl, {}));
  if (html) assertNotBotCheckPage(html, sourceUrl);
  const title =
    options.title?.trim() || (html ? inferTitle(html, sourceUrl) : parseJatsTitle(options.jatsXml ?? "")) || sourceUrl;
  const limit = Math.max(1, Math.min(200, Number(options.limit ?? 200)));
  
  const baseId = html || !options.jatsXml
    ? citationBaseId(html, title, slugify(title || sourceUrl))
    : jatsCitationBaseId(options.jatsXml, slugify(title || sourceUrl));
  // Try to get article DOI from html or jats
  const articleDoiMatch = options.jatsXml?.match(/<article-id[^>]*pub-id-type=["']doi["'][^>]*>([\s\S]*?)<\/article-id>/i);
  const finalDoi = (articleDoiMatch ? articleDoiMatch[1].replace(/<[^>]+>/g, "").trim() : inferMeta(html, sourceUrl).doi) || "";
  
  const id = uniqueJsonId(PATHS.referenceOutputDir, options.articleId ?? baseId, sourceUrl, finalDoi, title);
  
  const existingPath = referenceSetPath(id);
  if (fs.existsSync(existingPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(existingPath, "utf-8"));
      if (existing.records && existing.records.length > 0) {
        return existing; // Skip if already fetched
      }
    } catch {
      // Ignore
    }
  }
  
  let candidates = extractReferenceCandidates(html, sourceUrl).slice(0, limit);
  let extractionSource = "html";
  
  if (options.jatsXml) {
    const jatsCandidates = parseJatsReferences(options.jatsXml).map((c, idx) => ({
      index: idx + 1,
      originalText: c.text || "",
      text: c.text || "",
      href: "",
      sourceUrl,
      doi: c.doi || "",
      pmid: c.pmid || "",
      pubmedFound: false
    })) as ReferenceRecord[];
    
    const htmlIds = candidates.filter(c => c.doi || c.pmid).length;
    const jatsIds = jatsCandidates.filter(c => c.doi || c.pmid).length;
    
    if (jatsIds > htmlIds || (jatsCandidates.length > 0 && candidates.length === 0)) {
      candidates = jatsCandidates.slice(0, limit);
      extractionSource = "sage-jats";
    }
  }

  // 参照文献は本文中の引用番号との対応付けに使うリストだけを残す。PubMed / Crossref / Europe PMC への
  // abstract 取得は行わない（1件ずつ問い合わせるので取り込みが遅く、RAG の索引にも使っていないため）。
  const records = dedupeEnrichedRecords(candidates, sourceUrl, html);

  const set: ReferenceSet = {
    id,
    sourceUrl,
    title,
    doi: finalDoi,
    createdAt: new Date().toISOString(),
    totalReferences: records.length,
    pubmedFound: records.filter((r) => r.pubmedFound).length,
    abstractFound: records.filter((r) => r.pubmed?.abstract).length,
    records: records.map((r, i) => ({ ...r, index: i + 1 })),
    extractionSource
  };
  const decodedSet = decodeEntityStrings(set);

  ensureOutputDir();
  fs.writeFileSync(referenceSetPath(id), JSON.stringify(decodedSet, null, 2), "utf-8");
  // 入力HTMLを保存しておく（再現性確保・パーサ検証用）
  try {
    fs.writeFileSync(referenceHtmlPath(id), html, "utf-8");
  } catch {
    /* HTML保存に失敗しても結果は返す */
  }
  return decodedSet;
}
