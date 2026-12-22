export const REVIEW_MODES = ["intro_fact_check", "discussion_draft", "discussion_verify"] as const;
export type ReviewMode = typeof REVIEW_MODES[number];
export type ManuscriptSection = "intro" | "methods" | "results" | "discussion" | "tables" | "figures" | "conclusion";

export interface ManuscriptBlock {
  /** Word paragraph (P12) or table row (T1R3). */
  location: string;
  text: string;
  /** Sentences in order, each with the reference numbers it cites. */
  sentences: { text: string; citations: string[] }[];
}

export interface Manuscript {
  title: string;
  sections: Partial<Record<ManuscriptSection, ManuscriptBlock[]>>;
  references: Record<string, string>;
  notes: string[];
}

export type RetrievalMode = "verify_cited_sources" | "search_literature" | "both";

export interface CitationCheck {
  source_id: string;
  status: "resolved" | "abstract_only" | "not_indexed" | "ambiguous" | "unmapped" | "full_text_unavailable";
  article_id: string | null;
  title: string | null;
}

export interface Evidence {
  evidence_id: string;
  source_id: string;
  article_id: string;
  retrieval_origin: "cited_source" | "broader_search";
  title: string | null;
  authors: string[];
  year: string | null;
  doi_or_pmid: string | null;
  locator: {
    section: string;
    subsection: string | null;
    chunk_id: string;
    paragraph: number;
    page: null;
  };
  excerpt: string;
  evidence_type: "primary_result" | "methods" | "author_interpretation" | "secondary_summary" | "other";
  study_context: {
    design: string | null;
    population_or_model: string | null;
    comparison: string | null;
    outcome: string | null;
  };
  limitations: string[];
}

export interface RetrievalResult {
  request_id: string;
  claim_id: string | null;
  mode: RetrievalMode;
  search_status: "evidence_returned" | "no_relevant_evidence" | "not_searched" | "retrieval_failed";
  source_checks: CitationCheck[];
  evidence: Evidence[];
  coverage_notes: string[];
}

/** One sentence to check, or one Results paragraph to discuss, with the passages found for it. */
export interface ReviewTarget {
  /** P30.S1, or P30 for a whole paragraph. */
  location: string;
  text: string;
  citations: string[];
  search_status: RetrievalResult["search_status"];
  source_checks: CitationCheck[];
  /** Labels in ManuscriptEvidence.evidence. */
  evidence_ids: string[];
}

/** Everything the browser LLM needs for one Word paragraph. No model is called to build it. */
export interface ManuscriptEvidence {
  mode: ReviewMode;
  collection: LiteratureCollection;
  title: string;
  location: string;
  targets: ReviewTarget[];
  /** Passages labelled E1, E2, … in order of first use. */
  evidence: Evidence[];
  /** Numbered references that this paragraph cites. */
  references: Record<string, string>;
  /** Methods, Results, tables and figure legends. Empty for the Introduction. */
  study: { section: ManuscriptSection; blocks: { location: string; text: string }[] }[];
  notes: string[];
}

export type ReviewScope = "cited_only" | "cited_and_related";
export type LiteratureCollection = "current" | "rxfp1" | "rxfp1_combined";
