import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  activeEmbeddingInfo,
  cachedCorpusEmbeddings,
  embedCorpusQuery,
  formatBiomedDocument,
  formatBiomedQuery,
  getCorpusEmbeddings,
} from "./embeddingStore.js";
import { PATHS } from "./config.js";

test("formatBiomedDocument and formatBiomedQuery match HAI-DEF prompt format", () => {
  assert.equal(
    formatBiomedDocument("  Oxytocin\n  in MSCs  ", "OXT upregulated SOX9."),
    "title: Oxytocin in MSCs | text: OXT upregulated SOX9.",
  );
  assert.equal(formatBiomedDocument("", "Body text."), "title: none | text: Body text.");
  assert.equal(
    formatBiomedQuery("Does OXT promote chondrogenesis?", "qa"),
    "task: question answering | query: Does OXT promote chondrogenesis?",
  );
  assert.equal(
    formatBiomedQuery("oxytocin receptor", "search"),
    "task: search result | query: oxytocin receptor",
  );
});

test("EmbeddingGemma store caches incrementally per paper in isolated namespace", async (t) => {
  const prevCacheDir = PATHS.embeddingCacheDir;
  const prevUrl = process.env.EMBEDDINGGEMMA_URL;
  const prevProvider = process.env.EMBED_PROVIDER;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemma-store-"));
  PATHS.embeddingCacheDir = path.join(tmpRoot, "embeddings_cache");

  const requests: string[][] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw) as { input: string[] };
    requests.push(parsed.input);
    res.writeHead(200, { "Content-Type": "application/json" });
    const data = parsed.input.map((text, index) => ({
      index,
      embedding: [text.includes("chondrogenesis") ? 1 : 0, text.includes("osteogenesis") ? 1 : 0, 0.5],
    }));
    res.end(JSON.stringify({ data }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  process.env.EMBEDDINGGEMMA_URL = `http://127.0.0.1:${addr.port}/v1/embeddings`;
  process.env.EMBED_PROVIDER = "embeddinggemma";

  t.after(async () => {
    PATHS.embeddingCacheDir = prevCacheDir;
    if (prevUrl === undefined) delete process.env.EMBEDDINGGEMMA_URL;
    else process.env.EMBEDDINGGEMMA_URL = prevUrl;
    if (prevProvider === undefined) delete process.env.EMBED_PROVIDER;
    else process.env.EMBED_PROVIDER = prevProvider;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const info = activeEmbeddingInfo();
  assert.equal(info.provider, "embeddinggemma");
  assert.equal(info.namespace, "corpus-embeddinggemma-biomed");

  // 1. Initial paper -> hits mock server with official title/text prompt
  const p1Texts = ["OXT promotes chondrogenesis in MSCs.", "OXT also supports osteogenesis."];
  const vecs1 = await getCorpusEmbeddings("TestPaper1", "Roux 2020 Study", p1Texts);
  assert.equal(vecs1.length, 2);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], [
    "title: Roux 2020 Study | text: OXT promotes chondrogenesis in MSCs.",
    "title: Roux 2020 Study | text: OXT also supports osteogenesis.",
  ]);

  // Written to corpus-embeddinggemma-biomed/, NOT corpus/
  assert.equal(fs.existsSync(path.join(PATHS.embeddingCacheDir, "corpus-embeddinggemma-biomed", "TestPaper1.json")), true);
  assert.equal(fs.existsSync(path.join(PATHS.embeddingCacheDir, "corpus", "TestPaper1.json")), false);

  // 2. Second call -> cache hit, zero HTTP calls
  const cached1 = cachedCorpusEmbeddings("TestPaper1", "Roux 2020 Study", p1Texts);
  assert.deepEqual(cached1, vecs1);
  const vecs1Again = await getCorpusEmbeddings("TestPaper1", "Roux 2020 Study", p1Texts);
  assert.deepEqual(vecs1Again, vecs1);
  assert.equal(requests.length, 1);

  // 3. Adding a new paper -> embeds ONLY the new paper incrementally
  const vecs2 = await getCorpusEmbeddings("TestPaper2", "Wu 2017 Study", ["OXT inhibits MMP-13."]);
  assert.equal(vecs2.length, 1);
  assert.equal(requests.length, 2);

  // 4. Updating paper text -> invalidates cache for that paper only
  assert.equal(cachedCorpusEmbeddings("TestPaper2", "Wu 2017 Study", ["OXT inhibits MMP-1 and MMP-13."]), null);

  // 5. Query embedding uses task prefix
  const qQa = await embedCorpusQuery("Does OXT promote chondrogenesis?", "qa");
  assert.equal(qQa[0], 1);
  assert.deepEqual(requests[2], ["task: question answering | query: Does OXT promote chondrogenesis?"]);

  const qSearch = await embedCorpusQuery("osteogenesis", "search");
  assert.equal(qSearch[1], 1);
  assert.deepEqual(requests[3], ["task: search result | query: osteogenesis"]);
});
