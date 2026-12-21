import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

test("MCP only reads passages in the currently allowed folders", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-mcp-"));
  const base = path.join(root, "50_coding", "llamaindex");
  const articles = path.join(base, "article_sets");
  fs.mkdirSync(articles, { recursive: true });
  // フォルダ構成は 50_article-json と共有する <DATA_HOME>/library.json（MCP には ARTICLE_JSON_DATA_HOME で渡す）。
  const dataHome = path.join(root, "canonical");
  fs.mkdirSync(dataHome, { recursive: true });
  const libraryFile = path.join(dataHome, "library.json");
  const folders = [
    { id: "selected", name: "Selected", parentId: null },
    { id: "child", name: "Child", parentId: "selected" },
    { id: "other", name: "Other", parentId: null },
  ];
  const assignments = { PaperA: "selected", PaperB: "other", PaperC: "child" };
  const writeLibrary = () => fs.writeFileSync(libraryFile, JSON.stringify({
    folders, assignments, zoteroFolders: { PaperB: ["selected"] },
  }));
  writeLibrary();
  for (const [id, result] of [["PaperA", "alpha"], ["PaperB", "beta"], ["PaperC", "gamma"]]) {
    const paragraph = `The titanium implant study reported the ${result} result.`;
    fs.writeFileSync(path.join(articles, `${id}.json`), JSON.stringify({
      id, title: id, authors: ["A. Author"], doi: `10.1234/${id.toLowerCase()}`, articleType: "original",
      sections: [
        { title: "Abstract", type: "abstract", paragraphs: ["Abstract only token"], subsections: [] },
        { title: "Results", type: "results", paragraphs: [paragraph], subsections: [] },
      ],
    }));
  }

  const embeddedInputs: unknown[] = [];
  const embeddings = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    embeddedInputs.push(JSON.parse(raw).input);
    response.writeHead(200, { "Content-Type": "application/json" });
    const vector = Buffer.alloc(8);
    vector.writeFloatLE(1);
    response.end(JSON.stringify({ data: [{ index: 0, embedding: vector.toString("base64") }] }));
  });
  await new Promise<void>((resolve, reject) => {
    embeddings.once("error", reject);
    embeddings.listen(0, "127.0.0.1", resolve);
  });
  const address = embeddings.address();
  assert.ok(address && typeof address !== "string");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/server/corpusMcp.ts", "--folder", "selected", "--method", "hybrid"],
    env: {
      OBSIDIAN_DIR: root, ARTICLE_JSON_DATA_HOME: dataHome,
      EMBED_PROVIDER: "openai",
      OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
    },
  });
  const client = new Client({ name: "corpus-mcp-test", version: "0.1.0" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => embeddings.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint]), [
    ["search", true], ["fetch", true],
  ]);
  const search = async (query: string) => {
    const response = CallToolResultSchema.parse(await client.callTool({ name: "search", arguments: { query } }));
    assert.equal(response.isError, undefined);
    return response.structuredContent?.results as { id: string; title: string; url: string }[];
  };
  assert.deepEqual(await search("Abstract only token"), []);
  const results = await search("titanium implant");
  assert.deepEqual(results.map(({ title }) => title), ["PaperA", "PaperB"]);
  assert.equal(results[0].url, "https://doi.org/10.1234/papera");
  const fetchPassage = (id: string) => client.callTool({ name: "fetch", arguments: { id } });
  const source = CallToolResultSchema.parse(await fetchPassage(results[0].id));
  assert.match(String(source.structuredContent?.text), /alpha result/);
  assert.equal((source.structuredContent?.metadata as { section: string }).section, "Results");

  assignments.PaperA = "other";
  writeLibrary();
  assert.equal((await fetchPassage(results[0].id)).isError, true);
  assert.deepEqual((await search("titanium implant")).map(({ title }) => title), ["PaperB"]);
  assert.deepEqual(fs.readdirSync(base).sort(), ["article_sets"]);
  assert.deepEqual(fs.readdirSync(dataHome).sort(), ["library.json"]);
  assert.deepEqual(embeddedInputs, []);

  const model = "text-embedding-3-small";
  const text = "The titanium implant study reported the beta result.";
  const signature = createHash("sha256").update(`${model}\n\u0000${text}`).digest("hex");
  const cacheDir = path.join(base, "embeddings_cache", "corpus");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, "PaperB.json");
  const cache = JSON.stringify({ model, signature, embeddings: [[1, 0]] });
  fs.writeFileSync(cacheFile, cache);
  assert.deepEqual((await search("orthopaedic outcomes")).map(({ title }) => title), ["PaperB"]);
  assert.deepEqual(embeddedInputs, [["orthopaedic outcomes"]]);
  assert.equal(fs.readFileSync(cacheFile, "utf8"), cache);
});
