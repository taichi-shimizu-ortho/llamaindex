import { loadLiterature, retrieveLiterature } from "./literatureEvidence.js";
import { loadRxfp1Index, rxfp1QueryVectors } from "./rxfp1Index.js";
import {
  REVIEW_MODES,
  type Evidence, type LiteratureCollection, type Manuscript, type ManuscriptEvidence, type ManuscriptSection,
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
  mode: ReviewMode; manuscript: Manuscript; scope: ReviewScope; collection: LiteratureCollection; location: string;
} {
  try {
    const input = object(raw);
    const mode = oneOf(input.mode, REVIEW_MODES);
    const scope = oneOf(input.scope, ["cited_only", "cited_and_related"] as const);
    const requestedCollection = oneOf(input.collection ?? "current", ["current", "rxfp1", "rxfp1_combined"] as const);
    const collection = requestedCollection === "rxfp1_combined" ? "rxfp1" : requestedCollection;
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
    return { mode, scope, collection, location, manuscript: { title: text(source.title), sections, references, notes: stringList(source.notes) } };
  } catch (error) {
    throw new ReviewInputError(text((error as Error).message) || "Invalid manuscript review request.");
  }
}

// 段落 1 つ分の文献の抜粋を集める。モデルは呼ばない。判定はブラウザの LLM に貼り付けて得る
// （プロンプトは shared/manuscriptPrompt.ts）。
export async function collectManuscriptEvidence(
  { manuscript, mode, scope, collection, location }: ReturnType<typeof parseReviewRequest>,
): Promise<ManuscriptEvidence> {
  const drafting = mode === "discussion_draft";
  const block = manuscript.sections[TARGET_SECTION[mode]]!.find((item) => item.location === location)!;
  const targets = drafting ? [{ location, text: block.text, citations: [] }]
    : block.sentences.map((sentence, index) => ({ location: `${location}.S${index + 1}`, ...sentence }));

  const related = drafting || scope === "cited_and_related";
  const corpus = loadLiterature(collection);
  const index = collection !== "current" && related ? await loadRxfp1Index() : undefined;
  const vectors = index?.vectors.size ? await rxfp1QueryVectors(targets.map((target) => target.text)) : undefined;

  const evidence: Evidence[] = [];
  const labels = new Map<string, string>();
  const notes = new Set(manuscript.notes);
  const reviewed = targets.map((target): ReviewTarget => {
    const found = retrieveLiterature(corpus, {
      request_id: target.location, claim_id: target.location, query: target.text, cited_source_ids: target.citations,
      mode: drafting ? "search_literature" : related ? "both" : "verify_cited_sources",
    }, manuscript.references, index && { index, query: vectors?.get(target.text) });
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
  return {
    mode, collection, title: manuscript.title, location, targets: reviewed, evidence,
    references: Object.fromEntries(Object.entries(manuscript.references).filter(([id]) => cited.has(id))),
    study: mode === "intro_fact_check" ? [] : STUDY_SECTIONS.flatMap((section) => {
      const blocks = (manuscript.sections[section] ?? []).map(({ location, text }) => ({ location, text }));
      return blocks.length ? [{ section, blocks }] : [];
    }),
    notes: [...notes],
  };
}
