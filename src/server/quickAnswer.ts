// 音声で入れた日本語の質問に、選択中の文献（例: postless traction の Zotero フォルダ）から素早く答える。
// 通常の corpus RAG との違いは、厳密さより早さを取っていること:
// - 英訳は Haiku（思考なし）で検索語に書き換えるだけにする（通常の翻訳は 2〜3.5 秒、これは 0.6〜1.5 秒）。
//   日本語のまま埋め込んで引くと、陰部神経の質問で Habib2018 を落とすなど明らかに外すので英語で引く。
// - 段落は少なめ（既定 6、1論文 2 まで）
// - 回答は Haiku（思考なし・effort low）で、日本語の短い答えをストリーミングで返す
import Anthropic from "@anthropic-ai/sdk";
import OpenAIClient, { toFile } from "openai";
import { MODELS } from "./config.js";
import { citedPassages, retrieveCorpusSources, type CorpusSource } from "./corpusRag.js";
import { MAIN_ARTICLE_TYPE_LABEL } from "../shared/articleType.js";
import { voicePrompt } from "../shared/voiceGlossary.js";

let anthropicClient: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!anthropicClient) anthropicClient = new Anthropic();
  return anthropicClient;
}

let openaiClient: OpenAIClient | null = null;
function openai(): OpenAIClient {
  if (!openaiClient) openaiClient = new OpenAIClient();
  return openaiClient;
}

const AUDIO_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

export interface TranscribeResult {
  text: string;
  model: string;
  ms: number;
}

// 録音（ブラウザの MediaRecorder の webm/opus など）を日本語で文字起こしする。
export async function transcribeJapanese(audio: Buffer, mimeType: string, extraTerms: string[] = []): Promise<TranscribeResult> {
  const started = Date.now();
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const ext = AUDIO_EXT[base] ?? "webm";
  const file = await toFile(audio, `speech.${ext}`, { type: base || "audio/webm" });
  const res = await openai().audio.transcriptions.create({
    file,
    model: MODELS.transcribe,
    language: "ja",
    prompt: voicePrompt(extraTerms),
  });
  return { text: (res.text ?? "").trim(), model: MODELS.transcribe, ms: Date.now() - started };
}

export interface QuickOptions {
  topK?: number;
  perPaper?: number;
}

// クライアントへ 1 行 1 イベント（NDJSON）で送るもの。
export type QuickEvent =
  | { type: "query"; enQuery: string; rewriteMs: number }
  | { type: "sources"; sources: CorpusSource[]; skipped: { id: string; error: string }[]; searchMs: number }
  | { type: "delta"; text: string }
  | { type: "done"; model: string; cited: number[]; firstTokenMs: number; totalMs: number }
  | { type: "error"; error: string };

const SYSTEM = [
  "あなたは整形外科医の質問に、渡された論文の段落だけを根拠に日本語で素早く答えるアシスタントです。",
  "質問は音声認識の結果なので、誤変換や言い淀みを含むことがあります。文脈から意図をくみ取ってください。明らかな誤変換を読み替えたときだけ、冒頭に（「…」と解釈）と一言書きます。そのまま読める質問には書きません。",
  "最初の1文で結論を述べ、続けて根拠を2〜4個の箇条書きにします。数値は段落に書かれたとおりに書き、論文ラベル（例: Mei-Dan2017）と段落の番号 [S3] を付けます。",
  "引用には S 番号だけを使い、段落中の [12] のような番号（論文自身の参考文献）は使いません。",
  "総説（Review）の記述に基づくときは、総説であることが分かるように書きます。",
  "段落に答えが無ければ「選んだ文献には記載が見つかりません」と答え、近い情報があれば1行だけ添えます。外部の知識で補いません。",
  "全体で300字程度に収めます。",
].join("\n");

const REWRITE_SYSTEM =
  "Rewrite the Japanese question (from speech recognition, about hip arthroscopy and postless traction) as one concise English search query using standard medical terms. Return only the query.";

// 段落の本文は英語なので、検索語は英語にする。書き換えに失敗したら日本語のまま引く。
async function searchQueryFor(query: string, signal: AbortSignal): Promise<string> {
  if (!/[぀-ヿ㐀-鿿]/.test(query)) return query;
  try {
    const res = await anthropic().messages.create(
      {
        model: MODELS.quickLlm,
        max_tokens: 200,
        thinking: { type: "disabled" },
        output_config: { effort: "low" },
        system: REWRITE_SYSTEM,
        messages: [{ role: "user", content: query }],
      } as any,
      { signal },
    );
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    return text || query;
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn(`[quick] query rewrite failed, searching in Japanese: ${String((e as Error)?.message ?? e)}`);
    return query;
  }
}

function contextOf(sources: CorpusSource[]): string {
  return sources
    .map((s) => {
      const meta = [s.year, s.articleType && MAIN_ARTICLE_TYPE_LABEL[s.articleType]].filter(Boolean).join(", ");
      const section = s.subsection ? `${s.section} > ${s.subsection}` : s.section;
      return `[S${s.n}] ${s.label}${meta ? ` (${meta})` : ""} — ${section}\n${s.text}`;
    })
    .join("\n\n");
}

// 検索 → 段落を送る → 回答を少しずつ送る。signal が切れたら（クライアントが次の質問に移ったら）止める。
export async function runQuickAnswer(
  articleIds: unknown,
  query: string,
  opts: QuickOptions,
  emit: (event: QuickEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const started = Date.now();
  const topK = Math.max(1, Math.min(12, Number(opts.topK ?? 6) || 6));
  const perPaper = Math.max(0, Math.min(12, Number(opts.perPaper ?? 2) || 0));

  const enQuery = await searchQueryFor(query, signal);
  if (signal.aborted) return;
  emit({ type: "query", enQuery, rewriteMs: Date.now() - started });
  const { sources, skipped } = await retrieveCorpusSources(articleIds, enQuery, { topK, perPaper });
  const searchMs = Date.now() - started;
  if (signal.aborted) return;
  emit({ type: "sources", sources, skipped, searchMs });

  if (!sources.length) {
    emit({ type: "delta", text: "選んだ文献から関連する段落が見つかりませんでした。" });
    emit({ type: "done", model: "", cited: [], firstTokenMs: 0, totalMs: Date.now() - started });
    return;
  }

  const stream = anthropic().messages.stream(
    {
      model: MODELS.quickLlm,
      max_tokens: 2000,
      // 早さ優先: 思考を切り、effort を下げる（Haiku 5.5 は effort high 以下なら thinking を切れる）。
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      system: SYSTEM,
      messages: [{ role: "user", content: `段落:\n\n${contextOf(sources)}\n\n質問: ${query}` }],
    } as any,
    { signal },
  );

  let answer = "";
  let firstTokenMs = 0;
  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      if (!firstTokenMs) firstTokenMs = Date.now() - started;
      answer += event.delta.text;
      emit({ type: "delta", text: event.delta.text });
    }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") {
    emit({ type: "error", error: `${final.model} declined to answer (refusal)` });
    return;
  }
  emit({
    type: "done",
    model: final.model,
    cited: [...citedPassages(answer)].sort((a, b) => a - b),
    firstTokenMs,
    totalMs: Date.now() - started,
  });
}
