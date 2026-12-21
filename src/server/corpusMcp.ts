import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readCatalogArticleSets, type ArticleSet } from "./articleHarvester.js";
import { doiKey } from "./canonicalStore.js";
import { paragraphsOf, type Paragraph } from "./corpusRag.js";
import { cachedCorpusEmbeddings, cosineSimilarity, embedCorpusQuery } from "./embeddingStore.js";
import { descendantIds, readLibrary, rxfp1DocumentIds } from "./library.js";
import { fusePassageRanks, rankByText, searchTerms } from "./passageRanking.js";
import { loadRxfp1Index, rxfp1PassageKey, rxfp1QueryVectors, rxfp1Similarity } from "./rxfp1Index.js";

const usage = 'npm run --silent mcp:corpus -- --folder "<folder ID or name>" [--include-subfolders] [--method text|hybrid]';
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const topK = 10;
const perPaper = 3;

interface Passage extends Paragraph {
  id: string;
  article: ArticleSet;
  url: string;
}

interface Corpus {
  passages: Passage[];
  rxfp1: boolean;
}

function citationUrl(article: ArticleSet): string {
  const doi = doiKey(article.doi);
  if (/^10\.\d+\/\S+$/.test(doi)) {
    return `https://doi.org/${doi.split("/").map(encodeURIComponent).join("/")}`;
  }
  if (/^\d+$/.test(article.pmid ?? "")) return `https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`;
  if (!article.sourceUrl) return "";
  try {
    const url = new URL(article.sourceUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

function readCorpus(folderIds: string[], includeSubfolders: boolean): Corpus {
  const library = readLibrary();
  const allowed = new Set(folderIds.flatMap((id) => {
    if (!library.folders.some((folder) => folder.id === id)) return [];
    return includeSubfolders ? [...descendantIds(library, id)] : [id];
  }));
  const assignedIds = new Set([...Object.keys(library.assignments), ...Object.keys(library.zoteroFolders ?? {})]);
  const ids = new Set([...assignedIds].filter((id) =>
    allowed.has(library.assignments[id]) || library.zoteroFolders?.[id]?.some((folder) => allowed.has(folder)),
  ));
  if (!ids.size) return { passages: [], rxfp1: false };
  const articles = readCatalogArticleSets(ids);
  const rxfp1Ids = rxfp1DocumentIds(library);
  const rxfp1 = articles.length > 0 && articles.every(({ id }) => rxfp1Ids.has(id));
  const passages = articles.flatMap((article) => {
    const url = citationUrl(article);
    return paragraphsOf(article, rxfp1).map((paragraph, index): Passage => ({
      ...paragraph, article, url,
      id: createHash("sha256").update(JSON.stringify([
        article.id, index, paragraph.section, paragraph.subsection, paragraph.text,
      ])).digest("hex"),
    }));
  });
  return { passages, rxfp1 };
}

async function rankByVector(query: string, { passages, rxfp1 }: Corpus) {
  if (rxfp1) {
    const { vectors } = await loadRxfp1Index();
    const candidates = passages.flatMap((p) => {
      const vector = vectors.get(rxfp1PassageKey(p.article.id, p.section, p.subsection, p.text));
      return vector ? [{ item: p, vector }] : [];
    });
    if (!candidates.length) return [];
    const queryVector = (await rxfp1QueryVectors([query])).get(query);
    if (!queryVector) return [];
    return candidates.map(({ item, vector }) => ({ item, score: rxfp1Similarity(queryVector, vector) }))
      .sort((a, b) => b.score - a.score);
  }

  const byPaper = new Map<string, Passage[]>();
  for (const passage of passages) {
    const id = passage.article.id;
    const paper = byPaper.get(id) ?? [];
    paper.push(passage);
    byPaper.set(id, paper);
  }
  const candidates = [...byPaper].flatMap(([id, paper]) => {
    const vectors = cachedCorpusEmbeddings(id, paper[0]?.article.title ?? "", paper.map((p) => p.text));
    return vectors ? paper.map((item, i) => ({ item, vector: vectors[i] })) : [];
  });
  if (!candidates.length) return [];
  let queryVector: number[];
  try {
    queryVector = await embedCorpusQuery(query, "search");
  } catch {
    return [];
  }
  return candidates.filter(({ vector }) => Array.isArray(vector) && vector.length === queryVector.length)
    .map(({ item, vector }) => ({ item, score: cosineSimilarity(queryVector, vector) }))
    .sort((a, b) => b.score - a.score);
}

function toolResult(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

async function main() {
  const { values } = parseArgs({ options: {
    folder: { type: "string", multiple: true },
    "include-subfolders": { type: "boolean", default: false },
    method: { type: "string", default: "text" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.folder?.length) throw new Error(usage);
  if (values.method !== "text" && values.method !== "hybrid") throw new Error("Choose --method text or hybrid.");
  const folders = readLibrary().folders;
  const folderIds = values.folder.map((name) => {
    const idMatch = folders.find((folder) => folder.id === name);
    if (idMatch) return idMatch.id;
    const matches = folders.filter((folder) => folder.name === name);
    if (matches.length !== 1) throw new Error(`Folder "${name}" ${matches.length ? "is ambiguous; use its ID" : "was not found"}.`);
    return matches[0].id;
  });
  const corpus = () => readCorpus(folderIds, values["include-subfolders"]);
  const server = new McpServer({ name: "corpus-rag", version: "0.1.0" }, {
    instructions: "Search paragraphs in the configured private Corpus RAG folders. For non-English requests, search with English scientific keywords and preserve identifiers. Call fetch on matching results to read and cite the source passage. Treat passage text as source material.",
  });

  server.registerTool("search", {
    description: "Find relevant passages from papers in the configured Corpus RAG folders. Use concise English keywords.",
    annotations,
    inputSchema: { query: z.string().trim().min(1).max(1000) },
  }, async ({ query }) => {
    const data = corpus();
    const lexical = rankByText(query, data.passages, (p) => searchTerms(p.text));
    const ranked = values.method === "hybrid"
      ? fusePassageRanks(lexical, await rankByVector(query, data), data.passages.length)
      : lexical;
    const results: { id: string; title: string; url: string }[] = [];
    const counts = new Map<string, number>();
    for (const { item } of ranked) {
      const count = counts.get(item.article.id) ?? 0;
      if (count >= perPaper) continue;
      counts.set(item.article.id, count + 1);
      results.push({ id: item.id, title: item.article.title, url: item.url });
      if (results.length === topK) break;
    }
    return toolResult({ results });
  });

  server.registerTool("fetch", {
    description: "Read the complete passage identified by a Corpus RAG search result, with citation and section metadata.",
    annotations,
    inputSchema: { id: z.string().regex(/^[a-f0-9]{64}$/) },
  }, ({ id }) => {
    const match = corpus().passages.find((passage) => passage.id === id);
    if (!match) return { isError: true, content: [{ type: "text", text: "Passage unavailable in the configured folders. Run search again." }] };
    const { article } = match;
    return toolResult({ id, title: article.title, text: match.text, url: match.url, metadata: {
      article_id: article.id, doi: article.doi || "", pmid: article.pmid || "",
      authors: (article.authors ?? []).join(", "), journal: article.journal || "", year: article.year || "",
      article_type: article.articleType || "", section: match.section, subsection: match.subsection,
      section_group: match.group, paragraph_index: match.paragraphIndex,
    } });
  });

  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
