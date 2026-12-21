// EmbeddingGemma for Biomedicine (google/embeddinggemma-biomed GGUF via llama-server) を
// このリポジトリの corpus RAG（既定: MSC-OXT フォルダ）で試す検証・比較スクリプト。
//
// 使い方:
//   1. llama-server を起動（embeddinggemma-biomed-Q8_0.gguf, port 18089）
//   2. 単発クエリで試す:
//      node --import tsx scripts/try-embeddinggemma-msc.ts --query "Did oxytocin promote chondrocyte differentiation?"
//      node --import tsx scripts/try-embeddinggemma-msc.ts --query "oxtは関節炎を抑制しますか" --compare-openai
//   3. ベンチマーク比較を実行し Obsidian にレポートを書き出す:
//      node --import tsx scripts/try-embeddinggemma-msc.ts --benchmark --compare-openai
//
// 既存の embeddings_cache/corpus/ は読み取り専用で参照し、実験用キャッシュは
// tmp/embeddinggemma-biomed/cache/ 配下に分離して保存する。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import { listArticleSets, loadArticleSet, type ArticleSet } from "../src/server/articleHarvester.js";
import { MODELS, PATHS } from "../src/server/config.js";
import { paragraphsOf, type Paragraph } from "../src/server/corpusRag.js";
import { cachedEmbeddings, cosineSimilarity } from "../src/server/embeddingStore.js";
import { descendantIds, readLibrary } from "../src/server/library.js";
import { fusePassageRanks, rankByBM25, type Ranked } from "../src/server/passageRanking.js";

const DEFAULT_LLAMA_URL = process.env.EMBEDDINGGEMMA_URL || "http://127.0.0.1:18089/v1/embeddings";
const BIOMED_MODEL_TAG = "ggml-org/embeddinggemma-biomed-Q8_0:title-v1";
const CACHE_ROOT = path.resolve(import.meta.dirname, "../tmp/embeddinggemma-biomed/cache");

type PromptMode = "search" | "qa";

interface CliOptions {
  folder: string;
  subfolders: boolean;
  query: string;
  benchmark: boolean;
  compareOpenai: boolean;
  topK: number;
  perPaper: number;
  promptMode: PromptMode;
  dim: number;
  reportPath: string;
  llamaUrl: string;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    folder: "MSC-OXT",
    subfolders: true,
    query: "",
    benchmark: false,
    compareOpenai: false,
    topK: 10,
    perPaper: 3,
    promptMode: "search",
    dim: 768,
    reportPath: "",
    llamaUrl: DEFAULT_LLAMA_URL,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`${arg} requires a value`);
      return val;
    };
    if (arg === "--folder") opts.folder = next();
    else if (arg === "--no-subfolders") opts.subfolders = false;
    else if (arg === "--query" || arg === "-q") opts.query = next();
    else if (arg === "--benchmark") opts.benchmark = true;
    else if (arg === "--compare-openai") opts.compareOpenai = true;
    else if (arg === "--top-k") opts.topK = Math.max(1, Math.min(40, Number(next()) || 10));
    else if (arg === "--per-paper") opts.perPaper = Math.max(0, Math.min(40, Number(next()) || 3));
    else if (arg === "--prompt") {
      const m = next();
      if (m !== "search" && m !== "qa") throw new Error("--prompt must be 'search' or 'qa'");
      opts.promptMode = m;
    } else if (arg === "--dim") opts.dim = Math.max(64, Math.min(768, Number(next()) || 768));
    else if (arg === "--report") opts.reportPath = next();
    else if (arg === "--url") opts.llamaUrl = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!opts.query && !opts.benchmark) {
    opts.benchmark = true;
  }
  return opts;
}

function folderArticleIds(name: string, subfolders: boolean): string[] {
  const library = readLibrary();
  const matches = library.folders.filter((f) => f.name === name || f.id === name);
  if (matches.length !== 1) throw new Error(`Folder "${name}" ${matches.length ? "is ambiguous" : "not found"}`);
  const targets = subfolders ? descendantIds(library, matches[0].id) : new Set([matches[0].id]);
  return listArticleSets()
    .map((set) => set.id)
    .filter((id) => {
      const folders = new Set(library.zoteroFolders?.[id] ?? []);
      const primary = library.assignments[id];
      if (primary) folders.add(primary);
      return [...folders].some((fid) => targets.has(fid));
    })
    .sort();
}

function baseLabel(set: ArticleSet): string {
  if (set.authorYear) return set.authorYear;
  return set.id.replace(/-\d+$/, "");
}

interface LoadedPaper {
  id: string;
  label: string;
  set: ArticleSet;
  paragraphs: Paragraph[];
}

interface PassageItem {
  pIdx: number;
  paraIdx: number;
  paper: LoadedPaper;
  para: Paragraph;
}

function loadFolderCorpus(folder: string, subfolders: boolean): LoadedPaper[] {
  const ids = folderArticleIds(folder, subfolders);
  const raw: { id: string; set: ArticleSet; paragraphs: Paragraph[] }[] = [];
  for (const id of ids) {
    try {
      const set = loadArticleSet(id);
      const paragraphs = paragraphsOf(set);
      if (!paragraphs.length) continue;
      raw.push({ id, set, paragraphs });
    } catch (e) {
      console.warn(`[skip] ${id}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  const counts = new Map<string, number>();
  for (const r of raw) {
    const base = baseLabel(r.set);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return raw.map((r) => {
    const base = baseLabel(r.set);
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      label = `${base}${String.fromCharCode(97 + n)}`;
    }
    return { ...r, label };
  });
}

// EmbeddingGemma for Biomedicine 公式プロンプト形式
function formatBiomedDoc(title: string, text: string): string {
  const cleanTitle = (title || "none").replace(/\s+/g, " ").trim();
  return `title: ${cleanTitle} | text: ${text}`;
}

function formatBiomedQuery(query: string, mode: PromptMode): string {
  const task = mode === "qa" ? "question answering" : "search result";
  return `task: ${task} | query: ${query}`;
}

function signatureOf(modelTag: string, texts: string[]): string {
  const h = crypto.createHash("sha256");
  h.update(modelTag);
  for (const text of texts) {
    h.update("\n\u0000");
    h.update(text);
  }
  return h.digest("hex");
}

function localCachePath(namespace: string, id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(CACHE_ROOT, namespace, `${safe}.json`);
}

function readLocalCache(namespace: string, id: string, modelTag: string, texts: string[]): number[][] | null {
  try {
    const file = localCachePath(namespace, id);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    const sig = signatureOf(modelTag, texts);
    if (raw?.model === modelTag && raw?.signature === sig && Array.isArray(raw.embeddings) && raw.embeddings.length === texts.length) {
      return raw.embeddings as number[][];
    }
  } catch {
    // miss
  }
  return null;
}

function writeLocalCache(namespace: string, id: string, modelTag: string, texts: string[], embeddings: number[][]): void {
  const file = localCachePath(namespace, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sig = signatureOf(modelTag, texts);
  fs.writeFileSync(file, JSON.stringify({ model: modelTag, signature: sig, embeddings }));
}

// llama-server の /v1/embeddings を文字数予算付きでバッチ呼び出し（-ub 4096 を超えないよう制御）
async function embedViaLlamaServer(url: string, inputs: string[], maxBatchItems = 16, maxBatchChars = 6000): Promise<number[][]> {
  const batches: string[][] = [];
  let cur: string[] = [];
  let curChars = 0;
  for (const raw of inputs) {
    // 1段落が極端に長い場合は安全のため 10,000 文字で丸める（約 3,000 tokens）
    const text = raw.length > 10000 ? raw.slice(0, 10000) : raw;
    if (cur.length > 0 && (cur.length >= maxBatchItems || curChars + text.length > maxBatchChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(text);
    curChars += text.length;
  }
  if (cur.length > 0) batches.push(cur);

  const out: number[][] = [];
  for (const batch of batches) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: batch }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`llama-server HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    const sorted = [...json.data].sort((a, b) => a.index - b.index);
    for (const item of sorted) {
      out.push(item.embedding.map((v) => Number(v.toFixed(6))));
    }
  }
  return out;
}

async function getBiomedEmbeddingsForPaper(url: string, paper: LoadedPaper): Promise<{ embeddings: number[][]; cached: boolean }> {
  const inputs = paper.paragraphs.map((p) => formatBiomedDoc(paper.set.title, p.text));
  const hit = readLocalCache("biomed-q8", paper.id, BIOMED_MODEL_TAG, inputs);
  if (hit) return { embeddings: hit, cached: true };
  const embeddings = await embedViaLlamaServer(url, inputs, 16);
  writeLocalCache("biomed-q8", paper.id, BIOMED_MODEL_TAG, inputs, embeddings);
  return { embeddings, cached: false };
}

let openaiClient: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!openaiClient) openaiClient = new OpenAI();
  return openaiClient;
}

async function embedViaOpenAI(inputs: string[], batchSize = 64): Promise<number[][]> {
  const client = getOpenAI();
  const out: number[][] = [];
  for (let i = 0; i < inputs.length; i += batchSize) {
    const batch = inputs.slice(i, i + batchSize);
    const res = await client.embeddings.create({
      model: MODELS.embed,
      input: batch,
    });
    const sorted = [...res.data].sort((a, b) => a.index - b.index);
    for (const item of sorted) {
      out.push(item.embedding.map((v) => Number(v.toFixed(6))));
    }
  }
  return out;
}

async function getOpenAIEmbeddingsForPaper(paper: LoadedPaper): Promise<{ embeddings: number[][]; cached: boolean }> {
  const rawTexts = paper.paragraphs.map((p) => p.text);
  // 既存の本番キャッシュを先に参照（書き込みはしない）
  const prodHit = cachedEmbeddings("corpus", paper.id, rawTexts);
  if (prodHit) return { embeddings: prodHit, cached: true };
  const localHit = readLocalCache("openai-small", paper.id, MODELS.embed, rawTexts);
  if (localHit) return { embeddings: localHit, cached: true };
  const embeddings = await embedViaOpenAI(rawTexts, 64);
  writeLocalCache("openai-small", paper.id, MODELS.embed, rawTexts, embeddings);
  return { embeddings, cached: false };
}

function truncateAndNormalize(vec: number[], dim: number): number[] {
  const slice = dim < vec.length ? vec.slice(0, dim) : vec;
  let norm = 0;
  for (let i = 0; i < slice.length; i++) norm += slice[i] * slice[i];
  const denom = Math.sqrt(norm) || 1;
  return slice.map((v) => v / denom);
}

function applyPerPaperCap<T extends PassageItem>(ranked: Ranked<T>[], topK: number, perPaper: number): Ranked<T>[] {
  const counts = new Map<number, number>();
  const picked: Ranked<T>[] = [];
  for (const hit of ranked) {
    if (picked.length >= topK) break;
    const c = counts.get(hit.item.pIdx) ?? 0;
    if (perPaper > 0 && c >= perPaper) continue;
    counts.set(hit.item.pIdx, c + 1);
    picked.push(hit);
  }
  return picked;
}

function rankDense(
  passages: PassageItem[],
  embeddingsByPaper: number[][][],
  queryVec: number[],
  dim?: number,
): Ranked<PassageItem>[] {
  const q = dim && dim < queryVec.length ? truncateAndNormalize(queryVec, dim) : queryVec;
  return passages
    .map((item) => {
      const raw = embeddingsByPaper[item.pIdx][item.paraIdx];
      const v = dim && dim < raw.length ? truncateAndNormalize(raw, dim) : raw;
      return { item, score: cosineSimilarity(q, v) };
    })
    .sort((a, b) => b.score - a.score);
}

function passageKey(item: PassageItem): string {
  return `${item.paper.id}#${item.paraIdx}`;
}

function overlapAtK(a: Ranked<PassageItem>[], b: Ranked<PassageItem>[], k: number): number {
  const setA = new Set(a.slice(0, k).map((x) => passageKey(x.item)));
  let hits = 0;
  for (const x of b.slice(0, k)) {
    if (setA.has(passageKey(x.item))) hits++;
  }
  return hits;
}

function snippet(text: string, maxLen = 170): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function sectionPath(para: Paragraph): string {
  return para.subsection ? `${para.section} > ${para.subsection}` : para.section;
}

function printHits(title: string, hits: Ranked<PassageItem>[], maxShow = 5): void {
  console.log(`\n  [${title}]`);
  hits.slice(0, maxShow).forEach((h, i) => {
    console.log(
      `    #${i + 1} (${h.score.toFixed(4)}) ${h.item.paper.label} | ${sectionPath(h.item.para)} (p.${h.item.para.paragraphIndex}/${h.item.para.totalParagraphs})`,
    );
    console.log(`       ${snippet(h.item.para.text, 140)}`);
  });
}

interface BenchmarkQuery {
  id: string;
  category: string;
  query: string;
  promptMode: PromptMode;
  note: string;
}

const MSC_BENCHMARK_QUERIES: BenchmarkQuery[] = [
  {
    id: "Q1",
    category: "EN / Past RAG Query (Chondrogenesis)",
    query: "Did oxytocin promote chondrocyte differentiation?",
    promptMode: "qa",
    note: "MSC-OXT_corpus_rag.md の実クエリ。Roux2020・Wang2025・Cheng2024・Nishimura2026 など軟骨分化エビデンスの網羅性を確認。",
  },
  {
    id: "Q2-EN",
    category: "EN / Arthritis & Cartilage Matrix Degradation",
    query: "Does oxytocin suppress arthritis or cartilage matrix degradation via MMPs?",
    promptMode: "qa",
    note: "Wu2017（TNF-α誘導 MMP-1/MMP-13, JAK2/STAT1, COL2分解抑制）や Roux2020（IL-1β, ADAMTS-4）などのヒットを確認。",
  },
  {
    id: "Q2-JA",
    category: "JA Direct (No Translation) / Arthritis",
    query: "オキシトシンは関節炎や軟骨基質分解を抑制しますか？",
    promptMode: "qa",
    note: "英訳LLMを使わず日本語クエリをそのまま埋め込んだ場合のクロスリンガル検索精度を確認（Q2-ENとの上位一致率）。",
  },
  {
    id: "Q3",
    category: "EN / Signaling Pathways in MSC Osteo/Chondrogenesis",
    query: "What intracellular signaling pathways mediate oxytocin effects on osteogenic or chondrogenic differentiation in MSCs?",
    promptMode: "qa",
    note: "ERK/MAPK, RhoA, Wnt, JAK2/STAT1, Runx2/SOX9 など分子機序の段落を拾えるか確認。",
  },
  {
    id: "Q4",
    category: "EN / Biomedical Synonyms (IFP-MSC / Hoffa / Synovial Immunomodulation)",
    query: "How do infrapatellar fat pad or synovial MSCs respond to inflammatory cytokines in immunomodulation?",
    promptMode: "qa",
    note: "IFP-MSC / Hoffa fat pad / synovial MSC などの同義表現（Kouroupis2019, Kouroupis2022, Otahal2024 等）への強さを確認。",
  },
  {
    id: "Q5",
    category: "EN / Assay & Method Specificity (Past RAG Query)",
    query: "in situ hybridization results for oxytocin receptor expression",
    promptMode: "search",
    note: "MSC-OXT_corpus_rag.md の実クエリ。特定の実験手法（in situ hybridization）への適合度を確認。",
  },
  {
    id: "Q6",
    category: "EN / Precise Criteria Lookup (ISCT MSC Criteria)",
    query: "What are the minimal surface marker criteria for defining human multipotent mesenchymal stromal cells?",
    promptMode: "qa",
    note: "Dominici2006 の ISCT 基準（CD105/CD73/CD90陽性、CD45/CD34/CD14/CD19/HLA-DR陰性）を1位に引けるか確認。",
  },
  {
    id: "Q7-JA",
    category: "JA Direct (No Translation) / Synovial MSC & bFGF",
    query: "滑膜由来MSCの軟骨分化能とbFGFの効果について",
    promptMode: "search",
    note: "日本語クエリで Okamura2021（bFGFと滑膜MSC）や Hatakeyama2017 / Murata2018 / Murata2020 / Sekiya2015 を直接引けるか確認。",
  },
];

async function runSingleQuery(
  opts: CliOptions,
  passages: PassageItem[],
  biomedEmb: number[][][],
  openaiEmb: number[][][] | null,
) {
  console.log(`\n=== Query: "${opts.query}" (prompt=${opts.promptMode}, topK=${opts.topK}, perPaper=${opts.perPaper}, dim=${opts.dim}) ===`);
  const t0 = performance.now();
  const [biomedQ] = await embedViaLlamaServer(opts.llamaUrl, [formatBiomedQuery(opts.query, opts.promptMode)], 1);
  const tBiomed = performance.now() - t0;

  const biomedDenseAll = rankDense(passages, biomedEmb, biomedQ, opts.dim);
  const bm25All = rankByBM25(opts.query, passages, ({ para }) => `${para.section} ${para.subsection} ${para.text}`);
  const fusionWindow = Math.max(opts.topK * 4, 60);
  const biomedHybridAll = fusePassageRanks(bm25All, biomedDenseAll, fusionWindow);

  const biomedDense = applyPerPaperCap(biomedDenseAll, opts.topK, opts.perPaper);
  const biomedHybrid = applyPerPaperCap(biomedHybridAll, opts.topK, opts.perPaper);
  const bm25 = applyPerPaperCap(bm25All, opts.topK, opts.perPaper);

  console.log(`  Query embed latency (EmbeddingGemma Biomed): ${tBiomed.toFixed(1)} ms`);
  printHits(`EmbeddingGemma Biomed Dense (${opts.dim}d)`, biomedDense, opts.topK);
  printHits(`EmbeddingGemma Biomed + BM25 Hybrid`, biomedHybrid, opts.topK);
  printHits(`BM25 Keyword Only`, bm25, Math.min(5, opts.topK));

  if (openaiEmb) {
    const t1 = performance.now();
    const [openaiQ] = await embedViaOpenAI([opts.query], 1);
    const tOpenai = performance.now() - t1;
    const openaiDenseAll = rankDense(passages, openaiEmb, openaiQ);
    const openaiHybridAll = fusePassageRanks(bm25All, openaiDenseAll, fusionWindow);
    const openaiDense = applyPerPaperCap(openaiDenseAll, opts.topK, opts.perPaper);
    const openaiHybrid = applyPerPaperCap(openaiHybridAll, opts.topK, opts.perPaper);
    console.log(`\n  Query embed latency (OpenAI ${MODELS.embed}): ${tOpenai.toFixed(1)} ms`);
    printHits(`OpenAI ${MODELS.embed} Dense (1536d)`, openaiDense, opts.topK);
    printHits(`OpenAI ${MODELS.embed} + BM25 Hybrid`, openaiHybrid, Math.min(5, opts.topK));
    console.log(`\n  Top-${opts.topK} overlap (Biomed Dense vs OpenAI Dense): ${overlapAtK(biomedDense, openaiDense, opts.topK)}/${opts.topK}`);
  }
}

async function runBenchmark(
  opts: CliOptions,
  papers: LoadedPaper[],
  passages: PassageItem[],
  biomedEmb: number[][][],
  openaiEmb: number[][][] | null,
  timing: { biomedIndexMs: number; biomedCached: number; openaiIndexMs: number; openaiCached: number },
) {
  const lines: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const outPath = opts.reportPath || path.join(PATHS.outputDir, `${today}_EmbeddingGemma_Biomed_MSC_RAG検証.md`);

  lines.push(`# EmbeddingGemma for Biomedicine × MSC-OXT コーパス RAG 検索検証`);
  lines.push("");
  lines.push(`- 検証日: ${today}`);
  lines.push(`- 対象フォルダ: \`${opts.folder}\`（サブフォルダ${opts.subfolders ? "含む" : "含まない"}）`);
  lines.push(`- 対象規模: **${papers.length} 論文 / ${passages.length} 段落**（本文・図キャプション・表のみ、Abstract・参考文献除外 — 本リポジトリの \`paragraphsOf()\` と同一条件）`);
  lines.push(`- 検証モデル: \`ggml-org/embeddinggemma-biomed-GGUF\` (\`embeddinggemma-biomed-Q8_0.gguf\`, 310 MB, 768次元, \`llama.cpp b13559\` ローカル推論)`);
  lines.push(`- 入力プロンプト（Google HAI-DEF 公式仕様）:`);
  lines.push(`  - 文書: \`title: {論文タイトル} | text: {段落本文}\``);
  lines.push(`  - クエリ: \`task: question answering | query: {質問}\` または \`task: search result | query: {検索語}\``);
  if (openaiEmb) {
    lines.push(`- 比較ベースライン: OpenAI \`${MODELS.embed}\` (1536次元) および本リポジトリの Okapi BM25 / RRF ハイブリッド (\`fusePassageRanks\`)`);
  } else {
    lines.push(`- 比較ベースライン: 本リポジトリの Okapi BM25 / RRF ハイブリッド (\`fusePassageRanks\`)`);
  }
  lines.push(`- 検索設定: Top-K = ${opts.topK}, 1論文あたり上限 (\`perPaper\`) = ${opts.perPaper}`);
  lines.push("");
  lines.push(`## 1. インデックス作成（埋め込み生成）パフォーマンス`);
  lines.push("");
  lines.push(`| モデル | 実行場所 | 次元数 | キャッシュ済み論文 | 新規計算時間 | 1段落あたり目安 |`);
  lines.push(`|---|---|---:|---:|---:|---:|`);
  const biomedNewParas = papers.reduce((s, p, idx) => s + (idx >= 0 ? p.paragraphs.length : 0), 0);
  const biomedRate = timing.biomedCached < papers.length && timing.biomedIndexMs > 0
    ? `${(timing.biomedIndexMs / Math.max(1, passages.length)).toFixed(1)} ms`
    : "キャッシュ利用";
  lines.push(`| **EmbeddingGemma Biomed (Q8_0)** | ローカル (\`llama-server\`) | 768 (Matryoshka可) | ${timing.biomedCached}/${papers.length} | ${(timing.biomedIndexMs / 1000).toFixed(2)} s | ${biomedRate} |`);
  if (openaiEmb) {
    const openaiRate = timing.openaiCached < papers.length && timing.openaiIndexMs > 0
      ? `${(timing.openaiIndexMs / Math.max(1, passages.length)).toFixed(1)} ms`
      : "キャッシュ利用";
    lines.push(`| **OpenAI \`${MODELS.embed}\`** | クラウド API | 1536 | ${timing.openaiCached}/${papers.length} | ${(timing.openaiIndexMs / 1000).toFixed(2)} s | ${openaiRate} |`);
  }
  lines.push("");

  lines.push(`## 2. クエリ別 比較サマリ`);
  lines.push("");

  const summaryRows: string[] = [];
  const detailSections: string[] = [];
  const q2EnTop: { biomed?: Ranked<PassageItem>[]; openai?: Ranked<PassageItem>[] } = {};

  for (const bq of MSC_BENCHMARK_QUERIES) {
    console.log(`\nRunning ${bq.id}: ${bq.query}`);
    const t0 = performance.now();
    const [biomedQ] = await embedViaLlamaServer(opts.llamaUrl, [formatBiomedQuery(bq.query, bq.promptMode)], 1);
    const biomedLat = performance.now() - t0;

    const biomed768All = rankDense(passages, biomedEmb, biomedQ, 768);
    const biomed256All = rankDense(passages, biomedEmb, biomedQ, 256);
    const bm25All = rankByBM25(bq.query, passages, ({ para }) => `${para.section} ${para.subsection} ${para.text}`);
    const fusionWindow = Math.max(opts.topK * 4, 60);
    const biomedHybridAll = fusePassageRanks(bm25All, biomed768All, fusionWindow);

    const biomed768 = applyPerPaperCap(biomed768All, opts.topK, opts.perPaper);
    const biomed256 = applyPerPaperCap(biomed256All, opts.topK, opts.perPaper);
    const biomedHybrid = applyPerPaperCap(biomedHybridAll, opts.topK, opts.perPaper);
    const bm25 = applyPerPaperCap(bm25All, opts.topK, opts.perPaper);

    let openaiDense: Ranked<PassageItem>[] | null = null;
    let openaiHybrid: Ranked<PassageItem>[] | null = null;
    let openaiLat = 0;

    if (openaiEmb) {
      const t1 = performance.now();
      const [openaiQ] = await embedViaOpenAI([bq.query], 1);
      openaiLat = performance.now() - t1;
      const openaiAll = rankDense(passages, openaiEmb, openaiQ);
      openaiDense = applyPerPaperCap(openaiAll, opts.topK, opts.perPaper);
      openaiHybrid = applyPerPaperCap(fusePassageRanks(bm25All, openaiAll, fusionWindow), opts.topK, opts.perPaper);
    }

    if (bq.id === "Q2-EN") {
      q2EnTop.biomed = biomed768;
      q2EnTop.openai = openaiDense ?? undefined;
    }

    const m256Overlap = overlapAtK(biomed768, biomed256, opts.topK);
    const vsOpenai = openaiDense ? `${overlapAtK(biomed768, openaiDense, opts.topK)}/${opts.topK}` : "—";
    const top1Biomed = biomed768[0] ? `${biomed768[0].item.paper.label} (${biomed768[0].score.toFixed(3)})` : "—";
    const top1Openai = openaiDense?.[0] ? `${openaiDense[0].item.paper.label} (${openaiDense[0].score.toFixed(3)})` : "—";
    const top1Bm25 = bm25[0] ? `${bm25[0].item.paper.label} (${bm25[0].score.toFixed(2)})` : "ヒットなし";

    summaryRows.push(
      `| **${bq.id}** | ${bq.category} | ${top1Biomed} | ${top1Openai} | ${top1Bm25} | ${vsOpenai} | ${m256Overlap}/${opts.topK} | ${biomedLat.toFixed(0)} ms${openaiEmb ? ` / ${openaiLat.toFixed(0)} ms` : ""} |`,
    );

    // 詳細セクション
    const sec: string[] = [];
    sec.push(`### ${bq.id}: ${bq.query}`);
    sec.push("");
    sec.push(`- 種別: ${bq.category} (\`prompt=${bq.promptMode}\`)`);
    sec.push(`- 検証観点: ${bq.note}`);
    if (bq.id === "Q2-JA" && q2EnTop.biomed) {
      const jaVsEnBiomed = overlapAtK(q2EnTop.biomed, biomed768, opts.topK);
      const jaVsEnOpenai = q2EnTop.openai && openaiDense ? overlapAtK(q2EnTop.openai, openaiDense, opts.topK) : null;
      sec.push(
        `- **クロスリンガル一致率（Q2-JA vs Q2-EN の Top-${opts.topK} 段落重複）**: EmbeddingGemma Biomed = **${jaVsEnBiomed}/${opts.topK}**` +
        (jaVsEnOpenai !== null ? ` / OpenAI \`${MODELS.embed}\` = **${jaVsEnOpenai}/${opts.topK}**` : ""),
      );
    }
    sec.push("");

    const formatTopTable = (label: string, list: Ranked<PassageItem>[], limit = 5) => {
      sec.push(`#### ${label}`);
      if (!list.length) {
        sec.push(`*ヒットなし*`);
        sec.push("");
        return;
      }
      sec.push(`| # | 論文 | 節 | Score | 抜粋 |`);
      sec.push(`|---:|---|---|---:|---|`);
      list.slice(0, limit).forEach((h, i) => {
        const sText = snippet(h.item.para.text, 150).replace(/\|/g, "\\|");
        const sPath = sectionPath(h.item.para).replace(/\|/g, "\\|");
        sec.push(`| ${i + 1} | ${h.item.paper.label} | ${sPath} | ${h.score.toFixed(4)} | ${sText} |`);
      });
      sec.push("");
    };

    formatTopTable("EmbeddingGemma Biomed Dense (768d)", biomed768, 5);
    if (openaiDense) {
      formatTopTable(`OpenAI ${MODELS.embed} Dense (1536d)`, openaiDense, 5);
    }
    formatTopTable("EmbeddingGemma Biomed + BM25 Hybrid (RRF)", biomedHybrid, 5);
    if (openaiHybrid) {
      formatTopTable(`OpenAI ${MODELS.embed} + BM25 Hybrid (RRF)`, openaiHybrid, 5);
    }
    detailSections.push(sec.join("\n"));

    // コンソール要約
    printHits(`${bq.id} Biomed 768d`, biomed768, 3);
    if (openaiDense) printHits(`${bq.id} OpenAI small`, openaiDense, 3);
  }

  lines.push(`| ID | カテゴリ | Biomed 1位 | OpenAI 1位 | BM25 1位 | Top-${opts.topK} 重複 (Biomed vs OpenAI) | Matryoshka 256d 維持率 | クエリ遅延 (Biomed / OpenAI) |`);
  lines.push(`|---|---|---|---|---|---:|---:|---:|`);
  lines.push(...summaryRows);
  lines.push("");
  lines.push(`## 3. クエリ別 上位ヒット詳細`);
  lines.push("");
  lines.push(...detailSections);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join("\n"), "utf-8");
  console.log(`\nSaved benchmark report to: ${outPath}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`Loading corpus folder: "${opts.folder}" (subfolders=${opts.subfolders})...`);
  const papers = loadFolderCorpus(opts.folder, opts.subfolders);
  const passages: PassageItem[] = [];
  papers.forEach((paper, pIdx) => {
    paper.paragraphs.forEach((para, paraIdx) => {
      passages.push({ pIdx, paraIdx, paper, para });
    });
  });
  console.log(`Loaded ${papers.length} papers, ${passages.length} paragraphs.`);

  // llama-server 疎通確認
  const ping = await embedViaLlamaServer(opts.llamaUrl, ["task: search result | query: ping"], 1);
  console.log(`llama-server connected (${opts.llamaUrl}) — vector dim: ${ping[0].length}`);

  // EmbeddingGemma Biomed 埋め込み
  const tBiomed0 = performance.now();
  const biomedEmb: number[][][] = [];
  let biomedCached = 0;
  for (let i = 0; i < papers.length; i++) {
    const p = papers[i];
    const { embeddings, cached } = await getBiomedEmbeddingsForPaper(opts.llamaUrl, p);
    if (cached) biomedCached++;
    biomedEmb.push(embeddings);
    if (!cached && ((i + 1) % 5 === 0 || i === papers.length - 1)) {
      const elapsed = ((performance.now() - tBiomed0) / 1000).toFixed(1);
      console.log(`  [Biomed] ${i + 1}/${papers.length} papers (${p.label}: ${p.paragraphs.length} paras) — ${elapsed}s`);
    }
  }
  const biomedIndexMs = performance.now() - tBiomed0;
  console.log(`Biomed embeddings ready: ${biomedCached}/${papers.length} from cache, total ${(biomedIndexMs / 1000).toFixed(2)}s`);

  // OpenAI 比較（任意）
  let openaiEmb: number[][][] | null = null;
  let openaiIndexMs = 0;
  let openaiCached = 0;
  if (opts.compareOpenai) {
    if (!process.env.OPENAI_API_KEY) {
      console.warn("OPENAI_API_KEY is not set; skipping OpenAI comparison.");
    } else {
      const tO0 = performance.now();
      openaiEmb = [];
      for (let i = 0; i < papers.length; i++) {
        const p = papers[i];
        const { embeddings, cached } = await getOpenAIEmbeddingsForPaper(p);
        if (cached) openaiCached++;
        openaiEmb.push(embeddings);
      }
      openaiIndexMs = performance.now() - tO0;
      console.log(`OpenAI (${MODELS.embed}) embeddings ready: ${openaiCached}/${papers.length} from cache, total ${(openaiIndexMs / 1000).toFixed(2)}s`);
    }
  }

  if (opts.benchmark) {
    await runBenchmark(opts, papers, passages, biomedEmb, openaiEmb, {
      biomedIndexMs,
      biomedCached,
      openaiIndexMs,
      openaiCached,
    });
  } else {
    await runSingleQuery(opts, passages, biomedEmb, openaiEmb);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
