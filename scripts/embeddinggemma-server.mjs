// EmbeddingGemma for Biomedicine (GGUF) 用のローカル llama-server 起動スクリプト。
//   npm run embed:server
//
// 環境変数で上書き可能:
//   LLAMA_SERVER_BIN       llama-server 実行ファイルのパス（既定: tmp/embeddinggemma-biomed/bin/llama-server[.exe]、無ければ PATH 上の llama-server）
//   EMBEDDINGGEMMA_MODEL   GGUF モデルのパス（既定: tmp/embeddinggemma-biomed/models/embeddinggemma-biomed-Q8_0.gguf）
//   EMBEDDINGGEMMA_URL     接続先 URL（既定: http://127.0.0.1:18089/v1/embeddings）
//   EMBEDDINGGEMMA_NGL     GPU オフロード層数（既定: 99。CPU のみにしたい場合は 0）
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import dotenv from "dotenv";

const ROOT = path.resolve(import.meta.dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

export function resolveGemmaServerPaths() {
  const urlStr = (process.env.EMBEDDINGGEMMA_URL || "http://127.0.0.1:18089/v1/embeddings").trim();
  const parsed = new URL(urlStr);
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const healthUrl = `${parsed.origin}/health`;

  const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const localBin = path.join(ROOT, "tmp", "embeddinggemma-biomed", "bin", exe);
  const bin = process.env.LLAMA_SERVER_BIN || (fs.existsSync(localBin) ? localBin : exe);
  const model =
    process.env.EMBEDDINGGEMMA_MODEL ||
    path.join(ROOT, "tmp", "embeddinggemma-biomed", "models", "embeddinggemma-biomed-Q8_0.gguf");
  const ngl = process.env.EMBEDDINGGEMMA_NGL ?? "99";

  return { host, port, healthUrl, url: urlStr, bin, model, ngl, hasLocalBin: fs.existsSync(localBin) };
}

export async function isGemmaServerHealthy(healthUrl, timeoutMs = 1500) {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export function spawnGemmaServer(cfg = resolveGemmaServerPaths()) {
  if (!fs.existsSync(cfg.model)) {
    throw new Error(
      `EmbeddingGemma model file not found: ${cfg.model}\n` +
      `Download embeddinggemma-biomed-Q8_0.gguf from https://huggingface.co/ggml-org/embeddinggemma-biomed-GGUF`,
    );
  }
  const args = [
    "-m", cfg.model,
    "--host", cfg.host,
    "--port", String(cfg.port),
    "--embeddings",
    "-c", "4096",
    "-b", "4096",
    "-ub", "4096",
    "-np", "1",
    "-ngl", String(cfg.ngl),
  ];
  return spawn(cfg.bin, args, { stdio: "inherit", env: process.env });
}

// 直接実行された場合のみサーバを起動して待機する
const isDirect = import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` ||
  path.resolve(process.argv[1] ?? "") === path.resolve(import.meta.filename);

if (isDirect) {
  const cfg = resolveGemmaServerPaths();
  if (await isGemmaServerHealthy(cfg.healthUrl)) {
    console.log(`[embed:server] already running at ${cfg.url}`);
    process.exit(0);
  }
  console.log(`[embed:server] starting ${cfg.bin} on ${cfg.host}:${cfg.port} (${path.basename(cfg.model)})`);
  const child = spawnGemmaServer(cfg);
  const stop = (sig) => {
    if (!child.killed) child.kill(sig);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  child.once("exit", (code) => process.exit(code ?? 0));
}
