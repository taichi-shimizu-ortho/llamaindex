import test from "node:test";
import assert from "node:assert/strict";
import { rankByBM25 } from "./passageRanking.js";
import { extractCorpusPassages } from "./corpusRag.js";
import { estimateTokens, formatCopyContext } from "../client/copyContext.js";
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
  assert.equal(kw.extractOnly, true);
  assert.equal(kw.searchMode, "keyword");
  assert.equal(kw.answer, "");
  assert.equal(kw.model, "");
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
  assert.equal(fallback.extractOnly, true);
  assert.equal(fallback.answer, "");
  assert.ok(fallback.sources.length >= 1);
  assert.ok(fallback.sources.some((s) => /PURE/i.test(s.text)));
});

test("formatCopyContext formats selected passages with AuthorYear Section tags and estimates tokens", () => {
  const sample: CorpusQueryResult = {
    scope: "corpus",
    scopeLabel: "Folder: general",
    articleIds: ["Mikita2014"],
    papers: [],
    skipped: [],
    originalQuery: "血液混入の影響は？",
    enQuery: "Effect of blood contamination",
    sectionGroups: [],
    topK: 15,
    perPaper: 3,
    answer: "",
    model: "",
    extractOnly: true,
    searchMode: "hybrid",
    sources: [
      {
        n: 1,
        articleId: "Mikita2014",
        label: "Mikita2014",
        score: 0.03,
        ranking: "hybrid",
        cited: false,
        title: "The Direct Boil-LAMP method",
        authors: "Kei Mikita, Takuya Maeda",
        year: "2014",
        journal: "Parasitology International",
        doi: "10.1016/j.parint.2014.07.007",
        sourceUrl: "",
        articleType: "original",
        section: "3. Results",
        subsection: "3.4. Effect of blood contamination",
        sectionGroup: "results",
        paragraphIndex: 2,
        totalParagraphs: 3,
        text: "PURE kit purification restored sensitivity.",
        beforeText: "Undiluted blood inhibited the reaction.",
      },
      {
        n: 2,
        articleId: "Mikita2014",
        label: "Mikita2014",
        score: 0.02,
        ranking: "text_match",
        cited: false,
        title: "The Direct Boil-LAMP method",
        authors: "Kei Mikita",
        year: "2014",
        journal: "Parasitology International",
        doi: "10.1016/j.parint.2014.07.007",
        sourceUrl: "",
        articleType: "original",
        section: "4. Discussion",
        subsection: "",
        sectionGroup: "discussion",
        paragraphIndex: 1,
        totalParagraphs: 8,
        text: "Unselected passage.",
      },
    ],
  };

  const withPrompt = formatCopyContext(sample, new Set([1]), { includePrompt: true });
  assert.match(withPrompt, /Question: 血液混入の影響は？/);
  assert.match(withPrompt, /Search query \(EN\): Effect of blood contamination/);
  assert.match(withPrompt, /\[AuthorYear Section\]/);
  assert.match(withPrompt, /\[Mikita2014 Results\] — The Direct Boil-LAMP method \(Original article, Kei Mikita et al\., 2014/);
  assert.match(withPrompt, /\[Previous ¶\] Undiluted blood inhibited the reaction\./);
  assert.match(withPrompt, /\[Matched ¶\] PURE kit purification restored sensitivity\./);
  assert.doesNotMatch(withPrompt, /\[Mikita2014 Discussion\]/);
  assert.doesNotMatch(withPrompt, /\[S1\]/);

  const passagesOnly = formatCopyContext(sample, new Set([2]), { includePrompt: false });
  assert.doesNotMatch(passagesOnly, /Question:/);
  assert.match(passagesOnly, /\[Mikita2014 Discussion\] — The Direct Boil-LAMP method/);

  assert.ok(estimateTokens(withPrompt) > 100);
});
