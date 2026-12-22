import { resolveEmbedProvider } from "./config.js";
import { passageVectors, type PassageVectors } from "./corpusRag.js";
import { folderDocuments, rxfp1DocumentIds } from "./library.js";
import { cosineSimilarity, embedCorpusQuery } from "./embeddingStore.js";
import { citedArticleIds, loadLiterature, retrieveLiterature, type PassageSimilarity } from "./literatureEvidence.js";
import { loadRxfp1Index, rxfp1QueryVectors } from "./rxfp1Index.js";
import {
  REVIEW_MODES,
  type Evidence, type Manuscript, type ManuscriptEvidence, type ManuscriptSection,
  type ReviewMode, type ReviewScope, type ReviewTarget,
} from "../shared/manuscript.js";

const STUDY_SECTIONS = ["results", "methods", "tables", "figures"] as const;
const SECTIONS = [...STUDY_SECTIONS, "intro", "discussion", "conclusion"] as const;
const TARGET_SECTION: Record<ReviewMode, ManuscriptSection> = {
  intro_fact_check: "intro", discussion_verify: "discussion", discussion_draft: "results",
};

export class ReviewInputError extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected a JSON array.");
  return value;
}

function stringList(value: unknown): string[] {
  const values = list(value);
  if (values.some((item) => typeof item !== "string")) throw new Error("Expected a list of strings.");
  return [...new Set(values as string[])];
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
  if (options.some((option) => option === value)) return value as T;
  throw new Error("Unexpected review option.");
}

export function parseReviewRequest(raw: unknown): {
  mode: ReviewMode; manuscript: Manuscript; scope: ReviewScope; folderId: string; location: string;
} {
  try {
    const input = object(raw);
    const mode = oneOf(input.mode, REVIEW_MODES);
    const scope = oneOf(input.scope, ["cited_only", "cited_and_related"] as const);
    const folderId = text(input.folderId);
    if (!folderId) throw new Error("Choose the library folder of this manuscript.");
    const source = object(input.manuscript);
    const rawSections = object(source.sections);
    const sections: Manuscript["sections"] = {};
    const seen = new Set<string>();
    for (const key of SECTIONS) {
      if (rawSections[key] === undefined) continue;
      sections[key] = list(rawSections[key]).map((value) => {
        const block = object(value);
        const location = text(block.location);
        const content = text(block.text);
        if (!/^(P\d+|T\d+R\d+)$/.test(location) || seen.has(location) || !content) {
          throw new Error("Invalid or duplicated Word paragraph/table locator.");
        }
        seen.add(location);
        const sentences = list(block.sentences).map((item) => {
          const sentence = object(item);
          const words = text(sentence.text);
          if (!words || !content.includes(words)) throw new Error("A sentence does not belong to its Word paragraph.");
          return { text: words, citations: stringList(sentence.citations) };
        });
        return { location, text: content, sentences };
      });
    }
    const references = Object.fromEntries(Object.entries(object(source.references)).map(([id, reference]) => {
      if (!/^\d{1,5}$/.test(id) || !text(reference)) throw new Error("Invalid numbered reference.");
      return [id, text(reference)];
    }));
    // 照合も下書きも 1 段落ずつ。まとめると、貼り付ける量も読む量も大きくなりすぎる。
    const location = text(input.location);
    if (!sections[TARGET_SECTION[mode]]?.some((block) => block.location === location)) {
      throw new Error("Choose one Word paragraph of the section for this review mode.");
    }
    return { mode, scope, folderId, location, manuscript: { title: text(source.title), sections, references, notes: stringList(source.notes) } };
  } catch (error) {
    throw new ReviewInputError(text((error as Error).message) || "Invalid manuscript review request.");
  }
}

export interface EvidenceServices {
  passageVectors: typeof passageVectors;
  embedQuery: (text: string) => Promise<number[]>;
}

const LOCAL_EMBEDDINGS: EvidenceServices = {
  passageVectors, embedQuery: (text) => embedCorpusQuery(text, "qa", "embeddinggemma"),
};

// 文献の段落と文の意味の近さ。言い換えた主張でも、該当する結果を見つけるために使う。
// ローカルの埋め込みだけを使い、使えないときは語の一致だけで探す（有料の API には送らない）。
// 引用文献のベクトルが無ければその場で作る。関連文献は数が多いことがあるので、作ってあるものだけを使う。
async function localSimilarities(cited: string[], related: string[], texts: string[], folderName: string, services: EvidenceServices, note: (text: string) => void) {
  const similarities = new Map<string, PassageSimilarity>();
  if (!cited.length && !related.length) return similarities;
  try {
    const queries = new Map<string, number[]>();
    for (const text of texts) queries.set(text, await services.embedQuery(text));
    const papers = new Map<string, PassageVectors | undefined>();
    for (const id of cited) {
      try {
        papers.set(id, await services.passageVectors(id));
      } catch {
        note(`No embeddings for ${id}. Its passages were found by text matching only.`);
      }
    }
    let missing = 0;
    for (const id of related) {
      if (papers.has(id)) continue;
      try {
        const vectors = await services.passageVectors(id, true);
        papers.set(id, vectors);
        if (!vectors) missing++;
      } catch {
        // 本文が無い論文。埋め込みを作っても検索できないので数えない。
      }
    }
    if (missing) note(`${missing} papers in the folder have no embeddings yet, so the related search used text matching only for them. To add them, run: npm run embed:gemma -- --folder "${folderName}"`);
    for (const [text, query] of queries) {
      similarities.set(text, (id, section, passage, isTable) => {
        const vectors = papers.get(id)?.(section, passage, isTable) ?? [];
        return vectors.length ? Math.max(...vectors.map((vector) => cosineSimilarity(query, vector))) : undefined;
      });
    }
  } catch {
    note("The local embedding server is unavailable. Passages were found by text matching only.");
  }
  return similarities;
}

// 段落 1 つ分の文献の抜粋を集める。モデルは呼ばない。判定はブラウザの LLM に貼り付けて得る
// （プロンプトは shared/manuscriptPrompt.ts）。
export async function collectManuscriptEvidence(
  { manuscript, mode, scope, folderId, location }: ReturnType<typeof parseReviewRequest>,
  services: EvidenceServices | undefined = resolveEmbedProvider() === "embeddinggemma" ? LOCAL_EMBEDDINGS : undefined,
): Promise<ManuscriptEvidence> {
  // 1 つの原稿の文献は 1 つのフォルダにまとめてある。その中だけを探す。
  const folder = folderDocuments(folderId);
  if (!folder) throw new ReviewInputError("The library folder was not found. Choose it again.");
  const drafting = mode === "discussion_draft";
  const block = manuscript.sections[TARGET_SECTION[mode]]!.find((item) => item.location === location)!;
  const targets = drafting ? [{ location, text: block.text, citations: [] }]
    : block.sentences.map((sentence, index) => ({ location: `${location}.S${index + 1}`, ...sentence }));

  const related = drafting || scope === "cited_and_related";
  const corpus = loadLiterature(folder.ids);
  const rxfp1 = related && folder.ids.size ? rxfp1DocumentIds() : undefined;
  const index = rxfp1 && [...folder.ids].every((id) => rxfp1.has(id)) ? await loadRxfp1Index() : undefined;
  const vectors = index?.vectors.size ? await rxfp1QueryVectors(targets.map((target) => target.text)) : undefined;

  const evidence: Evidence[] = [];
  const labels = new Map<string, string>();
  const notes = new Set(manuscript.notes);
  const citing = targets.filter((target) => target.citations.length);
  const localRelated = related && !index;
  const similarities = services && await localSimilarities(
    citedArticleIds(corpus, citing.flatMap((target) => target.citations), manuscript.references),
    localRelated ? corpus.sources.map((source) => source.id) : [],
    (localRelated ? targets : citing).map((target) => target.text), folder.name, services, (text) => notes.add(text));
  const reviewed = targets.map((target): ReviewTarget => {
    const found = retrieveLiterature(corpus, {
      request_id: target.location, claim_id: target.location, query: target.text, cited_source_ids: target.citations,
      mode: drafting ? "search_literature" : related ? "both" : "verify_cited_sources",
    }, manuscript.references, index && { index, query: vectors?.get(target.text) }, similarities?.get(target.text));
    found.coverage_notes.forEach((note) => notes.add(note));
    const ids = found.evidence.map((record) => {
      // 同じ段落が複数の文で見つかったら、1 つの番号にまとめる。
      const key = JSON.stringify([record.source_id, record.article_id, record.locator.chunk_id, record.excerpt]);
      const label = labels.get(key) ?? `E${labels.size + 1}`;
      if (!labels.has(key)) {
        labels.set(key, label);
        evidence.push({ ...record, evidence_id: label });
      }
      return label;
    });
    return { ...target, search_status: found.search_status, source_checks: found.source_checks, evidence_ids: [...new Set(ids)] };
  });

  const cited = new Set(targets.flatMap((target) => target.citations));
  const outside = new Set(reviewed.flatMap((target) => target.source_checks)
    .filter((check) => check.status === "not_indexed").map((check) => check.source_id));
  if (outside.size) {
    const library = loadLiterature();
    for (const id of outside) {
      if (citedArticleIds(library, [id], manuscript.references).length) {
        notes.add(`Citation [${id}] is in the library but not in the folder "${folder.name}". Add it to the folder in Zotero, then sync.`);
      }
    }
  }
  return {
    mode, folder: { id: folderId, name: folder.name }, title: manuscript.title, location, targets: reviewed, evidence,
    references: Object.fromEntries(Object.entries(manuscript.references).filter(([id]) => cited.has(id))),
    study: mode === "intro_fact_check" ? [] : STUDY_SECTIONS.flatMap((section) => {
      const blocks = (manuscript.sections[section] ?? []).map(({ location, text }) => ({ location, text }));
      return blocks.length ? [{ section, blocks }] : [];
    }),
    notes: [...notes],
  };
}
