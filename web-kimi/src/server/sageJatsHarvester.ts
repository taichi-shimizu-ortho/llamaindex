import { XMLParser } from "fast-xml-parser";
import type { ArticleSection, ArticleSubsection } from "./articleHarvester.js";

export interface SageJatsArticleData {
  title: string;
  authors: string[];
  journal: string;
  year: string;
  doi: string;
  sections: ArticleSection[];
}

export interface SageJatsReferenceCandidate {
  index: number;
  text: string;
  doi: string;
  pmid: string;
  href: string;
}

interface XmlNode {
  [key: string]: XmlValue;
}
type XmlValue = string | number | boolean | XmlNode | XmlValue[] | undefined;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
});

function localName(name: string): string {
  return name.replace(/^@_/, "").split(":").pop()?.toLowerCase() ?? name.toLowerCase();
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function child(node: XmlValue, name: string): XmlValue {
  if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
  const key = Object.keys(node).find((candidate) => localName(candidate) === name.toLowerCase());
  return key ? (node as XmlNode)[key] : undefined;
}

function children(node: XmlValue, name: string): XmlValue[] {
  return asArray(child(node, name));
}

function nodeText(value: XmlValue): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).filter(Boolean).join(" ");
  return Object.entries(value)
    .filter(([key]) => !key.startsWith("@_"))
    .map(([, inner]) => nodeText(inner))
    .filter(Boolean)
    .join(" ");
}

function cleanText(value: XmlValue): string {
  return nodeText(value).replace(/\s+/g, " ").trim();
}

function cleanReferenceText(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:)\]])/g, "$1")
    .replace(/([([])\s+/g, "$1")
    .trim();
}

function attr(node: XmlValue, attrName: string): string {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "";
  const key = Object.keys(node).find((candidate) => localName(candidate) === attrName.toLowerCase());
  return key ? String((node as XmlNode)[key] ?? "").trim() : "";
}

function findAll(node: XmlValue, name: string, output: XmlValue[] = []): XmlValue[] {
  if (!node || typeof node !== "object") return output;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, name, output);
    return output;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_")) continue;
    if (localName(key) === name.toLowerCase()) output.push(...asArray(value));
    findAll(value, name, output);
  }
  return output;
}

function firstText(node: XmlValue, ...path: string[]): string {
  let current: XmlValue = node;
  for (const segment of path) current = child(current, segment);
  return cleanText(current);
}

function classifySection(title: string): string {
  const value = title.toLowerCase().replace(/:$/, "").trim();
  if (value.includes("method") || value.includes("material") || value.includes("study design")) return "materials|methods";
  if (value.includes("result")) return "results";
  if (value.includes("discussion")) return "discussion";
  if (value.includes("conclusion")) return "conclusion";
  if (value.includes("introduction") || value === "intro") return "intro";
  if (value.includes("abstract")) return "abstract";
  return "other";
}

function markdownTable(table: XmlValue, caption: string): string {
  const rows = findAll(table, "tr")
    .map((row) => {
      const cells = [...children(row, "th"), ...children(row, "td")].map((cell) => cleanText(cell).replace(/\|/g, "\\|"));
      return cells.filter(Boolean);
    })
    .filter((cells) => cells.length > 0);
  if (!rows.length) return caption ? `**${caption}**` : "";

  const width = Math.max(...rows.map((row) => row.length));
  const normalized = rows.map((row) => [...row, ...Array(Math.max(0, width - row.length)).fill("")]);
  const lines: string[] = [];
  if (caption) lines.push(`**${caption}**`, "");
  lines.push(`| ${normalized[0].join(" | ")} |`);
  lines.push(`| ${Array(width).fill("---").join(" | ")} |`);
  for (const row of normalized.slice(1)) lines.push(`| ${row.join(" | ")} |`);
  return lines.join("\n");
}

function absoluteUrl(url: string, sourceUrl: string): string {
  if (!url) return "";
  try {
    return new URL(url, sourceUrl).toString();
  } catch {
    return url;
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeFigureLabel(value: string): string {
  return value.toLowerCase().replace(/^fig\.?/i, "figure").replace(/[^a-z0-9]+/g, " ").trim();
}

function htmlFigureUrls(html: string, sourceUrl: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of html.matchAll(/<figure\b([^>]*)>([\s\S]*?)<\/figure>/gi)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/\btable\b/i.test(attrs) || /<table\b/i.test(body)) continue;
    const id = attrs.match(/\bid=["']([^"']+)["']/i)?.[1] ?? "";
    const caption = body.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] ?? "";
    const heading = caption.match(/<(?:span|strong|b)\b[^>]*?(?:class=["'][^"']*heading[^"']*["'])?[^>]*>([\s\S]*?)<\/(?:span|strong|b)>/i)?.[1] ?? "";
    const image = body.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i)?.[1] ?? "";
    if (!image) continue;
    const url = absoluteUrl(image, sourceUrl);
    const captionText = stripHtml(caption);
    const numberFromId = id.match(/(?:^|[-_])fig(?:ure)?[-_]?(\d+[A-Za-z]?)(?:[-_]|$)/i)?.[1] ?? "";
    const labels = [
      numberFromId ? `Figure ${numberFromId}` : id,
      stripHtml(heading),
      captionText.match(/^(?:fig(?:ure)?\.?\s*\d+[A-Za-z]?)/i)?.[0] ?? "",
    ];
    for (const label of labels) {
      const key = normalizeFigureLabel(label);
      if (key) map.set(key, url);
    }
  }
  return map;
}

function sectionFromNode(node: XmlValue, parentTitle = ""): ArticleSection | null {
  const ownTitle = cleanText(child(node, "title")) || "Untitled section";
  const title = parentTitle ? `${parentTitle} > ${ownTitle}` : ownTitle;
  const paragraphs = children(node, "p").map(cleanText).filter(Boolean);
  const nested = children(node, "sec")
    .map((nestedNode) => sectionFromNode(nestedNode, ownTitle))
    .filter((value): value is ArticleSection => Boolean(value))
    .map<ArticleSubsection>((section) => ({
      title: section.title,
      content: section.content,
      paragraphs: section.paragraphs,
    }));
  if (!paragraphs.length && !nested.length) return null;
  return {
    title,
    type: classifySection(ownTitle),
    content: paragraphs.join("\n\n"),
    paragraphs,
    subsections: nested,
  };
}

function abstractFromNode(node: XmlValue): ArticleSection | null {
  const paragraphs = children(node, "p").map(cleanText).filter(Boolean);
  const subsections = children(node, "sec")
    .map((section) => {
      const title = cleanText(child(section, "title")) || "Abstract";
      const sectionParagraphs = children(section, "p").map(cleanText).filter(Boolean);
      return sectionParagraphs.length
        ? { title, content: sectionParagraphs.join("\n\n"), paragraphs: sectionParagraphs }
        : null;
    })
    .filter((value): value is ArticleSubsection => Boolean(value));
  if (!paragraphs.length && !subsections.length) return null;
  return {
    title: "Abstract",
    type: "abstract",
    content: paragraphs.join("\n\n"),
    paragraphs,
    subsections,
  };
}

function parseXml(xml: string): XmlNode {
  const parsed = parser.parse(xml) as XmlNode;
  const article = child(parsed, "article");
  if (!article || typeof article !== "object" || Array.isArray(article)) {
    throw new Error("JATS XMLにarticleルートがありません");
  }
  return article as XmlNode;
}

function jatsPubId(articleMeta: XmlValue, type: string): string {
  for (const pubId of findAll(articleMeta, "article-id")) {
    if (attr(pubId, "pub-id-type").toLowerCase() === type.toLowerCase()) return cleanText(pubId);
  }
  return "";
}

function jatsAuthors(articleMeta: XmlValue): string[] {
  const contribs = findAll(child(articleMeta, "contrib-group"), "contrib");
  const authors = contribs
    .filter((contrib) => {
      const type = attr(contrib, "contrib-type").toLowerCase();
      return !type || type === "author";
    })
    .map((contrib) => {
      const name = child(contrib, "name");
      const given = cleanText(child(name, "given-names"));
      const family = cleanText(child(name, "surname"));
      return `${given} ${family}`.trim() || cleanText(child(contrib, "string-name"));
    })
    .filter(Boolean);
  return Array.from(new Set(authors));
}

function jatsYear(articleMeta: XmlValue): string {
  const pubDates = findAll(articleMeta, "pub-date");
  for (const pubDate of pubDates) {
    const year = cleanText(child(pubDate, "year"));
    if (/^\d{4}$/.test(year)) return year;
  }
  return "";
}

function referenceIds(ref: XmlValue): { doi: string; pmid: string } {
  let doi = "";
  let pmid = "";
  for (const pubId of findAll(ref, "pub-id")) {
    const type = attr(pubId, "pub-id-type").toLowerCase();
    const value = cleanText(pubId).replace(/[).,;\]]+$/g, "");
    if (type === "doi" && value) doi = value;
    if ((type === "pmid" || type === "pubmed") && value) pmid = value;
  }
  // SAGE JATS may place identifiers in ext-link instead of pub-id.
  for (const extLink of findAll(ref, "ext-link")) {
    const href = attr(extLink, "href");
    if (!doi) doi = href.match(/(?:doi\.org\/|\/doi\/)(10\.\d{4,9}\/[^?#"'\s]+)/i)?.[1] ?? "";
    if (!pmid) pmid = href.match(/pubmed(?:\.ncbi\.nlm\.nih\.gov)?\/(\d{5,})/i)?.[1] ?? "";
  }
  const text = cleanText(ref);
  if (!doi) doi = text.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)?.[0]?.replace(/[).,;\]]+$/g, "") ?? "";
  if (!pmid) pmid = text.match(/\bPMID\s*:?\s*(\d{5,})\b/i)?.[1] ?? "";
  return { doi: doi.toLowerCase(), pmid };
}

export function hasSageJatsArticle(xml: string | undefined): boolean {
  if (!xml || xml.length < 200) return false;
  try {
    const article = parseXml(xml);
    return Boolean(child(article, "front") && child(article, "body"));
  } catch {
    return false;
  }
}

export function extractSageJatsArticle(xml: string, sourceUrl: string, fallbackHtml = ""): SageJatsArticleData {
  const article = parseXml(xml);
  const front = child(article, "front");
  const articleMeta = child(front, "article-meta");
  const journalMeta = child(front, "journal-meta");
  const body = child(article, "body");
  const sections: ArticleSection[] = [];

  const abstract = abstractFromNode(child(articleMeta, "abstract"));
  if (abstract) sections.push(abstract);

  // In SAGE JATS, the unheaded paragraphs directly under <body> are the Introduction.
  const introductoryParagraphs = children(body, "p").map(cleanText).filter(Boolean);
  if (introductoryParagraphs.length) {
    sections.push({
      title: "Introduction",
      type: "intro",
      content: introductoryParagraphs.join("\n\n"),
      paragraphs: introductoryParagraphs,
      subsections: [],
    });
  }

  for (const sectionNode of children(body, "sec")) {
    const section = sectionFromNode(sectionNode);
    if (section) sections.push(section);
  }

  const htmlFigures = htmlFigureUrls(fallbackHtml, sourceUrl);
  let figureNumber = 0;
  for (const figure of findAll(body, "fig")) {
    figureNumber += 1;
    const label = cleanText(child(figure, "label")) || `Figure ${figureNumber}`;
    const title = label.replace(/^fig\b\.?/i, "Figure").replace(/\s+\./g, ".");
    const caption = cleanText(child(figure, "caption"));
    const graphic = findAll(figure, "graphic")[0];
    const graphicUrl = attr(graphic, "href");
    const mappedUrl = htmlFigures.get(normalizeFigureLabel(title));
    const imageUrl = mappedUrl || (/^https?:\/\//i.test(graphicUrl) ? graphicUrl : "");
    const content = imageUrl ? `[Image URL: ${imageUrl}]\n\n${caption}` : caption;
    if (!content) continue;
    sections.push({ title, type: "figure", content, paragraphs: [content], subsections: [] });
  }

  let tableNumber = 0;
  for (const tableWrap of findAll(body, "table-wrap")) {
    tableNumber += 1;
    const label = cleanText(child(tableWrap, "label")) || `Table ${tableNumber}`;
    const caption = cleanText(child(tableWrap, "caption"));
    const table = child(tableWrap, "table");
    const content = markdownTable(table, caption ? `${label}. ${caption}` : label);
    if (!content) continue;
    sections.push({ title: label, type: "table", content, paragraphs: [content], subsections: [] });
  }

  const title = firstText(articleMeta, "title-group", "article-title");
  const journal = firstText(journalMeta, "journal-title-group", "journal-title");
  return {
    title,
    authors: jatsAuthors(articleMeta),
    journal,
    year: jatsYear(articleMeta),
    doi: jatsPubId(articleMeta, "doi").toLowerCase(),
    sections,
  };
}

export function extractSageJatsReferenceCandidates(xml: string, sourceUrl: string): SageJatsReferenceCandidate[] {
  const article = parseXml(xml);
  const refList = findAll(article, "ref-list")[0];
  if (!refList) return [];
  const references = children(refList, "ref");
  const output: SageJatsReferenceCandidate[] = [];

  for (let i = 0; i < references.length; i += 1) {
    const ref = references[i];
    const label = cleanText(child(ref, "label"));
    const index = Number(label.replace(/\D/g, "")) || i + 1;
    const citation = child(ref, "mixed-citation") ?? child(ref, "element-citation") ?? ref;
    const text = cleanReferenceText(cleanText(citation));
    if (!text) continue;
    const { doi, pmid } = referenceIds(ref);
    output.push({
      index,
      text,
      doi,
      pmid,
      href: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : doi ? `https://doi.org/${doi}` : sourceUrl,
    });
  }
  return output.sort((a, b) => a.index - b.index);
}
