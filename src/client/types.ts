import type { MainArticleType } from "../shared/articleType.js";
import type { JifQuartile } from "../shared/journalMetrics.js";

export interface Status {
  hasApiKey: boolean;
  missingKeys: string[];
  llmModel: string;
  llmLabel: string;
  embedProvider?: "embeddinggemma" | "openai";
  embedModel?: string;
  embedLabel?: string;
}

export interface ReferenceRecord {
  index: number;
  text: string;
  sourceUrl: string;
  href: string;
  doi: string;
  pmid: string;
  pubmedFound: boolean;
  pubmed?: {
    pmid: string;
    doi: string;
    title: string;
    abstract: string;
    authors: string[];
    journal: string;
    year: string;
    publicationTypes: string[];
    meshTerms?: string[];
    articleType?: "review" | "original" | "other";
  };
  error?: string;
}

export interface ReferenceSetSummary {
  id: string;
  title: string;
  sourceUrl: string;
  totalReferences: number;
  abstractFound: number;
  createdAt: string;
}

export interface ReferenceSet extends ReferenceSetSummary {
  pubmedFound: number;
  records: ReferenceRecord[];
}

export interface ArticleSetSummary {
  id: string;
  title: string;
  authors?: string[];
  journal?: string;
  year?: string;
  sourceUrl: string;
  doi?: string;
  // PubMed での分類（未確認・PubMed に無ければ null）
  articleType?: MainArticleType | null;
  // pubmed-mcp の IF / Quartile リストとの照合結果
  impactFactor?: number;
  jifQuartile?: JifQuartile;
  metricsNote?: string;
  legacyRxfp1Ids?: string[];
  chunkCount: number;
  createdAt: string;
  // 正本（article-ingest）から読んだ論文だけが持つ。extractionSource は "article-json:<flavor>" など、読み込みの経路
  canonicalId?: string;
  // 表示用の「Xiao2021」（正本から読んだ論文だけ）
  authorYear?: string;
  extractionSource?: string;
}

export interface Rxfp1ArticleSummary extends ArticleSetSummary {
  searchable: boolean;
}

// ---- 取り込み済み論文の本文（Preview 画面） ----

export interface ArticleSubsection {
  title: string;
  type?: string;
  content: string;
  paragraphs: string[];
}

export interface ArticleSection {
  title: string;
  type: string;
  content: string;
  paragraphs: string[];
  subsections: ArticleSubsection[];
}

export interface ArticleSet {
  id: string;
  sourceUrl: string;
  title: string;
  authors: string[];
  journal: string;
  year: string;
  doi: string;
  createdAt: string;
  sections: ArticleSection[];
  chunkCount: number;
  pmid?: string;
  publicationTypes?: string[];
  articleType?: MainArticleType | null;
  canonicalId?: string;
  authorYear?: string;
  extractionSource?: string;
}

/** Preview で開く論文と、RAG の段落から来たときの飛び先 */
export interface PreviewTarget {
  articleId: string;
  passage?: { section: string; subsection: string; paragraphIndex: number; text: string };
  /** 同じ論文を開き直したときも飛び先へスクロールし直すための連番 */
  nonce: number;
}

// ---- 複数論文 RAG（corpus） ----

export type SectionGroup = "intro" | "methods" | "results" | "discussion" | "conclusion" | "review" | "figure" | "table" | "other";

export interface CorpusPaper {
  id: string;
  label: string;
  title: string;
  authors: string;
  year: string;
  journal: string;
  doi: string;
  sourceUrl: string;
  articleType: MainArticleType | null;
  paragraphs: number;
  hits: number;
}

export interface CorpusSkipped {
  id: string;
  error: string;
}

export interface CorpusPrepareResult {
  papers: CorpusPaper[];
  skipped: CorpusSkipped[];
  totalParagraphs: number;
  rxfp1?: { store: "RXFP1" | "TypeScript" | "Python" | null; vectors: number; notes: string[] };
}

export interface CorpusSource {
  n: number;
  articleId: string;
  label: string;
  score: number;
  ranking?: "hybrid" | "vector" | "legacy_vector" | "text_match";
  cited: boolean;
  title: string;
  authors: string;
  year: string;
  journal: string;
  doi: string;
  sourceUrl: string;
  articleType: MainArticleType | null;
  section: string;
  subsection: string;
  sectionGroup: SectionGroup;
  paragraphIndex: number;
  totalParagraphs: number;
  text: string;
  beforeText?: string;
  afterText?: string;
  // 正本の構造化マークから数値参考文献マーカーのみを除去した LLM 向け本文（差分があるときのみ設定）
  llmText?: string;
  llmBeforeText?: string;
  llmAfterText?: string;
}

export interface CorpusQueryResult {
  scope: "corpus";
  /** 検索対象の説明（例: "Folder: Rxfp1 / Clinical"、手動選択なら "Custom selection"） */
  scopeLabel: string;
  articleIds: string[];
  papers: CorpusPaper[];
  skipped: CorpusSkipped[];
  originalQuery: string;
  enQuery: string;
  articleTypes?: MainArticleType[];
  sectionGroups: SectionGroup[];
  topK: number;
  perPaper: number;
  sources: CorpusSource[];
  searchNotes?: string[];
  searchMode?: "hybrid" | "keyword";
  contextWindow?: number;
}

// ---- 音声の速答（/api/corpus/quick が 1 行ずつ送るイベント。server/quickAnswer.ts と同じ形） ----
export type QuickEvent =
  | { type: "query"; enQuery: string; rewriteMs: number }
  | { type: "sources"; sources: CorpusSource[]; skipped: CorpusSkipped[]; searchMs: number }
  | { type: "delta"; text: string }
  | { type: "done"; model: string; cited: number[]; firstTokenMs: number; totalMs: number }
  | { type: "error"; error: string };

export interface TranscribeResult {
  text: string;
  model: string;
  ms: number;
}

// ---- ドキュメント選択画面（フォルダ管理） ----

export interface LibraryFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: string;
  /** Zoteroコレクション由来のフォルダ。手動作成分は undefined。 */
  source?: "zotero";
  zoteroKey?: string;
  zoteroVersion?: number;
}

export interface LibraryState {
  folders: LibraryFolder[];
  /** documentId（article set の id） -> folderId */
  assignments: Record<string, string>;
  /** documentId -> Zoteroアイテムkey */
  zoteroLinks?: Record<string, string>;
  /** documentId -> Zoteroへの登録日時（ISO8601） */
  zoteroDates?: Record<string, string>;
  /** documentId -> 所属する Zotero 由来フォルダすべて（複数コレクション所属の文献用） */
  zoteroFolders?: Record<string, string[]>;
  zoteroSyncedAt?: string;
}

/** RAG の対象をフォルダ単位で決めるときのスコープ。フォルダの中身が変われば対象も追従する。 */
export interface CorpusScope {
  folderId: string;
  includeSubfolders: boolean;
}

export interface ImportReport {
  ok: boolean;
  article?: {
    id: string;
    title: string;
    sourceUrl: string;
    chunkCount: number;
    createdAt: string;
  };
  reference?: {
    id: string;
    title: string;
    sourceUrl: string;
    totalReferences: number;
    abstractFound: number;
    createdAt: string;
  };
  articleError?: string;
  referenceError?: string;
}

// ---- Zotero 連携 ----

export interface ZoteroStatus {
  available: boolean;
  base: string;
  error?: string;
  collections?: number;
  items?: number;
  syncedAt?: string;
}

export interface ZoteroSyncReport {
  dryRun: boolean;
  collections: number;
  items: number;
  foldersCreated: string[];
  foldersRenamed: { from: string; to: string }[];
  foldersRemoved: string[];
  moved: { documentId: string; from: string; to: string }[];
  matched: { documentId: string; itemKey: string; via: "doi" | "citekey" | "title"; folder: string }[];
  multiCollection: { documentId: string; chosen: string; others: string[] }[];
  unmatched: { key: string; title: string; doi: string; pmid: string; year: string }[];
  unmatchedTotal: number;
  unfiledInZotero: string[];
  // Zotero が読めなかった（HTTP 500 を返した）アイテムの key。先頭だけ返す。既存の対応はそのまま残る。
  unreadable: string[];
  unreadableTotal: number;
  syncedAt: string;
}
