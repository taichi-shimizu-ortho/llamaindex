// EmbeddingGemma for Biomedicine の増分埋め込み CLI。
// 既にキャッシュ済みの論文はスキップし、新規追加・本文更新された論文だけベクトルを作成して
// <OBSIDIAN>/50_coding/llamaindex/embeddings_cache/corpus-embeddinggemma-biomed/<id>.json に保存する。
//
// 使い方:
//   npm run embed:gemma -- --folder "MSC-OXT"             # フォルダ（子フォルダ含む）の未計算分を追加
//   npm run embed:gemma -- --folder "MSC-OXT" --dry-run   # 未計算の件数だけ確認
//   npm run embed:gemma -- --all                          # 全論文の未計算分を追加
//   npm run embed:gemma -- --ids Wu2017,Roux2020          # 指定論文のみ
import { listArticleSets, loadArticleSet, resolveArticleId } from "../src/server/articleHarvester.js";
import { paragraphsOf } from "../src/server/corpusRag.js";
import {
  activeEmbeddingInfo,
  cachedCorpusEmbeddings,
  getCorpusEmbeddings,
} from "../src/server/embeddingStore.js";
import { descendantIds, readLibrary } from "../src/server/library.js";

const USAGE =
  'Usage: npm run embed:gemma -- (--folder "<name>" | --ids a,b,c | --all) [--no-subfolders] [--dry-run]';

interface Options {
  folder: string;
  ids: string[];
  all: boolean;
  subfolders: boolean;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { folder: "", ids: [], all: false, subfolders: true, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${arg} requires a value\n${USAGE}`);
      return v;
    };
    if (arg === "--folder") opts.folder = next();
    else if (arg === "--ids") opts.ids = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--all") opts.all = true;
    else if (arg === "--no-subfolders") opts.subfolders = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}\n${USAGE}`);
  }
  if (!opts.folder && !opts.ids.length && !opts.all) throw new Error(USAGE);
  return opts;
}

function selectArticleIds(opts: Options): string[] {
  if (opts.all) return listArticleSets().map((s) => s.id).sort();
  if (opts.ids.length) return [...new Set(opts.ids.map(resolveArticleId))];
  const library = readLibrary();
  const matches = library.folders.filter((f) => f.name === opts.folder || f.id === opts.folder);
  if (matches.length !== 1) {
    throw new Error(`Folder "${opts.folder}" ${matches.length ? "is ambiguous" : "not found"}`);
  }
  const targets = opts.subfolders ? descendantIds(library, matches[0].id) : new Set([matches[0].id]);
  return listArticleSets()
    .map((s) => s.id)
    .filter((id) => {
      const folders = new Set(library.zoteroFolders?.[id] ?? []);
      const primary = library.assignments[id];
      if (primary) folders.add(primary);
      return [...folders].some((fid) => targets.has(fid));
    })
    .sort();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const info = activeEmbeddingInfo("embeddinggemma");
  const ids = selectArticleIds(opts);
  if (!ids.length) {
    console.log("No papers matched.");
    return;
  }

  let cachedPapers = 0;
  let cachedParas = 0;
  let pendingPapers = 0;
  let pendingParas = 0;
  const skipped: string[] = [];
  const pending: { id: string; label: string; title: string; texts: string[] }[] = [];

  for (const id of ids) {
    try {
      const set = loadArticleSet(id);
      const paragraphs = paragraphsOf(set);
      if (!paragraphs.length) {
        skipped.push(`${id} (no main text)`);
        continue;
      }
      const texts = paragraphs.map((p) => p.text);
      const hit = cachedCorpusEmbeddings(id, set.title, texts, "embeddinggemma");
      if (hit) {
        cachedPapers++;
        cachedParas += texts.length;
      } else {
        pendingPapers++;
        pendingParas += texts.length;
        pending.push({ id, label: set.authorYear || id, title: set.title, texts });
      }
    } catch (e) {
      skipped.push(`${id} (${String((e as Error)?.message ?? e)})`);
    }
  }

  console.log(
    `[embed:gemma] model=${info.model} namespace=${info.namespace} | ` +
    `total=${ids.length} papers | cached=${cachedPapers} (${cachedParas} paras) | ` +
    `pending=${pendingPapers} (${pendingParas} paras) | skipped=${skipped.length}`,
  );
  if (skipped.length) {
    for (const s of skipped.slice(0, 10)) console.log(`  skip: ${s}`);
    if (skipped.length > 10) console.log(`  ... and ${skipped.length - 10} more skipped`);
  }

  if (opts.dryRun || !pending.length) {
    if (opts.dryRun && pending.length) {
      console.log("Pending papers:");
      for (const p of pending) console.log(`  - ${p.label} (${p.id}): ${p.texts.length} paras`);
    }
    return;
  }

  const started = performance.now();
  let doneParas = 0;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i];
    const t0 = performance.now();
    await getCorpusEmbeddings(p.id, p.title, p.texts, "embeddinggemma");
    doneParas += p.texts.length;
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    const totalSec = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `  [${i + 1}/${pending.length}] ${p.label} (${p.texts.length} paras) — ${sec}s (cum ${doneParas}/${pendingParas} paras, ${totalSec}s)`,
    );
  }
  console.log(`[embed:gemma] done in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
}

main().catch((err) => {
  console.error(String(err?.message ?? err));
  process.exit(1);
});
