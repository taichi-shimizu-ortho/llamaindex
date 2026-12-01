// 原稿（Word から取り込んだ manuscript）が出版されたら、出版版へ移す。
//
//   npm run publish-manuscript -- <原稿の id> <出版版の正本 id か DOI> [--key Murata2027] [--dry-run]
//
// 前提：出版版を article-ingest で取り込んでおく（MHTML なら import-mhtml、JATS なら build）。
// やること：
//   1. article-ingest の publishManuscript で、原稿の id と別名を出版版の aliases に移し、原稿を published にする。
//      原稿の JSON は消さない（一覧からは外れる）。
//   2. llamaindex での id が変わる（--key を渡した）なら、library.json のフォルダ割り当てと Zotero の対応を付け替える。
//   3. 出版版を PubMed で分類する（まだ PubMed に無ければ articleType は null のまま、次の起動で再確認しない点に注意）。
// --dry-run なら何も書かず、計画だけを出す。
import { publishManuscript } from "article-ingest/manuscript";
import { resolveArticleId as resolveCanonicalId } from "article-ingest";
import { classifyArticle } from "../src/server/articleClassifier.js";
import { renameDocument } from "../src/server/library.js";

const args = process.argv.slice(2);
const take = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const dryRun = args.includes("--dry-run");
if (dryRun) args.splice(args.indexOf("--dry-run"), 1);
const key = take("--key");
const [manuscript, publishedArg] = args;
if (!manuscript || !publishedArg) {
  console.error("Usage: npm run publish-manuscript -- <manuscript id> <published id|DOI> [--key <citation key>] [--dry-run]");
  process.exit(1);
}

// DOI でも渡せるようにする（10.1177/xxx → 10-1177-xxx）
const published = /^10\.\d+\//.test(publishedArg)
  ? publishedArg.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
  : publishedArg;

try {
  if (!resolveCanonicalId(published)) {
    throw new Error(`Published article not found in article-ingest: ${publishedArg}. Import it first (npm run import-mhtml / build in article-ingest).`);
  }
  const plan = publishManuscript(manuscript, published, { key, dryRun });
  const moved = renameDocument(plan.previousPrimary, plan.nextPrimary, !dryRun);
  console.log(JSON.stringify({ ...plan, libraryMoved: moved }, null, 2));
  if (dryRun) {
    console.log("(dry run: nothing written)");
  } else {
    const set = await classifyArticle(plan.nextPrimary);
    console.log(`[classify] ${plan.nextPrimary}: ${set.articleType ?? "not in PubMed yet"}${set.pmid ? ` (PMID ${set.pmid})` : ""}`);
  }
} catch (e) {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
}
