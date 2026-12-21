// パス・モデル設定
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

const ROOT = path.resolve(import.meta.dirname, "../..");
// API キー（OPENAI_API_KEY / ANTHROPIC_API_KEY）は 1Password から `op run` が環境変数で渡す
// （参照は .env.1password）。.env は秘密でないローカル設定の上書き用に残しているだけで、
// 既にある環境変数は上書きしない。
dotenv.config({ path: path.join(ROOT, ".env") });

export function resolveObsidianDir(
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.OBSIDIAN_DIR) return env.OBSIDIAN_DIR;
  const infoFiles = platform === "win32"
    ? [env.LOCALAPPDATA, env.APPDATA].filter(Boolean).map((dir) => path.join(dir!, "Dropbox", "info.json"))
    : [path.join(home, ".dropbox", "info.json")];
  const configured: string[] = [];
  for (const file of infoFiles) {
    try {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const account of [info?.personal, info?.business]) {
        if (typeof account?.path === "string" && path.isAbsolute(account.path)) {
          configured.push(path.join(account.path, "obsidian"));
        }
      }
    } catch {
      // Dropbox may not be installed or its configuration may be unreadable.
    }
  }
  const local = path.join(home, "Dropbox", "obsidian");
  const fallback = platform === "darwin" ? [local, path.join(home, "Library", "CloudStorage", "Dropbox", "obsidian")] : [local];
  return configured.find((dir) => fs.existsSync(dir)) ?? configured[0]
    ?? fallback.find((dir) => fs.existsSync(dir)) ?? local;
}

const OBSIDIAN = resolveObsidianDir();
const CODING = path.join(OBSIDIAN, "50_coding");
const BASE = path.join(CODING, "llamaindex");
// 文献データ（reference_sets / article_sets / raw_html）は llamaindex 配下に集約する。
// Dropbox同期されるObsidianルート配下に置くことで、複数端末で共有する。

// 隣のリポジトリ（pubmed-mcp）にあるジャーナル IF / Quartile リストを探す。
// git worktree（.claude/worktrees/<name>）から実行しても見つけられるよう複数階層を候補にする。
export function resolvePubmedMcpDir(
  root = ROOT,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.PUBMED_MCP_DIR) return env.PUBMED_MCP_DIR;
  const candidates = [
    path.resolve(root, "..", "pubmed-mcp"),
    path.resolve(root, "../../..", "pubmed-mcp"),
    path.join(home, "uv-envs", "pubmed-mcp"),
  ];
  return (
    candidates.find(
      (dir) =>
        fs.existsSync(path.join(dir, "orthopedic_journals_with_issn.csv")) ||
        fs.existsSync(path.join(dir, "web", "lib", "journals.ts")),
    ) ?? candidates[0]
  );
}

const PUBMED_MCP_DIR = resolvePubmedMcpDir();

export const PATHS = {
  outputDir: BASE,
  manuscriptReviewDir: process.env.MANUSCRIPT_REVIEW_DIR || BASE,
  rxfp1Articles: process.env.RXFP1_ARTICLES_JSON || process.env.MANUSCRIPT_LITERATURE_FILE || path.join(BASE, "articles_all3.json"),
  rxfp1MarkdownDir: process.env.RXFP1_MD_SOURCE_DIR || path.join(OBSIDIAN, "10_article", "RXFP1"),
  rxfp1StorageTs: process.env.RXFP1_STORAGE_ALL_DIR || path.join(BASE, "storage_all_ts"),
  rxfp1StoragePython: process.env.RXFP1_PYTHON_STORAGE_DIR || path.join(BASE, "storage_all"),
  manuscriptReader: path.join(ROOT, "scripts", "read-manuscript.py"),
  manuscriptPython: process.env.MANUSCRIPT_PYTHON || (process.platform === "win32"
    ? path.join(ROOT, ".venv", "Scripts", "python.exe") : path.join(ROOT, ".venv", "bin", "python")),
  referenceOutputDir: path.join(BASE, "reference_sets"),
  articleOutputDir: path.join(BASE, "article_sets"),
  rawHtmlDir: path.join(BASE, "raw_html"),
  // CLI 取り込み（npm run ingest）で保存した MHTML の原本。<DOI>.mhtml で置く。
  mhtmlDir: path.join(BASE, "mhtml"),
  // PDF原本の取り込み用コピー（Zotero側の原本は移動しない）。
  pdfDir: path.join(BASE, "pdf"),
  // 旧 library.json（フォルダ構成）。今は <DATA_HOME>/library.json（50_article-json と共有）を使い、
  // ここは npm run migrate:library の入力としてだけ読む。
  legacyLibraryFile: path.join(BASE, "library.json"),
  // 埋め込みベクトルのキャッシュ（再起動時の再埋め込みを避ける）。
  // Dropbox同期のBASE配下に置くことで複数端末でも再埋め込み不要。
  embeddingCacheDir: path.join(BASE, "embeddings_cache"),
  // ジャーナル IF / Quartile リスト（pubmed-mcp と共有）
  journalMetricsCsv: process.env.JOURNAL_METRICS_CSV || path.join(PUBMED_MCP_DIR, "orthopedic_journals_with_issn.csv"),
  journalMetricsTs: process.env.JOURNAL_METRICS_TS || path.join(PUBMED_MCP_DIR, "web", "lib", "journals.ts"),
};

export type EmbedProvider = "embeddinggemma" | "openai";

export const MODELS = {
  // 回答生成は Claude（ANTHROPIC_API_KEY）。翻訳は OpenAI（OPENAI_API_KEY）。
  // 埋め込みは EMBED_PROVIDER で切替可能（既定: embeddinggemma。openai に戻すときは .env に EMBED_PROVIDER=openai）。
  llm: "claude-sonnet-5-5",
  embed: "text-embedding-3-small",
  embedBiomed: process.env.EMBEDDINGGEMMA_MODEL_NAME || "embeddinggemma-biomed-Q8_0",
  rxfp1Embed: "text-embedding-3-large",
  translate: "gpt-5.6-terra",
  // 音声の速答（quickAnswer.ts）。早さ優先で回答は Haiku、音声認識は OpenAI の文字起こし。
  quickLlm: process.env.QUICK_LLM_MODEL || "claude-haiku-5-5",
  transcribe: process.env.TRANSCRIBE_MODEL || "gpt-4o-transcribe",
};

export function resolveEmbedProvider(env: NodeJS.ProcessEnv = process.env): EmbedProvider {
  const raw = (env.EMBED_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "openai") return "openai";
  if (raw === "embeddinggemma" || raw === "gemma" || raw === "biomed") return "embeddinggemma";
  return "embeddinggemma";
}

export function resolveEmbeddingGemmaUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.EMBEDDINGGEMMA_URL || "http://127.0.0.1:18089/v1/embeddings").trim();
}
