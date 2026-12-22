// JA→EN 翻訳（OpenAI。config.ts の MODELS.translate）。回答は API で作らず、ブラウザの LLM に貼り付けて得る。
import OpenAIClient from "openai";
import { MODELS } from "./config.js";

export function hasJapanese(s: string): boolean {
  return /[぀-ヿ㐀-鿿]/.test(s);
}

// 検索クエリの JA→EN 翻訳（OpenAI）。索引の本文が英語なので、埋め込みは英語クエリで引く。
export async function translateToEnglish(text: string): Promise<string> {
  const client = new OpenAIClient();
  const res = await (client as any).responses.create({
    model: MODELS.translate,
    reasoning: { effort: "low" },
    input: `Translate the following Japanese text to English. Return only the translation:\n\n${text}`,
  });
  return res.output_text?.trim() ?? text;
}
