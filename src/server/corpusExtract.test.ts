import test from "node:test";
import assert from "node:assert/strict";
import { rankByBM25 } from "./passageRanking.js";
import { citedPassages, extractCorpusPassages } from "./corpusRag.js";
import { sessionMarkdown } from "./sessionMarkdown.js";
import { estimateTokens, formatCopyContext, QA_INSTRUCTIONS } from "../client/copyContext.js";
import type { CorpusQueryResult } from "../client/types.js";

test("rankByBM25 handles 2-char abbreviations, stemming, phrases, and OR synonyms", () => {
  const docs = [
    { id: "a", text: "Oxytocin (OT) prevented OA cartilage matrix destruction via MMP-13." },
    { id: "b", text: "Patients with osteoarthritis were excluded from the trial." },
    { id: "c", text: "The Direct Boil-LAMP method detected Leishmania DNA from skin swabs." },
    { id: "d", text: "Unrelated statistical software description using Excel." },
  ];

  const otHits = rankByBM25("OXT OR OT arthritis OR OA", docs, (d) => d.text);
  assert.equal(otHits[0]?.item.id, "a");

  const exclHits = rankByBM25("excluded", docs, (d) => d.text);
  assert.equal(exclHits[0]?.item.id, "b");

  const phraseHits = rankByBM25('"Direct Boil-LAMP"', docs, (d) => d.text);
  assert.equal(phraseHits.length, 1);
  assert.equal(phraseHits[0]?.item.id, "c");
});

test("extractCorpusPassages runs keyword-only and hybrid fallback on Mikita2014 without calling Claude", async () => {
  // Keyword-only ($0) with ±1 adjacent paragraph context
  const kw = await extractCorpusPassages(
    ["Mikita2014"],
    '"Direct Boil-LAMP" swab',
    { mode: "keyword", topK: 5, perPaper: 5, translate: false, contextWindow: 1, scopeLabel: "Folder: general" },
  );
  assert.equal(kw.searchMode, "keyword");
  assert.ok(kw.sources.length >= 1);
  assert.equal(kw.sources[0].ranking, "text_match");

  // Hybrid mode when query embedding fails -> falls back gracefully to keyword without throwing
  const fallback = await extractCorpusPassages(
    ["Mikita2014"],
    "blood contamination PURE kit",
    { mode: "hybrid", topK: 5, perPaper: 5, translate: false, scopeLabel: "Folder: general" },
    {
      embedQuery: async () => {
        throw new Error("no key in test");
      },
    },
  );
  assert.ok(fallback.sources.length >= 1);
  assert.ok(fallback.sources.some((s) => /PURE/i.test(s.text)));
});

test("formatCopyContext keeps only the 5 minimal passage fields, strips metadata/search info, and matches citation parser", () => {
  const sample: CorpusQueryResult = {
    scope: "corpus",
    scopeLabel: "Folder: SECRET-FOLDER-NAME",
    articleIds: ["Petrocelli2023", "Santos2018"],
    papers: [],
    skipped: [],
    originalQuery: "軟骨細胞でのOXTR発現は？",
    enQuery: "SECRET-ENGLISH-SEARCH-QUERY",
    sectionGroups: [],
    topK: 15,
    perPaper: 3,
    searchMode: "hybrid",
    sources: [
      {
        n: 1,
        articleId: "Petrocelli2023",
        label: "Petrocelli2023",
        score: 0.03,
        ranking: "hybrid",
        cited: false,
        title: "SECRET-TITLE-ONE",
        authors: "SECRET-AUTHOR-ONE, Second Author",
        year: "2023",
        journal: "SECRET-JOURNAL-ONE",
        doi: "10.1000/secret-doi-1",
        sourceUrl: "https://example.org/secret-url-1",
        articleType: "original",
        section: "3. Results",
        subsection: "3.1. Chondrocytes",
        sectionGroup: "results",
        paragraphIndex: 1,
        totalParagraphs: 4,
        text: "Primary human chondrocytes expressed OXTR [20] as shown by Wu et al. (2017).",
        llmText: "Primary human chondrocytes expressed OXTR as shown by Wu et al. (2017).",
        beforeText: "Previous paragraph text [19].",
        llmBeforeText: "Previous paragraph text.",
      },
      {
        // 同一論文・同一セクションの別段落（別々の ID が付き、個別に解決できること）
        n: 2,
        articleId: "Petrocelli2023",
        label: "Petrocelli2023",
        score: 0.025,
        ranking: "hybrid",
        cited: false,
        title: "SECRET-TITLE-ONE",
        authors: "SECRET-AUTHOR-ONE, Second Author",
        year: "2023",
        journal: "SECRET-JOURNAL-ONE",
        doi: "10.1000/secret-doi-1",
        sourceUrl: "https://example.org/secret-url-1",
        articleType: "original",
        section: "3. Results",
        subsection: "3.2. OA comparison",
        sectionGroup: "results",
        paragraphIndex: 2,
        totalParagraphs: 4,
        text: "OA chondrocytes showed lower OXTR mRNA (n = 12, p < 0.01) [23].",
      },
      {
        n: 3,
        articleId: "Santos2018",
        label: "Santos2018",
        score: 0.02,
        ranking: "text_match",
        cited: false,
        title: "SECRET-TITLE-TWO",
        authors: "SECRET-AUTHOR-TWO",
        year: "2018",
        journal: "SECRET-JOURNAL-TWO",
        doi: "10.1000/secret-doi-2",
        sourceUrl: "",
        articleType: "original",
        section: "4. Discussion",
        subsection: "",
        sectionGroup: "discussion",
        paragraphIndex: 1,
        totalParagraphs: 8,
        text: "Unselected discussion passage.",
      },
    ],
  };

  const withPrompt = formatCopyContext(sample, new Set([1, 2]), { includePrompt: true });

  // 必須 5 項目（段落ID・論文ラベル・論文種別・セクション種別・本文）が含まれ、同一論文・同一セクションの 2 段落が別 ID になる
  assert.match(withPrompt, /## Question\n\n軟骨細胞でのOXTR発現は？/);
  assert.match(withPrompt, /^\[S1\] Petrocelli2023 \| Original \| Results\n\[Previous ¶\] Previous paragraph text\.\n\n\[Matched ¶\] Primary human chondrocytes expressed OXTR as shown by Wu et al\. \(2017\)\./m);
  assert.match(withPrompt, /^\[S2\] Petrocelli2023 \| Original \| Results\nOA chondrocytes showed lower OXTR mRNA \(n = 12, p < 0\.01\) \[23\]\./m);
  assert.doesNotMatch(withPrompt, /\[S3\]/);

  // 不要な書誌メタデータ・検索クエリ・フォルダ名は LLM 入力に含まれない
  for (const forbidden of [
    "SECRET-TITLE-ONE",
    "SECRET-AUTHOR-ONE",
    "SECRET-JOURNAL-ONE",
    "10.1000/secret-doi-1",
    "SECRET-ENGLISH-SEARCH-QUERY",
    "SECRET-FOLDER-NAME",
    "3.1. Chondrocytes",
    "¶1/4",
  ]) {
    assert.ok(!withPrompt.includes(forbidden), `unexpected metadata leaked into LLM prompt: ${forbidden}`);
  }

  // 一方、元データ（ビューア用）と保存用 Markdown には書誌情報と原文が維持される
  assert.equal(sample.sources[0].title, "SECRET-TITLE-ONE");
  assert.equal(sample.sources[0].text, "Primary human chondrocytes expressed OXTR [20] as shown by Wu et al. (2017).");

  // 回答指示の引用例が実際の回答パーサーで解釈でき、同一論文・同一セクションの S1/S2 が別々に解決される
  const parsedExamples = citedPassages(QA_INSTRUCTIONS);
  assert.deepEqual([...parsedExamples].sort((a, b) => a - b), [1, 2]);
  const byN = new Map(sample.sources.map((s) => [s.n, s]));
  assert.equal(byN.get(1)?.subsection, "3.1. Chondrocytes");
  assert.equal(byN.get(2)?.subsection, "3.2. OA comparison");

  const passagesOnly = formatCopyContext(sample, new Set([3]), { includePrompt: false });
  assert.doesNotMatch(passagesOnly, /## Question/);
  assert.equal(passagesOnly, "[S3] Santos2018 | Original | Discussion\nUnselected discussion passage.");

  assert.ok(estimateTokens(withPrompt) > 100);
});

test("extractCorpusPassages translates Japanese questions only", async () => {
  const asked: string[] = [];
  const services = {
    translateToEnglish: async (text: string) => {
      asked.push(text);
      return "Direct Boil-LAMP swab";
    },
  };
  const options = { mode: "keyword" as const, topK: 3, translate: true };
  const en = await extractCorpusPassages(["Mikita2014"], "Direct Boil-LAMP swab", options, services);
  assert.deepEqual(asked, []);
  assert.equal(en.enQuery, "Direct Boil-LAMP swab");

  const ja = await extractCorpusPassages(["Mikita2014"], "スワブの検出感度は？", options, services);
  assert.deepEqual(asked, ["スワブの検出感度は？"]);
  assert.equal(ja.enQuery, "Direct Boil-LAMP swab");

  await extractCorpusPassages(["Mikita2014"], "スワブ LAMP", { ...options, translate: false }, services);
  assert.equal(asked.length, 1);
});

test("the Obsidian record holds the question and passages, without an answer section", async () => {
  const result = await extractCorpusPassages(
    ["Mikita2014"], '"Direct Boil-LAMP" swab', { mode: "keyword", topK: 5, perPaper: 5, contextWindow: 1, scopeLabel: "Folder: general" },
  );
  const source = result.sources.find((s) => s.beforeText || s.afterText);
  assert.ok(source);
  const md = sessionMarkdown({ ...result, sources: [source] }, new Date(2026, 11, 21, 9, 5));
  assert.match(md, /^---\n\n## Q: "Direct Boil-LAMP" swab\n/);
  assert.match(md, /\*Date: 2026-12-21 09:05\*/);
  assert.match(md, /\*Scope: Folder: general\*/);
  assert.match(md, /### Passages \(1\)/);
  assert.ok(md.includes(`[Matched ¶] ${source.text}`));
  assert.doesNotMatch(md, /### Answer|\*Model:/);
});
