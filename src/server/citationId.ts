import fs from "node:fs";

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

function stripTags(s: string): string {
  // 実体参照はタグを除いた後で戻す。先に戻すと "P &lt; .01 … (P &gt;" の間がタグと見なされて消える。
  return decodeHtmlEntities(s.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function titleTag(html: string): string {
  return stripTags(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
}

function metaContent(html: string, name: string): string {
  return stripTags(html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']+)["']`, "i"))?.[1] ?? "");
}

function citationAuthors(html: string): string[] {
  const citation = Array.from(html.matchAll(/<meta[^>]+name=["']citation_author["'][^>]+content=["']([^"']+)["'][^>]*>/gi))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
  if (citation.length) return citation;

  // Fallback to dc.Creator (used by Science.org)
  const dc = Array.from(html.matchAll(/<meta[^>]+name=["']dc\.Creator["'][^>]+content=["']([^"']+)["'][^>]*>/gi))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
  if (dc.length) return dc;

  // Fallback to ScienceDirect HTML structure: <span class="given-name">...</span> <span class="surname">...</span>
  const sdMatches = Array.from(html.matchAll(/<span\b[^>]*class=["'][^"']*given-name[^"']*["'][^>]*>([\s\S]*?)<\/span>\s*<span\b[^>]*class=["'][^"']*surname[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi))
    .map((m) => `${stripTags(m[1])} ${stripTags(m[2])}`.trim())
    .filter(Boolean);
  if (sdMatches.length) return sdMatches;

  // Fallback to Ovid/LWW HTML structure: <span class="lww-article__contributor">First Last<sup>1</sup>...</span>
  const ovidMatches = Array.from(html.matchAll(/<span\b[^>]*class=["'][^"']*lww-article__contributor[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi))
    .map((m) => stripTags(m[1].replace(/<sup\b[\s\S]*?<\/sup>/gi, " ").replace(/<span\b[^>]*orcid[\s\S]*$/i, "")))
    .filter(Boolean);
  if (ovidMatches.length) return ovidMatches;

  return Array.from(html.matchAll(/<span\b[^>]*class=["'][^"']*surname[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi))
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
}

function yearFromHtml(html: string): string {
  const title = titleTag(html);
  const ovidToc = html.match(/<a\b[^>]*class=["'][^"']*lww-article__citation-info-toc-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "";
  return (
    metaContent(html, "citation_publication_date").match(/\d{4}/)?.[0] ??
    metaContent(html, "dc.Date").match(/\d{4}/)?.[0] ??
    stripTags(ovidToc).match(/\b(19|20)\d{2}\b/)?.[0] ??
    title.match(/\b(19|20)\d{2}\b/)?.[0] ??
    ""
  );
}

function firstAuthorFromTitle(html: string, articleTitle: string): string {
  const title = titleTag(html);
  if (!title) return "";
  const tail = title.startsWith(articleTitle) ? title.slice(articleTitle.length) : title;
  const afterDash = tail.match(/-\s*([^,]+)/)?.[1] ?? "";
  return afterDash.replace(/\b(19|20)\d{2}\b.*$/, "").trim();
}

function authorLooksComplete(author: string): boolean {
  const words = author.split(/\s+/).filter(Boolean);
  return author.includes(",") || words.length >= 2;
}

function surname(author: string): string {
  const normalized = author.replace(/([a-z])([A-Z])/g, "$1 $2");
  const noDegrees = normalized.replace(/\b(MD|PhD|MSc|FRCS|MBA|DO|DDS|DVM)\b\.?/gi, "").trim();
  const candidate = noDegrees.includes(",") ? noDegrees.split(",")[0] : noDegrees.split(/\s+/).at(-1);
  return (candidate ?? "").replace(/[^A-Za-z0-9-]/g, "");
}

function capitalizeIdPart(value: string): string {
  if (!value) return "";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function citationIdFromSurname(firstSurname: string, year: string, fallback: string): string {
  const author = firstSurname.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9-]/g, "");
  const base = `${capitalizeIdPart(author)}${year.match(/\b(?:19|20)\d{2}\b/)?.[0] ?? ""}`;
  return base || fallback || "Article";
}

export function citationBaseId(html: string, articleTitle: string, fallback: string): string {
  const authors = citationAuthors(html);
  const firstAuthor = authors.find(authorLooksComplete) || authors[0] || firstAuthorFromTitle(html, articleTitle);
  const author = capitalizeIdPart(surname(firstAuthor));
  const year = yearFromHtml(html);
  const cleanFallback = fallback.replace(/-(?:sciencedirect|direct)$/i, "");
  // Construct ID as Author + Year. If either part is missing, use whatever is available.
  const base = `${author}${year}`;
  // If both are empty, fall back to provided fallback.
  return (base.replace(/[^A-Za-z0-9_.-]/g, "") || cleanFallback) || "Article";
}

export function uniqueJsonId(outputDir: string, baseId: string, sourceUrl: string, doi: string, title?: string): string {
  // Check existing files matching baseId, baseId-2, etc.
  // If we find one with the same sourceUrl, doi, or title, we reuse that ID.
  let n = 1;
  while (true) {
    const id = n === 1 ? baseId : `${baseId}-${n}`;
    const p = `${outputDir}/${id}.json`;
    if (!fs.existsSync(p)) {
      return id; // No collision, safe to use
    }
    
    // Read the file and check if it's the same article
    try {
      const content = JSON.parse(fs.readFileSync(p, "utf-8"));
      // Strip query params for loose URL match
      const normalizeUrl = (u: string) => (u || "").split("?")[0].replace(/\/$/, "");
      const cleanUrl1 = normalizeUrl(sourceUrl);
      const cleanUrl2 = normalizeUrl(content.sourceUrl);

      if (
        (doi && content.doi && content.doi === doi) || 
        (cleanUrl1 && cleanUrl2 && cleanUrl1 === cleanUrl2) ||
        (title && content.title && content.title === title)
      ) {
        return id; // Same article, reuse ID to overwrite!
      }
    } catch {
      // Ignore parse errors, just continue
    }
    
    n += 1;
  }
}
