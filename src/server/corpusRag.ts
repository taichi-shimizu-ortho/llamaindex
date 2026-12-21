// 複数論文（10〜30本）をまとめて検索する corpus RAG。
// rxfp1 と同じく 1段落 = 1検索単位とし、各段落に論文メタデータ（引用ラベル・著者・年・誌名・DOI）と
// 構造メタデータ（節・節の種類・小見出し・段落番号）を持たせて、全論文を横断して top-K を引く。
// 索引に入れるのは本文・図の legend・表だけ。abstract と参照文献は入れない。
// 埋め込みは論文ごとにディスクキャッシュするので、論文の組み合わせを変えても再埋め込みしない。
import fs from "node:fs";
import { MODELS, resolveEmbedProvider, type EmbedProvider } from "./config.js";
import { cachedCorpusEmbeddings, cosineSimilarity, embedCorpusQuery, getCorpusEmbeddings } from "./embeddingStore.js";
import { generateAnswer, hasJapanese, translateToEnglish } from "./llm.js";
import { articleSetSourcePath, loadArticleSet, resolveArticleId, type ArticleSet } from "./articleHarvester.js";
import { MAIN_ARTICLE_TYPE_LABEL, type MainArticleType } from "../shared/articleType.js";
import { isRxfp1Article, RXFP1_ARTICLE_PREFIX } from "../shared/rxfp1.js";
import { isRxfp1Body, loadRxfp1Corpus } from "./rxfp1Corpus.js";
import { rxfp1DocumentIds } from "./library.js";
import { loadRxfp1Index, rxfp1PassageKey, rxfp1PassageText, rxfp1QueryVectors, rxfp1Similarity, type Rxfp1Index } from "./rxfp1Index.js";
import { fusePassageRanks, rankByBM25, rankByText, searchTerms } from "./passageRanking.js";

// 節の種類を論文横断で揃えた分類。取り込み元によって type が "body" や "other" のこともあるので、
// そのときは見出しから推定する。
export type SectionGroup = "intro" | "methods" | "results" | "discussion" | "conclusion" | "review" | "figure" | "table" | "other";

const TYPE_GROUPS: Record<string, SectionGroup> = {
  intro: "intro",
  "materials|methods": "methods",
  methods: "methods",
  results: "results",
  discussion: "discussion",
  conclusion: "conclusion",
  figure: "figure",
  table: "table",
};

// 本文以外の定型節（利益相反・著者貢献など）。見出しで判定し、内容のある種類の節には適用しない。
const BOILERPLATE_TITLE =
  /acknowledg|conflicts? of interest|competing interest|author contribution|funding|ethic|data availability|declaration|abbreviation|^keywords?$|^references?$|^notes?$|levels? of evidence/i;

function groupFromTitle(title: string): SectionGroup {
  const t = title.toLowerCase();
  // 取り込み元によっては図表も type "other" で来る（例: Lourenco2020 の "TABLE 1"）
  if (/^(table|tab\.)\s*[a-z]?\d/.test(t)) return "table";
  if (/^(figure|fig\.?)\s*[a-z]?\d/.test(t)) return "figure";
  if (/method|material|study design|patients and/.test(t)) return "methods";
  if (/result/.test(t)) return "results";
  if (/discussion|limitation/.test(t)) return "discussion";
  if (/conclusion/.test(t)) return "conclusion";
  if (/introduction|background|purpose/.test(t)) return "intro";
  return "other";
}

function sectionGroup(type: string, title: string): SectionGroup {
  return TYPE_GROUPS[type] ?? groupFromTitle(title);
}

// 段落テキスト中のリンクと図の画像URLを落として空白を詰める。表は行構造を残す。
function cleanText(text: string, group: SectionGroup): string {
  const unlinked = text.replace(/\[[^\]]*\]\(https?:\/\/[^\)]+\)/g, "").replace(/\[Image URL:[^\]]*\]/gi, "");
  if (group === "table") return unlinked.trim();
  return unlinked.replace(/\s+/g, " ").trim();
}

// これより長い表は、表題と列見出しを付けたまま行の束に分ける（埋め込みの入力上限と検索の粒度のため）。
const TABLE_CHUNK_CHARS = 4000;

// "a | b | c" のような行を Markdown の表の行（"| a | b | c |"）に揃える。
function tableRow(line: string): string {
  if (!line.includes("|") || line.startsWith("|")) return line;
  return `| ${line} |`;
}

// 表は1段落に Markdown で入っていることも、1行ずつ段落に分かれていることもある。
// 1行だけでは表題も列名も無く検索の役に立たないので、表全体を1単位にまとめる。
function tableChunks(paragraphs: string[]): string[] {
  const lines = paragraphs
    .flatMap((p) => cleanText(p, "table").split("\n"))
    .map((line) => tableRow(line.trim()))
    .filter(Boolean);
  const header = lines.findIndex((line) => line.startsWith("|"));
  if (header >= 0 && !/^\|[\s:|-]+\|$/.test(lines[header + 1] ?? "")) {
    const columns = lines[header].split("|").length - 2;
    lines.splice(header + 1, 0, `|${" --- |".repeat(Math.max(columns, 1))}`);
  }
  const whole = lines.join("\n");
  if (whole.length <= TABLE_CHUNK_CHARS || header < 0) return whole ? [whole] : [];

  const head = lines.slice(0, header + 2);
  const headLength = head.join("\n").length;
  const chunks: string[] = [];
  let rows: string[] = [];
  let length = headLength;
  for (const row of lines.slice(header + 2)) {
    if (rows.length && length + row.length > TABLE_CHUNK_CHARS) {
      chunks.push([...head, ...rows].join("\n"));
      rows = [];
      length = headLength;
    }
    rows.push(row);
    length += row.length + 1;
  }
  if (rows.length) chunks.push([...head, ...rows].join("\n"));
  return chunks;
}

function normalized(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// 引用ラベル（例: Li2026）。正本から読む論文は著者と年から作った authorYear を使う。
// article_sets/ だけの論文は、ID（AuthorYear）から連番サフィックス（-2 など）を落としたもの。
function baseLabel(set: ArticleSet): string {
  if (set.authorYear) return set.authorYear;
  const id = isRxfp1Article(set.id) ? set.id.slice(RXFP1_ARTICLE_PREFIX.length) : set.id;
  return id.replace(/-\d+$/, "");
}

export interface Paragraph {
  text: string;
  section: string;
  subsection: string;
  group: SectionGroup;
  paragraphIndex: number;
  totalParagraphs: number;
}

interface PaperIndex {
  set: ArticleSet;
  mtimeMs: number;
  paragraphs: Paragraph[];
  embeddings: number[][];
}

// abstract は入れない。構造化 abstract が Purpose / Methods / Results … の節として本文側にも
// 取り込まれている論文があるので（例: Yang2021）、abstract と同じ文の段落も本文から除く。
// 検索・埋め込みの単位になる段落。scripts/export-corpus-embeddings.ts も同じ分け方で書き出す。
export function paragraphsOf(set: ArticleSet, rxfp1 = false): Paragraph[] {
  const abstract = normalized(
    set.sections
      .filter((section) => section.type === "abstract")
      .flatMap((section) => [...section.paragraphs, ...section.subsections.flatMap((sub) => sub.paragraphs)])
      .join(" "),
  );
  const inAbstract = (text: string) => {
    const t = normalized(text);
    return t.length >= 40 && abstract.includes(t);
  };

  const out: Paragraph[] = [];
  for (const section of set.sections) {
    if (section.type === "abstract") continue;
    if (rxfp1 && !isRxfp1Body(section.type, section.title)) continue;
    const rawGroup = sectionGroup(section.type, section.title);
    if (!TYPE_GROUPS[section.type] && BOILERPLATE_TITLE.test(section.title.trim())) continue;
    // Review 論文では Figure / Table 以外の本文セクションをすべて "review" にまとめる。
    const group: SectionGroup =
      set.articleType === "review" && rawGroup !== "figure" && rawGroup !== "table" ? "review" : rawGroup;

    const push = (paragraphs: string[], subsection: string) => {
      const texts = rxfp1 ? paragraphs.map(rxfp1PassageText)
        : group === "table"
          ? tableChunks(paragraphs)
          : paragraphs.map((p) => cleanText(p, group)).filter((text) => text && (group === "figure" || !inAbstract(text)));
      texts.forEach((text, i) => {
        if (!text) return;
        out.push({
          text,
          section: section.title,
          subsection,
          group,
          paragraphIndex: i + 1,
          totalParagraphs: texts.length,
        });
      });
    };
    push(section.paragraphs, "");
    for (const sub of section.subsections) {
      if (!rxfp1 || isRxfp1Body("", sub.title)) push(sub.paragraphs, sub.title);
    }
  }
  return out;
}

const cache = new Map<string, Promise<PaperIndex>>();

async function buildPaperIndex(id: string, mtimeMs: number, provider: EmbedProvider): Promise<PaperIndex> {
  const set = loadArticleSet(id);
  const paragraphs = paragraphsOf(set);
  if (!paragraphs.length) throw new Error("No main text to search (abstracts are not indexed)");
  const embeddings = await getCorpusEmbeddings(id, set.title, paragraphs.map((p) => p.text), provider);
  return { set, mtimeMs, paragraphs, embeddings };
}

// キャッシュ済みの埋め込みだけを読む（API を呼ばない）。未キャッシュ論文も embeddings: [] で本文検索に載せる。
async function paperIndexCachedOnly(id: string, provider: EmbedProvider): Promise<PaperIndex> {
  const mtimeMs = fs.statSync(articleSetSourcePath(id)).mtimeMs;
  const key = `${provider}:${id}`;
  const cached = cache.get(key);
  if (cached) {
    const index = await cached.catch(() => null);
    if (index && index.mtimeMs === mtimeMs) return index;
  }
  const set = loadArticleSet(id);
  const paragraphs = paragraphsOf(set);
  if (!paragraphs.length) throw new Error("No main text to search (abstracts are not indexed)");
  const embeddings = cachedCorpusEmbeddings(id, set.title, paragraphs.map((p) => p.text), provider) ?? [];
  return { set, mtimeMs, paragraphs, embeddings };
}

// 論文JSONが再取り込みで更新されたら（mtime が変われば）作り直す。
async function paperIndex(id: string, provider: EmbedProvider): Promise<PaperIndex> {
  const mtimeMs = fs.statSync(articleSetSourcePath(id)).mtimeMs;
  const key = `${provider}:${id}`;
  const cached = cache.get(key);
  if (cached) {
    const index = await cached.catch(() => null);
    if (index && index.mtimeMs === mtimeMs) return index;
  }
  const next = buildPaperIndex(id, mtimeMs, provider);
  cache.set(key, next);
  next.catch(() => cache.delete(key));
  return next;
}

// 埋め込みAPIを叩きすぎないよう、論文ごとの索引作成は数本ずつ並べて走らせる。
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface CorpusPaper {
  id: string;
  // 回答・ソース表示で使う引用ラベル（例: Li2026、同名があれば Li2026a / Li2026b）
  label: string;
  title: string;
  authors: string;
  year: string;
  journal: string;
  doi: string;
  sourceUrl: string;
  // PubMed での分類（未確認・PubMed に無ければ null）
  articleType: MainArticleType | null;
  paragraphs: number;
  // 直近の検索で top-K に入った段落数（prepare では 0）
  hits: number;
}

export interface CorpusSkipped {
  id: string;
  error: string;
}

interface LoadedCorpus {
  papers: CorpusPaper[];
  indexes: PaperIndex[];
  skipped: CorpusSkipped[];
  rxfp1?: Rxfp1Index;
}

function uniqueIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.map((id) => String(id ?? "").replace(/[^a-zA-Z0-9_.-]/g, "")).filter(Boolean))];
}

// 読めない論文があっても全体は止めず、skipped に理由を返す。
async function loadCorpus(articleIds: unknown, options: { cachedOnly?: boolean } = {}): Promise<LoadedCorpus> {
  const ids = [...new Set(uniqueIds(articleIds).map(resolveArticleId))];
  if (!ids.length) throw new Error("Select at least one paper");
  const provider = resolveEmbedProvider();
  const rxIds = rxfp1DocumentIds();
  const rxCorpus = ids.every((id) => rxIds.has(id)) ? loadRxfp1Corpus() : undefined;
  const rxfp1 = rxCorpus ? await loadRxfp1Index(rxCorpus) : undefined;
  async function indexPaper(id: string): Promise<PaperIndex> {
    if (!rxCorpus) return options.cachedOnly ? paperIndexCachedOnly(id, provider) : paperIndex(id, provider);
    const set = rxCorpus.articles.get(id);
    if (!set) throw new Error("RXFP1 paper not found.");
    const paragraphs = paragraphsOf(set, true);
    if (!paragraphs.length) throw new Error("No main text to search (abstracts are not indexed)");
    return { set, paragraphs, mtimeMs: 0, embeddings: [] };
  }
  // ローカル llama-server (-np 1) への過負荷を避けるため、EmbeddingGemma 時は論文単位で直列に処理する（論文内はバッチ送信）。
  const concurrency = provider === "embeddinggemma" && !options.cachedOnly ? 1 : 4;
  const settled = await mapLimit(ids, concurrency, (id) =>
    indexPaper(id).then(
      (index) => ({ id, index, error: "" }),
      (e) => ({ id, index: null, error: String(e?.message ?? e) }),
    ),
  );

  const loaded = settled.filter((s): s is { id: string; index: PaperIndex; error: string } => s.index !== null);
  const skipped = settled.filter((s) => !s.index).map(({ id, error }) => ({ id, error }));

  // 同じ引用ラベルが複数あれば a, b, … を付けて区別する。
  const labelCount = new Map<string, number>();
  for (const { index } of loaded) labelCount.set(baseLabel(index.set), (labelCount.get(baseLabel(index.set)) ?? 0) + 1);
  const labelSeen = new Map<string, number>();

  const papers = loaded.map(({ id, index }): CorpusPaper => {
    const base = baseLabel(index.set);
    let label = base;
    if ((labelCount.get(base) ?? 0) > 1) {
      const n = labelSeen.get(base) ?? 0;
      labelSeen.set(base, n + 1);
      label = `${base}${String.fromCharCode(97 + n)}`;
    }
    const { set } = index;
    return {
      id,
      label,
      title: set.title,
      authors: set.authors.join(", "),
      year: set.year,
      journal: set.journal,
      doi: set.doi,
      sourceUrl: set.sourceUrl,
      articleType: set.articleType ?? null,
      paragraphs: index.paragraphs.length,
      hits: 0,
    };
  });

  return { papers, indexes: loaded.map((l) => l.index), skipped, rxfp1 };
}

export interface CorpusPrepareResult {
  papers: CorpusPaper[];
  skipped: CorpusSkipped[];
  totalParagraphs: number;
  rxfp1?: { store: Rxfp1Index["store"]; vectors: number; notes: string[] };
}

// 検索前に埋め込みを用意しておく（初回だけ時間がかかるため、画面を開いた時点で走らせる）。
export async function prepareCorpus(articleIds: unknown): Promise<CorpusPrepareResult> {
  const { papers, indexes, skipped, rxfp1 } = await loadCorpus(articleIds);
  const totalParagraphs = papers.reduce((sum, p) => sum + p.paragraphs, 0);
  if (!rxfp1) return { papers, skipped, totalParagraphs };
  const vectors = indexes.reduce((count, index) => count + index.paragraphs.filter((para) =>
    rxfp1.vectors.has(rxfp1PassageKey(index.set.id, para.section, para.subsection, para.text))).length, 0);
  return { papers, skipped, totalParagraphs, rxfp1: { store: rxfp1.store, vectors, notes: rxfp1.notes } };
}

export interface CorpusSource {
  // 回答中の [S3] と対応する通し番号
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
  // 抽出モードで前後段落を同梱したときだけ入る（同一節・小見出し内のみ）
  beforeText?: string;
  afterText?: string;
}

export interface CorpusQueryResult {
  scope: "corpus";
  // 検索対象の説明（例: "Folder: Rxfp1 / Clinical"）。md の見出しに残す。
  scopeLabel: string;
  articleIds: string[];
  papers: CorpusPaper[];
  skipped: CorpusSkipped[];
  originalQuery: string;
  enQuery: string;
  // 絞り込んだ論文種別（空 = すべて）
  articleTypes?: MainArticleType[];
  // 絞り込んだ節の種類（空 = すべて）
  sectionGroups: SectionGroup[];
  topK: number;
  // 1論文あたりの上限（0 = 上限なし）
  perPaper: number;
  answer: string;
  model: string;
  sources: CorpusSource[];
  searchNotes?: string[];
  extractOnly?: boolean;
  searchMode?: "hybrid" | "keyword";
  contextWindow?: number;
}

export interface CorpusQueryOptions {
  topK?: number;
  perPaper?: number;
  articleTypes?: unknown;
  sectionGroups?: unknown;
  translate?: boolean;
  scopeLabel?: unknown;
}

export interface CorpusExtractOptions extends CorpusQueryOptions {
  mode?: "hybrid" | "keyword";
  contextWindow?: number;
}

const ALL_ARTICLE_TYPES: MainArticleType[] = ["original", "review", "manuscript"];
const ALL_GROUPS: SectionGroup[] = ["intro", "methods", "results", "discussion", "conclusion", "review", "figure", "table", "other"];

function normalizeArticleTypes(value: unknown): MainArticleType[] {
  if (!Array.isArray(value)) return [];
  return ALL_ARTICLE_TYPES.filter((t) => value.includes(t));
}

function normalizeGroups(value: unknown): SectionGroup[] {
  if (!Array.isArray(value)) return [];
  return ALL_GROUPS.filter((g) => value.includes(g));
}

function sectionPath(source: CorpusSource): string {
  return source.subsection ? `${source.section} > ${source.subsection}` : source.section;
}

// 回答中の [S3] / [S2, S7] を拾う。
export function citedPassages(answer: string): Set<number> {
  const cited = new Set<number>();
  for (const group of answer.match(/\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\]/g) ?? []) {
    for (const n of group.match(/\d+/g) ?? []) cited.add(Number(n));
  }
  return cited;
}

async function synthesize(enQuery: string, sources: CorpusSource[]) {
  if (!sources.length) return { text: "No relevant passages were found in the selected papers.", model: MODELS.llm };
  const context = sources
    .map((s) => {
      // 原著か総説かを渡し、総説の記述（二次情報）と原著の結果を区別して書けるようにする。
      const meta = [
        s.articleType && `${MAIN_ARTICLE_TYPE_LABEL[s.articleType]} article`,
        s.authors.split(",")[0]?.trim() && `${s.authors.split(",")[0].trim()} et al.`,
        s.year,
        s.journal,
      ]
        .filter(Boolean)
        .join(", ");
      return [
        `[S${s.n}] ${s.label} — ${s.title}${meta ? ` (${meta})` : ""}`,
        `Section: ${sectionPath(s)} (${s.sectionGroup}), paragraph ${s.paragraphIndex}/${s.totalParagraphs}`,
        s.text,
      ].join("\n");
    })
    .join("\n\n---\n\n");

  const system = [
    "You are a biomedical research assistant answering from passages drawn from several research articles.",
    "Use only the provided passages; do not add outside knowledge.",
    "After each statement, cite the supporting passages by their identifiers in square brackets, e.g. [S3] or [S2, S7].",
    "Use only S-identifiers for citations; numeric brackets inside passages are the articles' own references and must not be used as citations.",
    "Attribute findings to their paper by its label (e.g. Li2026) when comparing studies, and point out where papers agree, disagree, or report different numbers.",
    "Each passage header says whether its paper is an original article or a review; when a statement rests on a review, say so, since reviews summarize other studies rather than report new data.",
    "If the passages do not contain enough information, say so clearly.",
    "Always answer in English, regardless of the language of the user's query.",
  ].join(" ");

  return generateAnswer(system, `Passages:\n\n${context}\n\nQuestion: ${enQuery}`);
}

export async function runCorpusQuery(
  articleIds: unknown,
  originalQuery: string,
  opts: CorpusQueryOptions = {},
  services: {
    synthesize?: typeof synthesize;
    rxfp1QueryVectors?: typeof rxfp1QueryVectors;
    embedQuery?: (text: string) => Promise<number[]>;
  } = {},
): Promise<CorpusQueryResult> {
  const topK = Math.max(1, Math.min(40, Number(opts.topK ?? 10) || 10));
  const perPaper = Math.max(0, Math.min(40, Number(opts.perPaper ?? 0) || 0));
  const articleTypes = normalizeArticleTypes(opts.articleTypes);
  const sectionGroups = normalizeGroups(opts.sectionGroups);

  const shouldTranslate = opts.translate ?? hasJapanese(originalQuery);
  const enQuery = shouldTranslate ? await translateToEnglish(originalQuery) : originalQuery;
  const { papers, skipped, sources, perPaperCount, searchNotes } = await retrieveCorpusSources(
    articleIds,
    enQuery,
    { topK, perPaper, articleTypes, sectionGroups },
    services,
  );

  const runSynthesize = services.synthesize ?? synthesize;
  const { text: answer, model } = await runSynthesize(enQuery, sources);
  const cited = citedPassages(answer);
  for (const source of sources) source.cited = cited.has(source.n);
  for (const [p, count] of perPaperCount) papers[p].hits = count;

  return {
    scope: "corpus",
    scopeLabel: String(opts.scopeLabel ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    articleIds: papers.map((p) => p.id),
    papers,
    skipped,
    originalQuery,
    enQuery,
    articleTypes,
    sectionGroups,
    topK,
    perPaper,
    answer,
    model,
    sources,
    ...(searchNotes.length ? { searchNotes } : {}),
  };
}

export interface CorpusRetrieval {
  papers: CorpusPaper[];
  skipped: CorpusSkipped[];
  sources: CorpusSource[];
  // papers の添字 -> top-K に入った段落数
  perPaperCount: Map<number, number>;
  searchNotes: string[];
}

// 論文を読み込み、searchQuery で段落を引いて top-K を CorpusSource にする（回答は作らない）。
// 通常の RAG は英訳したクエリで、音声の速答（quickAnswer.ts）は日本語のまま呼ぶ。
export async function retrieveCorpusSources(
  articleIds: unknown,
  searchQuery: string,
  opts: { topK: number; perPaper: number; articleTypes?: MainArticleType[]; sectionGroups?: SectionGroup[] },
  services: {
    rxfp1QueryVectors?: typeof rxfp1QueryVectors;
    embedQuery?: (text: string) => Promise<number[]>;
  } = {},
): Promise<CorpusRetrieval> {
  const { topK, perPaper } = opts;
  const articleTypes = opts.articleTypes ?? [];
  const sectionGroups = opts.sectionGroups ?? [];
  const allowedArticleTypes = articleTypes.length ? new Set<MainArticleType | null>(articleTypes) : null;
  const allowed = sectionGroups.length ? new Set(sectionGroups) : null;
  const enQuery = searchQuery;

  const { papers, indexes, skipped, rxfp1 } = await loadCorpus(articleIds);
  if (!papers.length) throw new Error(`No searchable papers: ${skipped.map((s) => `${s.id} (${s.error})`).join(", ")}`);

  const passages = indexes.flatMap((index, p) => {
    if (allowedArticleTypes && !allowedArticleTypes.has(papers[p].articleType)) return [];
    return index.paragraphs.flatMap((para, i) =>
      !allowed || allowed.has(para.group) ? [{ p, para, i, id: index.set.id }] : []);
  });
  if (!passages.length) {
    const filters = [
      articleTypes.length ? `article types (${articleTypes.join(", ")})` : "",
      sectionGroups.length ? `sections (${sectionGroups.join(", ")})` : "",
    ]
      .filter(Boolean)
      .join(" / ");
    throw new Error(`No paragraphs matched the selected filters${filters ? `: ${filters}` : ""}`);
  }

  const searchNotes = [...(rxfp1?.notes ?? [])];
  let scored: { p: number; para: Paragraph; score: number; ranking?: CorpusSource["ranking"] }[];
  if (rxfp1) {
    const available = passages.flatMap((item) => {
      const { para, id } = item;
      const vector = rxfp1.vectors.get(rxfp1PassageKey(id, para.section, para.subsection, para.text));
      return vector ? [{ item, vector }] : [];
    });
    const fetchRxfp1 = services.rxfp1QueryVectors ?? rxfp1QueryVectors;
    const query = available.length ? (await fetchRxfp1([enQuery])).get(enQuery) : undefined;
    if (available.length && !query) searchNotes.push("RXFP1 query embedding unavailable. Search used text matching.");
    const dense = query === undefined ? [] : available.map(({ item, vector }) =>
      ({ item, score: rxfp1Similarity(query, vector) })).sort((a, b) => b.score - a.score);
    const lexical = rankByText(enQuery, passages, ({ para }) => searchTerms(para.text));
    const vectorHits = new Set(dense.map((hit) => hit.item));
    scored = fusePassageRanks(lexical, dense, passages.length).map(({ item, score }) => ({
      ...item, score, ranking: vectorHits.has(item) ? "legacy_vector" : "text_match",
    }));
  } else {
    // 埋め込みベクトル（EmbeddingGemma Biomed / OpenAI）＋ Okapi BM25 の RRF ハイブリッド検索。
    const embed = services.embedQuery ?? ((q: string) => embedCorpusQuery(q, "qa"));
    const query = await embed(enQuery);
    const dense = passages
      .map((item) => ({ item, score: cosineSimilarity(query, indexes[item.p].embeddings[item.i]) }))
      .sort((a, b) => b.score - a.score);
    const lexical = rankByBM25(enQuery, passages, ({ para }) => `${para.section} ${para.subsection} ${para.text}`);
    const fusionWindow = Math.max(topK * 4, 60);
    const lexicalSet = new Set(lexical.slice(0, fusionWindow).map((h) => h.item));
    const denseSet = new Set(dense.slice(0, fusionWindow).map((h) => h.item));
    scored = fusePassageRanks(lexical, dense, fusionWindow).map(({ item, score }) => ({
      ...item,
      score,
      ranking: denseSet.has(item) && lexicalSet.has(item)
        ? "hybrid" as const
        : denseSet.has(item)
          ? "vector" as const
          : "text_match" as const,
    }));
  }

  const perPaperCount = new Map<number, number>();
  const picked: typeof scored = [];
  for (const hit of scored) {
    if (picked.length >= topK) break;
    const count = perPaperCount.get(hit.p) ?? 0;
    if (perPaper && count >= perPaper) continue;
    perPaperCount.set(hit.p, count + 1);
    picked.push(hit);
  }

  const sources: CorpusSource[] = picked.map(({ p, para, score, ranking }, i) => {
    const paper = papers[p];
    return {
      n: i + 1,
      articleId: paper.id,
      label: paper.label,
      score,
      ranking,
      cited: false,
      title: paper.title,
      authors: paper.authors,
      year: paper.year,
      journal: paper.journal,
      doi: paper.doi,
      sourceUrl: paper.sourceUrl,
      articleType: paper.articleType,
      section: para.section,
      subsection: para.subsection,
      sectionGroup: para.group,
      paragraphIndex: para.paragraphIndex,
      totalParagraphs: para.totalParagraphs,
      text: para.text,
    };
  });

  return { papers, skipped, sources, perPaperCount, searchNotes };
}

export interface ExtractServices {
  embedQuery?: (text: string) => Promise<number[]>;
  rxfp1QueryVectors?: typeof rxfp1QueryVectors;
  translateToEnglish?: typeof translateToEnglish;
}

// 回答生成 LLM を一切呼ばずに、キャッシュ済みベクトル＋BM25 キーワードのハイブリッド（またはキーワード単体）で
// 該当段落だけを抽出する。外部の定額制 LLM へコピペして使う用途向け。
export async function extractCorpusPassages(
  articleIds: unknown,
  originalQuery: string,
  opts: CorpusExtractOptions = {},
  services: ExtractServices = {},
): Promise<CorpusQueryResult> {
  const mode: "hybrid" | "keyword" = opts.mode === "keyword" ? "keyword" : "hybrid";
  const topK = Math.max(1, Math.min(40, Number(opts.topK ?? 15) || 15));
  const perPaper = Math.max(0, Math.min(40, Number(opts.perPaper ?? 3) || 0));
  const contextWindow = Number(opts.contextWindow) === 1 ? 1 : 0;
  const articleTypes = normalizeArticleTypes(opts.articleTypes);
  const allowedArticleTypes = articleTypes.length ? new Set<MainArticleType | null>(articleTypes) : null;
  const sectionGroups = normalizeGroups(opts.sectionGroups);
  const allowed = sectionGroups.length ? new Set(sectionGroups) : null;

  const { papers, indexes, skipped, rxfp1 } = await loadCorpus(articleIds, { cachedOnly: true });
  if (!papers.length) throw new Error(`No searchable papers: ${skipped.map((s) => `${s.id} (${s.error})`).join(", ")}`);

  const searchNotes = [...(rxfp1?.notes ?? [])];
  const shouldTranslate = opts.translate ?? hasJapanese(originalQuery);
  let enQuery = originalQuery;
  if (shouldTranslate) {
    try {
      const translate = services.translateToEnglish ?? translateToEnglish;
      enQuery = await translate(originalQuery);
    } catch {
      searchNotes.push("JA→EN translation unavailable; searched with the original query.");
    }
  }

  const passages = indexes.flatMap((index, p) => {
    if (allowedArticleTypes && !allowedArticleTypes.has(papers[p].articleType)) return [];
    return index.paragraphs.flatMap((para, i) =>
      !allowed || allowed.has(para.group) ? [{ p, para, i, id: index.set.id }] : []);
  });
  if (!passages.length) {
    const filters = [
      articleTypes.length ? `article types (${articleTypes.join(", ")})` : "",
      sectionGroups.length ? `sections (${sectionGroups.join(", ")})` : "",
    ]
      .filter(Boolean)
      .join(" / ");
    throw new Error(`No paragraphs matched the selected filters${filters ? `: ${filters}` : ""}`);
  }

  const lexical = rankByBM25(enQuery, passages, ({ para }) => `${para.section} ${para.subsection} ${para.text}`);
  let scored: { p: number; para: Paragraph; i: number; score: number; ranking: CorpusSource["ranking"] }[];

  if (mode === "keyword") {
    scored = lexical.map(({ item, score }) => ({ ...item, score, ranking: "text_match" as const }));
  } else if (rxfp1) {
    const available = passages.flatMap((item) => {
      const { para, id } = item;
      const vector = rxfp1.vectors.get(rxfp1PassageKey(id, para.section, para.subsection, para.text));
      return vector ? [{ item, vector }] : [];
    });
    const fetchVec = services.rxfp1QueryVectors ?? rxfp1QueryVectors;
    let queryVec: Float32Array | undefined;
    if (available.length) {
      try {
        queryVec = (await fetchVec([enQuery])).get(enQuery);
      } catch {
        queryVec = undefined;
      }
      if (!queryVec) searchNotes.push("RXFP1 query embedding unavailable; fell back to keyword search.");
    }
    const dense = queryVec === undefined
      ? []
      : available.map(({ item, vector }) => ({ item, score: rxfp1Similarity(queryVec!, vector) }))
        .sort((a, b) => b.score - a.score);
    const fusionWindow = Math.max(topK * 4, 60);
    const lexicalSet = new Set(lexical.slice(0, fusionWindow).map((h) => h.item));
    const denseSet = new Set(dense.slice(0, fusionWindow).map((h) => h.item));
    scored = fusePassageRanks(lexical, dense, fusionWindow).map(({ item, score }) => ({
      ...item,
      score,
      ranking: denseSet.has(item) && lexicalSet.has(item)
        ? "hybrid" as const
        : denseSet.has(item)
          ? "legacy_vector" as const
          : "text_match" as const,
    }));
  } else {
    const papersWithoutVectors = indexes.filter((idx) => idx.embeddings.length !== idx.paragraphs.length).length;
    if (papersWithoutVectors > 0) {
      searchNotes.push(`${papersWithoutVectors} paper(s) had no cached vectors and were searched by keyword only.`);
    }
    const available = passages.filter(({ p, i }) => Array.isArray(indexes[p].embeddings[i]) && indexes[p].embeddings[i].length > 0);
    let queryVec: number[] | null = null;
    if (available.length) {
      try {
        const embed = services.embedQuery ?? ((q: string) => embedCorpusQuery(q, "search"));
        queryVec = await embed(enQuery);
      } catch {
        searchNotes.push("Query embedding unavailable; fell back to keyword search.");
      }
    }
    const dense = queryVec
      ? available
        .map((item) => ({ item, score: cosineSimilarity(queryVec!, indexes[item.p].embeddings[item.i]) }))
        .sort((a, b) => b.score - a.score)
      : [];
    const fusionWindow = Math.max(topK * 4, 60);
    const lexicalSet = new Set(lexical.slice(0, fusionWindow).map((h) => h.item));
    const denseSet = new Set(dense.slice(0, fusionWindow).map((h) => h.item));
    scored = fusePassageRanks(lexical, dense, fusionWindow).map(({ item, score }) => ({
      ...item,
      score,
      ranking: denseSet.has(item) && lexicalSet.has(item)
        ? "hybrid" as const
        : denseSet.has(item)
          ? "vector" as const
          : "text_match" as const,
    }));
  }

  const perPaperCount = new Map<number, number>();
  const picked: typeof scored = [];
  for (const hit of scored) {
    if (picked.length >= topK) break;
    const count = perPaperCount.get(hit.p) ?? 0;
    if (perPaper && count >= perPaper) continue;
    perPaperCount.set(hit.p, count + 1);
    picked.push(hit);
  }

  const neighborText = (pIdx: number, i: number, delta: -1 | 1): string | undefined => {
    if (!contextWindow) return undefined;
    const paras = indexes[pIdx]?.paragraphs;
    if (!paras) return undefined;
    const cur = paras[i];
    const adj = paras[i + delta];
    if (!cur || !adj) return undefined;
    if (adj.section !== cur.section || adj.subsection !== cur.subsection) return undefined;
    return adj.text;
  };

  const sources: CorpusSource[] = picked.map(({ p, para, i, score, ranking }, idx) => {
    const paper = papers[p];
    const beforeText = neighborText(p, i, -1);
    const afterText = neighborText(p, i, 1);
    return {
      n: idx + 1,
      articleId: paper.id,
      label: paper.label,
      score,
      ranking,
      cited: false,
      title: paper.title,
      authors: paper.authors,
      year: paper.year,
      journal: paper.journal,
      doi: paper.doi,
      sourceUrl: paper.sourceUrl,
      articleType: paper.articleType,
      section: para.section,
      subsection: para.subsection,
      sectionGroup: para.group,
      paragraphIndex: para.paragraphIndex,
      totalParagraphs: para.totalParagraphs,
      text: para.text,
      ...(beforeText ? { beforeText } : {}),
      ...(afterText ? { afterText } : {}),
    };
  });

  for (const [p, count] of perPaperCount) papers[p].hits = count;

  return {
    scope: "corpus",
    scopeLabel: String(opts.scopeLabel ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    articleIds: papers.map((p) => p.id),
    papers,
    skipped,
    originalQuery,
    enQuery,
    articleTypes,
    sectionGroups,
    topK,
    perPaper,
    answer: "",
    model: "",
    sources,
    extractOnly: true,
    searchMode: mode,
    contextWindow,
    ...(searchNotes.length ? { searchNotes } : {}),
  };
}
