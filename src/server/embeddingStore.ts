// 埋め込みベクトルのディスクキャッシュ + コサイン類似度検索の共通処理。
// OpenAI (text-embedding-3-small) とローカル EmbeddingGemma for Biomedicine (llama-server) を
// 環境変数 EMBED_PROVIDER で切り替えられる。キャッシュはプロバイダ別の名前空間に分けて保存するため、
// 論文を随時追加しても未計算の論文だけ差分埋め込みでき、OpenAI に戻すときも再計算不要。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { OpenAIEmbedding } from "@llamaindex/openai";
import {
  MODELS,
  PATHS,
  resolveEmbeddingGemmaUrl,
  resolveEmbedProvider,
  type EmbedProvider,
} from "./config.js";

export type EmbedQueryTask = "qa" | "search";

export interface ActiveEmbeddingInfo {
  provider: EmbedProvider;
  model: string;
  label: string;
  namespace: string;
  url?: string;
}

const BIOMED_NAMESPACE = "corpus-embeddinggemma-biomed";
const OPENAI_NAMESPACE = "corpus";

export function activeEmbeddingInfo(provider = resolveEmbedProvider()): ActiveEmbeddingInfo {
  if (provider === "embeddinggemma") {
    return {
      provider: "embeddinggemma",
      model: MODELS.embedBiomed,
      label: "EmbeddingGemma Biomed",
      namespace: BIOMED_NAMESPACE,
      url: resolveEmbeddingGemmaUrl(),
    };
  }
  return {
    provider: "openai",
    model: MODELS.embed,
    label: `OpenAI ${MODELS.embed}`,
    namespace: OPENAI_NAMESPACE,
  };
}

const embeddingModels = new Map<string, OpenAIEmbedding>();
export function embedModel(model = MODELS.embed): OpenAIEmbedding {
  let instance = embeddingModels.get(model);
  if (!instance) {
    instance = new OpenAIEmbedding({ model });
    embeddingModels.set(model, instance);
  }
  return instance;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// EmbeddingGemma for Biomedicine 公式プロンプト形式（非対称: 文書とクエリでプレフィックスを分ける）
export function formatBiomedDocument(title: string, text: string): string {
  const cleanTitle = (title || "none").replace(/\s+/g, " ").trim() || "none";
  return `title: ${cleanTitle} | text: ${text}`;
}

export function formatBiomedQuery(query: string, task: EmbedQueryTask = "qa"): string {
  const prefix = task === "search" ? "search result" : "question answering";
  return `task: ${prefix} | query: ${query}`;
}

function cacheFilePath(namespace: string, id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(PATHS.embeddingCacheDir, namespace, `${safe}.json`);
}

// モデル名 + 全テキストからシグネチャを作る。
// テキストが1つでも変われば（=分割設定や本文が変われば）自動的にキャッシュ無効化。
export function signatureOf(texts: string[], model = MODELS.embed): string {
  const h = crypto.createHash("sha256");
  h.update(model);
  for (const text of texts) {
    h.update("\n\u0000");
    h.update(text);
  }
  return h.digest("hex");
}

function loadCache(namespace: string, id: string, model: string, signature: string): number[][] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFilePath(namespace, id), "utf-8"));
    if (raw?.model === model && raw?.signature === signature && Array.isArray(raw.embeddings)) {
      return raw.embeddings as number[][];
    }
  } catch {
    /* キャッシュ無し・破損時は再構築 */
  }
  return null;
}

// Dropbox 同期中に壊れた JSON が見えないよう、一時ファイル経由で原子的に保存する。
function saveCache(namespace: string, id: string, model: string, signature: string, embeddings: number[][]): void {
  const file = cacheFilePath(namespace, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ model, signature, embeddings }));
  fs.renameSync(tmp, file);
}

// llama-server の /v1/embeddings を文字数予算付きでバッチ呼び出し（-ub 4096 を超えないよう制御）。
export async function embedViaGemmaServer(
  inputs: string[],
  options: { url?: string; maxBatchItems?: number; maxBatchChars?: number } = {},
): Promise<number[][]> {
  const url = options.url ?? resolveEmbeddingGemmaUrl();
  const maxBatchItems = options.maxBatchItems ?? 16;
  const maxBatchChars = options.maxBatchChars ?? 6000;

  const batches: string[][] = [];
  let cur: string[] = [];
  let curChars = 0;
  for (const raw of inputs) {
    // 1段落が極端に長い表などの場合は安全のため 10,000 文字で丸める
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
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: batch }),
      });
    } catch (e) {
      throw new Error(
        `EmbeddingGemma server is unreachable at ${url}. Start it with "npm run embed:server" (or set EMBED_PROVIDER=openai in .env).`,
        { cause: e },
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`EmbeddingGemma server HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
    if (!Array.isArray(json?.data) || json.data.length !== batch.length) {
      throw new Error(`EmbeddingGemma server returned ${json?.data?.length ?? 0} vectors for ${batch.length} inputs`);
    }
    const sorted = [...json.data].sort((a, b) => a.index - b.index);
    for (const item of sorted) {
      out.push(item.embedding.map((v) => Number(v.toFixed(6))));
    }
  }
  return out;
}

// --- 既存 API（OpenAI / 明示的な namespace 指定用、後方互換） ---

// 保存済みの埋め込みだけを返す（API は呼ばない）。texts が保存時と違えば null。
export function cachedEmbeddings(namespace: string, id: string, texts: string[], model = MODELS.embed): number[][] | null {
  const cached = loadCache(namespace, id, model, signatureOf(texts, model));
  return cached && cached.length === texts.length ? cached : null;
}

// テキスト配列に対応する埋め込みを返す。キャッシュがあれば再埋め込みせず読み込む。
export async function getEmbeddings(
  namespace: string,
  id: string,
  texts: string[],
): Promise<number[][]> {
  const signature = signatureOf(texts, MODELS.embed);
  const cached = loadCache(namespace, id, MODELS.embed, signature);
  if (cached && cached.length === texts.length) return cached;

  const embeddings = (await embedModel().getTextEmbeddingsBatch(texts)).map((vec) =>
    // 精度は検索順位に十分な範囲で丸め、キャッシュサイズを抑える。
    vec.map((v) => Number(v.toFixed(6))),
  );
  saveCache(namespace, id, MODELS.embed, signature, embeddings);
  return embeddings;
}

// --- プロバイダ対応の corpus RAG 用 API（EmbeddingGemma Biomed / OpenAI 切替） ---

function corpusInputs(title: string, texts: string[], provider: EmbedProvider): string[] {
  return provider === "embeddinggemma"
    ? texts.map((text) => formatBiomedDocument(title, text))
    : texts;
}

export function cachedCorpusEmbeddings(
  id: string,
  title: string,
  texts: string[],
  provider = resolveEmbedProvider(),
): number[][] | null {
  const info = activeEmbeddingInfo(provider);
  const inputs = corpusInputs(title, texts, provider);
  return cachedEmbeddings(info.namespace, id, inputs, info.model);
}

export async function getCorpusEmbeddings(
  id: string,
  title: string,
  texts: string[],
  provider = resolveEmbedProvider(),
): Promise<number[][]> {
  const info = activeEmbeddingInfo(provider);
  const inputs = corpusInputs(title, texts, provider);
  const signature = signatureOf(inputs, info.model);
  const cached = loadCache(info.namespace, id, info.model, signature);
  if (cached && cached.length === texts.length) return cached;

  const embeddings = provider === "embeddinggemma"
    ? await embedViaGemmaServer(inputs, { url: info.url })
    : (await embedModel(info.model).getTextEmbeddingsBatch(inputs)).map((vec) =>
      vec.map((v) => Number(v.toFixed(6))),
    );

  saveCache(info.namespace, id, info.model, signature, embeddings);
  return embeddings;
}

export async function embedCorpusQuery(
  query: string,
  task: EmbedQueryTask = "qa",
  provider = resolveEmbedProvider(),
): Promise<number[]> {
  const info = activeEmbeddingInfo(provider);
  if (provider === "embeddinggemma") {
    const [vec] = await embedViaGemmaServer([formatBiomedQuery(query, task)], { url: info.url, maxBatchItems: 1 });
    return vec;
  }
  return embedModel(info.model).getTextEmbedding(query);
}
