// 主論文の種別（Original / Review）。規則と PubMed の検索は article-ingest（article-ingest/classify）にあり、
// 正本の種別は article-ingest が取り込み時に決める。ここは、取り込み時に引けなかった正本を起動時に引き直すのと、
// article_sets/ に残る論文（未対応の出版社・PDF など）の分類だけを受け持つ。
// PubMed に無い論文（プレプリント・原稿など）は articleType を null にして、確認済みとして記録する。
// 手で種別を付けた論文（articleTypeSource: "manual"）は上書きしない。
import fs from "node:fs";
import { articleSetPath, canonicalEntryFor, listArticleSets, loadArticleSet } from "./articleHarvester.js";
import { findPubmedRecord } from "./referenceHarvester.js";
import { classifyArticle as classifyCanonical, typeFromPublicationTypes } from "article-ingest/classify";

export async function classifyArticle(id: string) {
  const set = loadArticleSet(id);
  if (set.articleTypeSource === "manual") return set;
  const canonical = canonicalEntryFor(set.id);
  if (canonical) {
    await classifyCanonical(canonical.article);
    return loadArticleSet(id);
  }
  const record = await findPubmedRecord(set.doi, set.title);
  set.pmid = record?.pmid ?? "";
  set.publicationTypes = record?.publicationTypes ?? [];
  set.articleType = record ? typeFromPublicationTypes(record.publicationTypes ?? []) : null;
  set.articleTypeSource = "pubmed";
  set.pubmedCheckedAt = new Date().toISOString();
  fs.writeFileSync(articleSetPath(set.id), JSON.stringify(set, null, 2), "utf-8");
  return set;
}

// 通信エラーの論文は確認済みにせず、次の起動で再試行する。
export async function classifyUncheckedArticles(): Promise<void> {
  const unchecked = listArticleSets().filter((summary) => {
    const set = loadArticleSet(summary.id);
    return !set.pubmedCheckedAt && set.articleTypeSource !== "manual" && !set.extractionSource?.startsWith("rxfp1-");
  });
  for (const { id } of unchecked) {
    try {
      const set = await classifyArticle(id);
      console.log(`[classify] ${id}: ${set.articleType ?? "not in PubMed"}${set.pmid ? ` (PMID ${set.pmid})` : ""}`);
    } catch (e: any) {
      console.warn(`[classify] ${id}: ${String(e?.message ?? e)}`);
    }
  }
}
