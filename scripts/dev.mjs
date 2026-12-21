import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import dotenv from "dotenv";
import { isGemmaServerHealthy, resolveGemmaServerPaths, spawnGemmaServer } from "./embeddinggemma-server.mjs";

dotenv.config({ path: path.resolve(import.meta.dirname, "../.env") });

const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const port = Number(process.env.PORT ?? 5174);
const apiUrl = `http://127.0.0.1:${port}/api/status`;
const timeoutMs = 30_000;
const retryMs = 200;

let embedServer;
let server;
let client;
let shuttingDown = false;

function isEmbeddingGemmaActive() {
  const raw = (process.env.EMBED_PROVIDER ?? "").trim().toLowerCase();
  return raw !== "openai";
}

function startNpmScript(name) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && fs.existsSync(npmCli)) {
    return spawn(process.execPath, [npmCli, "run", name], {
      stdio: "inherit",
      env: process.env,
    });
  }
  return spawn(npmCommand, ["run", name], {
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
}

function stopChild(child, signal) {
  if (child && !child.killed) child.kill(signal);
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopChild(client, signal);
  stopChild(server, signal);
  stopChild(embedServer, signal);
  setTimeout(() => process.exit(0), 1_000).unref();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureEmbeddingServer() {
  if (!isEmbeddingGemmaActive()) return;
  const cfg = resolveGemmaServerPaths();
  if (await isGemmaServerHealthy(cfg.healthUrl)) {
    console.log(`[dev] EmbeddingGemma server already ready at ${cfg.url}`);
    return;
  }
  if (!fs.existsSync(cfg.model)) {
    console.warn(`[dev] EmbeddingGemma model not found (${cfg.model}); start external llama-server or set EMBED_PROVIDER=openai.`);
    return;
  }
  console.log(`[dev] Starting local EmbeddingGemma server on ${cfg.host}:${cfg.port}...`);
  embedServer = spawnGemmaServer(cfg);
  embedServer.once("error", (error) => {
    console.warn("[dev] Could not start EmbeddingGemma server:", error.message);
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (embedServer.exitCode !== null) {
      console.warn(`[dev] EmbeddingGemma server exited early (code ${embedServer.exitCode}).`);
      return;
    }
    if (await isGemmaServerHealthy(cfg.healthUrl, 1000)) {
      console.log(`[dev] EmbeddingGemma server ready at ${cfg.url}`);
      return;
    }
    await wait(250);
  }
  console.warn(`[dev] Timed out waiting for EmbeddingGemma server at ${cfg.healthUrl}`);
}

async function waitForApi() {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";

  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`API server exited before becoming ready (exit code ${server.exitCode}).`);
    }

    try {
      const response = await fetch(apiUrl);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    await wait(retryMs);
  }

  throw new Error(`Timed out waiting for API readiness at ${apiUrl}${lastError ? `: ${lastError}` : ""}`);
}

async function main() {
  await ensureEmbeddingServer();
  server = startNpmScript("server");

  server.once("error", (error) => {
    console.error("[dev] Failed to start API server:", error);
    process.exit(1);
  });

  server.once("exit", (code, signal) => {
    if (!shuttingDown && !client) {
      console.error(`[dev] API server exited before readiness (${signal ?? `code ${code ?? 1}`}).`);
      process.exit(code ?? 1);
    }
  });

  try {
    await waitForApi();
  } catch (error) {
    console.error(`[dev] ${error instanceof Error ? error.message : String(error)}`);
    shutdown("SIGTERM");
    process.exitCode = 1;
    return;
  }

  console.log(`[dev] API is ready at ${apiUrl}; starting Vite.`);
  client = startNpmScript("dev:client");

  client.once("error", (error) => {
    console.error("[dev] Failed to start Vite:", error);
    shutdown("SIGTERM");
    process.exitCode = 1;
  });

  client.once("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(`[dev] Vite exited (${signal ?? `code ${code ?? 0}`}); stopping API server.`);
      shutdown("SIGTERM");
      process.exitCode = code ?? 0;
    }
  });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

main().catch((error) => {
  console.error("[dev]", error instanceof Error ? error.message : error);
  shutdown("SIGTERM");
  process.exitCode = 1;
});
