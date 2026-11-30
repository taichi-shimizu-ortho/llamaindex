// PDF例外取り込み。ページ座標を目視確認したprofileを使い、Zotero原本は保持する。
//
//   npm run ingest:pdf -- --profile <layout.json> --folder <folder> [--dry-run] [--replace] <file.pdf>
//
// 書き込み先は article-ingest の正本（<DATA_HOME>/articles/）。2026-12-01 に article_sets/ から切り替えた
// （旧 article_sets の PDF 由来 20 本を正本へ移したのと同じ経路）。article_sets/ に書くと、同じ論文の正本が
// 優先されて取り込み直しが一覧に出ないため。
//   1. convert-local-pdf.py で本文・文献の JSON（旧 ArticleSet 形式）を作る
//   2. base64 で埋め込まれた図の画像を、ファイル（<引用キー>_fig<N>.png）に取り出す
//   3. article-ingest の import-json（最小限の JATS を <DATA_HOME>/raw/ に置く）→ build で正本を作る
//   4. 図の画像を <DATA_HOME>/figures/<正本id>/ に置き、引用キーを aliases の先頭に入れ、profile の分類を移す
//   5. 元の PDF を <データ>/pdf/<引用キー>.pdf に保管し、フォルダに割り当てる
// DOI の無い論文は、引用キーがそのまま正本の id になる。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildXmlFile } from "article-ingest/build";
import { slugFromDoi } from "article-ingest/parseJats";
import { dirFor } from "article-ingest/paths";
import type { Article } from "article-ingest/types";
import { PATHS } from "../src/server/config.js";
import { readLibrary, writeLibrary } from "../src/server/library.js";
import { classifyArticle } from "../src/server/articleClassifier.js";
import {
  aliasOwner,
  articleIngestDir,
  doiKey,
  findCanonicalByDoi,
  setCitationKey,
  transferClassification,
  updateCorpus,
  writeArticle,
  type CanonicalFile,
} from "./lib/article-ingest.js";

const USAGE = "npm run ingest:pdf -- --profile <layout.json> --folder <folder name> [--dry-run] [--replace] <file.pdf>";
const args = process.argv.slice(2);
let profile = "", folderName = "", input = "", dryRun = false, replace = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--profile" || arg === "--folder") {
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
    if (arg === "--profile") profile = path.resolve(value);
    else folderName = value;
  } else if (arg === "--dry-run") dryRun = true;
  else if (arg === "--replace") replace = true;
  else if (arg === "--help") { console.log(USAGE); process.exit(0); }
  else if (arg.startsWith("--") || input) throw new Error(USAGE);
  else input = path.resolve(arg);
}
if (!input || !profile || !folderName) throw new Error(USAGE);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const python = process.env.PDF_PYTHON || path.join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));

interface PdfSection { title: string; type: string; paragraphs: string[]; content?: string }
interface PdfArticle {
  id: string;
  doi?: string;
  pmid?: string;
  articleType?: "original" | "review" | "manuscript" | null;
  articleTypeSource?: "pubmed" | "manual";
  sections: PdfSection[];
  chunkCount: number;
  pdfExtraction?: { warnings?: string[] };
}

const hash = (p: string) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");

// 図の擬似節にある [Image URL: data:image/png;base64,…] を取り出し、[Image URL: <ファイル名>] に置き換える。
// import-json は <graphic> にファイル名だけを入れるので、build のあとで同じ名前の画像を figures/ に置く。
const DATA_URI = /\[Image URL:\s*data:image\/([a-z+]+);base64,([A-Za-z0-9+/=\s]+)\]/g;
function extractFigures(article: PdfArticle): { sections: PdfSection[]; images: Map<string, Buffer> } {
  const images = new Map<string, Buffer>();
  const stem = article.id.replace(/[^A-Za-z0-9._-]/g, "_");
  let n = 0;
  const swap = (text: string) =>
    text.replace(DATA_URI, (_m, mime: string, b64: string) => {
      const name = `${stem}_fig${++n}.${mime === "jpeg" ? "jpg" : mime.split("+")[0]}`;
      images.set(name, Buffer.from(b64.replace(/\s+/g, ""), "base64"));
      return `[Image URL: ${name}]`;
    });
  const sections = article.sections.map((s) => {
    if (s.type !== "figure") return s;
    const paragraphs = s.paragraphs.map(swap);
    return { ...s, paragraphs, content: paragraphs.join("\n\n") };
  });
  return { sections, images };
}

// 同じ論文の正本（DOI で、DOI が無ければ引用キーの id で）。
function existingCanonical(doi: string, slug: string): CanonicalFile | null {
  if (doi) return findCanonicalByDoi(doi);
  const file = path.join(dirFor("articles"), `${slug}.json`);
  if (!fs.existsSync(file)) return null;
  const article = JSON.parse(fs.readFileSync(file, "utf8")) as Article;
  if (doiKey(article.meta?.doi)) throw new Error(`ID collision at ${file} (it has DOI ${article.meta.doi})`);
  return { id: article.id, file, article };
}

function importJson(inputs: string[], options: { dryRun: boolean; force: boolean }): string {
  const cli = [...inputs, ...(options.dryRun ? ["--dry-run"] : []), ...(options.force ? ["--force"] : [])];
  const result = spawnSync(process.execPath, ["--import", "tsx", path.join(articleIngestDir(), "src", "tools", "importArticleJson.ts"), ...cli], {
    cwd: articleIngestDir(),
    encoding: "utf-8",
    env: process.env,
  });
  if (result.status !== 0) {
    const last = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().split("\n").filter(Boolean).pop();
    throw new Error(`import-json: ${(last ?? `exit ${result.status}`).replace(/^Failed: /, "")}`);
  }
  return result.stdout ?? "";
}

async function main() {
  const library = readLibrary();
  const folders = library.folders.filter(f => f.name === folderName || f.id === folderName);
  if (folders.length !== 1) throw new Error("Folder missing or ambiguous; specify an existing folder ID");
  const folder = folders[0];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "llamaindex-pdf-"));
  try {
    // Windows のコンソール（cp932）では ™ などを print できずに落ちるので、出力を UTF-8 にする
    const result = spawnSync(python, [path.join(root, "scripts", "convert-local-pdf.py"), input, "--profile", profile, "--output-dir", stage], {
      stdio: "inherit",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`PDF conversion failed (${result.status})`);
    const article = JSON.parse(fs.readFileSync(path.join(stage, "article.json"), "utf8")) as PdfArticle;
    const reference = JSON.parse(fs.readFileSync(path.join(stage, "reference.json"), "utf8")) as { records?: unknown[] };
    const id = article.id;
    if (!/^[A-Za-z0-9_.-]+$/.test(id) || [".", ".."].includes(id)) throw new Error("Invalid ID");
    const doi = doiKey(article.doi);
    const slug = doi ? slugFromDoi(article.doi, id) : id;

    // 既にある論文を守る: 同じ論文が別の引用キーで入っていれば止め、同じキーなら --replace のときだけ作り直す。
    const existing = existingCanonical(doi, slug);
    const owner = aliasOwner(id);
    if (owner && owner !== existing?.id) throw new Error(`${id} is already the citation key of another canonical article (${owner})`);
    if (existing) {
      const key = existing.article.aliases?.[0];
      if (key && key.toLowerCase() !== id.toLowerCase()) throw new Error(`DOI already imported as ${key} (canonical ${existing.id})`);
      if (!replace) throw new Error(`${id} already exists as canonical ${existing.id}; review before using --replace`);
    }
    if (fs.existsSync(path.join(PATHS.articleOutputDir, `${id}.json`))) {
      console.warn(`  ⚠ article_sets/${id}.json still exists; the app reads the canonical article instead`);
    }
    const pdfPath = path.join(PATHS.pdfDir, `${id}.pdf`);
    if (fs.existsSync(pdfPath) && hash(pdfPath) !== hash(input)) throw new Error("A different source PDF already exists; preserve it before importing");

    const { sections, images } = extractFigures(article);
    const bodyJson = path.join(stage, "import-article.json");
    fs.writeFileSync(bodyJson, JSON.stringify({ ...article, sections }, null, 2), "utf8");
    const inputs = [bodyJson, ...(reference.records?.length ? [path.join(stage, "reference.json")] : [])];
    for (const warning of article.pdfExtraction?.warnings ?? []) console.log(`  ⚠ ${warning}`);
    const plan = {
      dryRun, id, canonical: existing?.id ?? slug, action: existing ? "rebuild" : "create", folder: folder.name,
      paragraphs: article.chunkCount, references: reference.records?.length ?? 0, figureImages: images.size,
    };
    console.log(JSON.stringify(plan));
    if (dryRun) {
      const counts = importJson(inputs, { dryRun: true, force: false }).split("\n").find((l) => /段落|セクション/.test(l));
      if (counts) console.log(`  import-json: ${counts.trim()}`);
      return;
    }

    // 3. import-json → build
    importJson(inputs, { dryRun: false, force: replace });
    const xml = path.join(dirFor("raw"), `${slug}.xml`);
    if (!fs.existsSync(xml)) throw new Error(`import-json did not write ${path.basename(xml)}`);
    const row = buildXmlFile(xml, { force: true });
    if (row.status === "error" || !row.id) throw new Error(`build: ${row.message ?? row.status}`);
    const canonicalId = row.id;
    if (existing && existing.id !== canonicalId) throw new Error(`build wrote ${canonicalId}, expected ${existing.id}`);

    // 4. 引用キー・図の画像・分類
    const canonical = setCitationKey(canonicalId, id);
    const built = canonical.article;
    let attached = 0;
    for (const figure of built.figures) {
      const name = figure.graphics.map((g) => path.basename(g)).find((g) => images.has(g));
      if (!name) continue;
      const dir = path.join(dirFor("figures"), canonicalId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), images.get(name)!);
      figure.files = [name];
      attached++;
    }
    if (attached < images.size) console.warn(`  ⚠ ${images.size - attached} of ${images.size} figure images did not match a figure`);
    const classified = transferClassification(built, article);
    if (article.pmid && !built.meta.pmid) built.meta.pmid = article.pmid;
    writeArticle(canonical.file, built);

    // 5. 元の PDF とフォルダ
    fs.mkdirSync(PATHS.pdfDir, { recursive: true });
    if (!fs.existsSync(pdfPath)) fs.copyFileSync(input, pdfPath, fs.constants.COPYFILE_EXCL);
    // Read again so folder changes during conversion are retained.
    const next = readLibrary();
    if (!next.folders.some(f => f.id === folder.id)) throw new Error("Target folder was removed during conversion");
    next.assignments[id] = folder.id;
    writeLibrary(next);
    updateCorpus();

    let type = built.classification?.articleType ?? "";
    if (!classified) {
      try {
        type = (await classifyArticle(id)).articleType ?? "not in PubMed";
      } catch (e: any) {
        type = `classification failed (${String(e?.message ?? e)}; retried on next server start)`;
      }
    }
    console.log(
      `Imported ${id} into ${folder.name} as canonical ${canonicalId} — ${built.sections.length} sections, ` +
        `${built.figures.length} figures (${attached} images), ${built.tables.length} tables, ${built.references.length} references, ${type}; original PDF retained.`,
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
