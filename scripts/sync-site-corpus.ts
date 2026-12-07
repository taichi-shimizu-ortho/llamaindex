import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { readCatalogArticleSets } from "../src/server/articleHarvester.js";
import { doiKey } from "../src/server/canonicalStore.js";
import { paragraphsOf } from "../src/server/corpusRag.js";
import { readLibrary } from "../src/server/library.js";
import settings from "./site-corpus.json" with { type: "json" };

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" },
  "read-token-stdin": { type: "boolean" },
} });

function snapshot() {
  const library = readLibrary();
  const folder = library.folders.find(({ id }) => id === settings.folderId);
  if (!folder) throw new Error("The configured Dropbox library folder is unavailable.");
  const possibleIds = new Set([...Object.keys(library.assignments), ...Object.keys(library.zoteroFolders ?? {})]);
  const folderIds = new Set([...possibleIds].filter((id) =>
    library.assignments[id] === folder.id || library.zoteroFolders?.[id]?.includes(folder.id),
  ));
  const articleSets = readCatalogArticleSets(folderIds);
  const rights = new Map(Object.entries(settings.articles));
  const articles = articleSets.flatMap((article) => {
    const doi = doiKey(article.doi);
    const permission = rights.get(doi);
    if (!permission) return [];
    const passages = paragraphsOf(article).filter(({ group }) => group !== "figure" && group !== "table");
    if (!passages.length) throw new Error(`Body text is not available for ${doi}.`);
    rights.delete(doi);
    return [{
      doi, title: article.title, authors: article.authors, year: article.year, journal: article.journal,
      articleType: article.articleType ?? "", ...permission, passages,
    }];
  }).sort((a, b) => a.doi.localeCompare(b.doi));
  if (rights.size) throw new Error(`Approved articles missing from the local folder: ${[...rights.keys()].join(", ")}`);
  if (!articles.length) throw new Error("No approved articles with body text were found.");
  return {
    body: JSON.stringify({ schema: 1, folder: folder.name, articles }),
    summary: {
      folder: folder.name, articles: articles.length,
      passages: articles.reduce((count, article) => count + article.passages.length, 0),
      omittedArticles: articleSets.length - articles.length,
    },
  };
}

function readToken(): Promise<string> {
  if (!values["read-token-stdin"]) return Promise.resolve(process.env.CORPUS_SITE_TOKEN ?? "");
  const input = process.stdin;
  const restore = input.isTTY && !input.isRaw;
  if (restore) input.setRawMode(true);
  input.setEncoding("utf8");
  console.log("Ready for the Sites service token on stdin (input is hidden).");
  return new Promise((resolve, reject) => {
    let pending = "";
    const finish = (error?: Error) => {
      input.off("data", onData);
      input.off("end", finish);
      if (restore) input.setRawMode(false);
      input.pause();
      if (error) reject(error);
      else resolve(pending.split(/[\r\n]/, 1)[0].trim());
    };
    function onData(chunk: string) {
      pending += chunk;
      if (pending.includes("\u0003")) finish(new Error("Sync canceled."));
      else if (pending.length > 8192) finish(new Error("Invalid service token."));
      else if (/[\r\n]/.test(pending)) finish();
    }
    input.on("data", onData);
    input.once("end", finish);
  });
}

async function main() {
  const { body, summary } = snapshot();
  const revision = createHash("sha256").update(body).digest("hex");
  if (values["dry-run"]) {
    console.log(JSON.stringify({ ...summary, revision, bytes: Buffer.byteLength(body) }));
    return;
  }
  const token = await readToken();
  if (!token || token.startsWith("op://")) throw new Error("Load CORPUS_SITE_TOKEN using 1Password CLI, or provide it through hidden stdin.");
  const auth = { "OAI-Sites-Authorization": `Bearer ${token}` };
  const endpoint = new URL("/internal/corpus", settings.origin);
  const current = await fetch(endpoint, { headers: auth, redirect: "error", signal: AbortSignal.timeout(25_000) });
  if (!current.ok) throw new Error(`Could not read Sites corpus status (HTTP ${current.status}).`);
  const { etag, revision: currentRevision } = await current.json() as { etag: string | null; revision: string | null };
  if (currentRevision === revision) {
    console.log(JSON.stringify({ ...summary, revision, status: "unchanged" }));
    return;
  }
  const update = await fetch(endpoint, {
    method: "PUT", body, redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { ...auth, "Content-Type": "application/json", ...(etag ? { "If-Match": etag } : { "If-None-Match": "*" }) },
  });
  if (update.status === 412) throw new Error("Another sync updated the corpus. Run the sync again to check the current revision.");
  if (!update.ok) throw new Error(`Sites did not accept the corpus snapshot (HTTP ${update.status}).`);
  const saved = await update.json() as { revision?: string };
  if (saved.revision !== revision) throw new Error("The revision returned by Sites does not match the uploaded snapshot.");
  console.log(JSON.stringify({ ...summary, revision, status: "updated" }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Corpus sync failed.");
  process.exitCode = 1;
});
