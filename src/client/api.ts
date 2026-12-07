// サーバAPIの薄いラッパ。エラーはすべて Error として投げ直す。
import type { MainArticleType } from "../shared/articleType.js";
import type {
  ArticleSet,
  ArticleSetSummary,
  CorpusPrepareResult,
  CorpusQueryResult,
  ImportReport,
  LibraryState,
  QuickEvent,
  ReferenceSet,
  ReferenceSetSummary,
  Rxfp1ArticleSummary,
  SectionGroup,
  Status,
  TranscribeResult,
  ZoteroStatus,
  ZoteroSyncReport,
} from "./types.js";
import type { LiteratureCollection, Manuscript, ManuscriptReviewResult, ReviewMode, ReviewScope } from "../shared/manuscript.js";

// APIサーバが落ちているとViteのdevサーバがHTMLを返すため、JSON以外は
// 「APIに接続できていない」として扱い、パース失敗の不明なエラーにしない。
export async function safeJson(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error(`API connection failed (HTTP ${res.status}). Ensure the backend server is running.`);
  }
  return res.json().catch(() => ({}));
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await safeJson(res);
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed: ${url}`);
  return data as T;
}

function postJson<T>(url: string, body: unknown): Promise<T> {
  return requestJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export interface ImportRequest {
  sourceUrl?: string;
  html?: string;
  title?: string;
  limit?: number;
}

export interface CorpusQueryRequest {
  articleIds: string[];
  scopeLabel: string;
  query: string;
  topK: number;
  perPaper: number;
  articleTypes?: MainArticleType[];
  sectionGroups: SectionGroup[];
  translate: boolean;
}

export interface CorpusExtractRequest extends CorpusQueryRequest {
  mode: "hybrid" | "keyword";
  contextWindow: 0 | 1;
}

export const api = {
  status: () => requestJson<Status>("/api/status"),

  articleSets: () => requestJson<{ sets: ArticleSetSummary[] }>("/api/article/sets").then((d) => d.sets ?? []),
  rxfp1Articles: () => requestJson<{ sets: Rxfp1ArticleSummary[] }>("/api/rxfp1/articles").then((d) => d.sets ?? []),
  referenceSets: () => requestJson<{ sets: ReferenceSetSummary[] }>("/api/reference/sets").then((d) => d.sets ?? []),
  articleSet: (id: string) => requestJson<ArticleSet>(`/api/article/sets/${encodeURIComponent(id)}`),
  referenceSet: (id: string) => requestJson<ReferenceSet>(`/api/reference/sets/${encodeURIComponent(id)}`),

  importDocument: (body: ImportRequest) => postJson<ImportReport>("/api/import/ors", body),

  library: () => requestJson<{ library: LibraryState }>("/api/library").then((d) => d.library),
  createFolder: (name: string, parentId: string | null) =>
    postJson<{ library: LibraryState }>("/api/library/folders/create", { name, parentId }).then((d) => d.library),
  renameFolder: (id: string, name: string) =>
    postJson<{ library: LibraryState }>("/api/library/folders/rename", { id, name }).then((d) => d.library),
  moveFolder: (id: string, parentId: string | null) =>
    postJson<{ library: LibraryState }>("/api/library/folders/move", { id, parentId }).then((d) => d.library),
  deleteFolder: (id: string) =>
    postJson<{ library: LibraryState }>("/api/library/folders/delete", { id }).then((d) => d.library),
  assignDocument: (documentId: string, folderId: string | null) =>
    postJson<{ library: LibraryState }>("/api/library/assign", { documentId, folderId }).then((d) => d.library),

  zoteroStatus: () => requestJson<ZoteroStatus>("/api/zotero/status"),
  // dryRun=true なら library.json は書かれず、同期結果の見込みだけ返る。
  zoteroSync: (dryRun: boolean) =>
    postJson<{ library: LibraryState; report: ZoteroSyncReport }>("/api/zotero/sync", { dryRun }),

  // 選んだ論文の埋め込みを先に用意する（キャッシュ済みならすぐ返る）。
  corpusPrepare: (articleIds: string[]) => postJson<CorpusPrepareResult>("/api/corpus/prepare", { articleIds }),
  corpusQuery: (body: CorpusQueryRequest) => postJson<CorpusQueryResult>("/api/corpus/query", body),
  corpusExtract: (body: CorpusExtractRequest) => postJson<CorpusQueryResult>("/api/corpus/extract", body),

  // 録音をそのまま送って日本語で文字起こしする。terms は音声認識に渡す用語のヒント。
  transcribe: (audio: Blob, terms: string[], signal?: AbortSignal) =>
    requestJson<TranscribeResult>("/api/voice/transcribe", {
      method: "POST",
      headers: {
        "Content-Type": audio.type || "audio/webm",
        "X-Voice-Terms": encodeURIComponent(JSON.stringify(terms)),
      },
      body: audio,
      signal,
    }),

  // 速答。サーバが 1 行ずつ送るイベントを受け取りしだい onEvent に渡す。
  corpusQuick: async (
    body: { articleIds: string[]; query: string; topK?: number; perPaper?: number },
    onEvent: (event: QuickEvent) => void,
    signal: AbortSignal,
  ): Promise<void> => {
    const res = await fetch("/api/corpus/quick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) {
      const data = await safeJson(res);
      throw new Error((data as { error?: string }).error ?? "Quick answer failed");
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onEvent(JSON.parse(line) as QuickEvent);
      }
    }
    if (buffer.trim()) onEvent(JSON.parse(buffer) as QuickEvent);
  },

  readManuscript: (file: File) => requestJson<Manuscript>("/api/manuscript/read", {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
  }),
  reviewManuscript: (manuscript: Manuscript, mode: ReviewMode, scope: ReviewScope, locations: string[], collection: LiteratureCollection) =>
    postJson<ManuscriptReviewResult>("/api/manuscript/review", { manuscript, mode, scope, locations, collection }),
  saveManuscriptReview: (markdown: string) => postJson<{ file: string }>("/api/manuscript/save", { markdown }),

  saveSession: (result: unknown) =>
    postJson<{ file?: string }>("/api/session/save", { result }),
};

export function errorMessage(e: unknown): string {
  return String((e as { message?: string })?.message ?? e);
}
