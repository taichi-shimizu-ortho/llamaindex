import assert from "node:assert/strict";
import { test } from "node:test";
import {
  citationSectionLabel,
  expandPassageCitations,
  formatPassageId,
  llmSectionLabel,
  parsePassageCitations,
  passageCitationLabel,
  type CitationSourceLike,
} from "./citationLabel.js";

test("citationSectionLabel and llmSectionLabel map section groups accurately", () => {
  assert.equal(citationSectionLabel({ section: "1. Introduction", sectionGroup: "intro" }), "Intro");
  assert.equal(llmSectionLabel({ section: "1. Introduction", sectionGroup: "intro" }), "Introduction");
  assert.equal(citationSectionLabel({ section: "2. Materials and Methods", sectionGroup: "methods" }), "Methods");
  assert.equal(llmSectionLabel({ section: "3.2. Expression of OXTR in primary chondrocytes", sectionGroup: "results" }), "Results");
  assert.equal(llmSectionLabel({ section: "4. Discussion", sectionGroup: "discussion" }), "Discussion");
  assert.equal(llmSectionLabel({ section: "Conclusions", sectionGroup: "conclusion" }), "Conclusion");
  assert.equal(llmSectionLabel({ section: "Oxytocin and bone metabolism", sectionGroup: "review" }), "Review");
  assert.equal(citationSectionLabel({ section: "Fig. 2A Expression of OXTR", sectionGroup: "figure" }), "Figure 2A");
  assert.equal(llmSectionLabel({ section: "Fig. 2A Expression of OXTR", sectionGroup: "figure" }), "Figure");
  assert.equal(citationSectionLabel({ section: "Table 1 Baseline characteristics", sectionGroup: "table" }), "Table 1");
  assert.equal(llmSectionLabel({ section: "Table 1 Baseline characteristics", sectionGroup: "table" }), "Table");
  assert.equal(citationSectionLabel({ section: "Abstract", sectionGroup: "other" }), "Abstract");
  assert.equal(llmSectionLabel({ section: "Abstract", sectionGroup: "other" }), "Abstract");
  assert.equal(citationSectionLabel({ section: "1. Background overview", sectionGroup: "other" }), "Background overview");
  assert.equal(
    citationSectionLabel({ section: "A very long miscellaneous heading that exceeds twenty four characters", sectionGroup: "other" }),
    "Other",
  );
  assert.equal(formatPassageId(1), "S1");
  assert.equal(formatPassageId(12), "S12");
});

test("parsePassageCitations handles single, multi, padded, and ignores non-S brackets", () => {
  assert.deepEqual([...parsePassageCitations("主張A [S1]。主張B [S02, S10; S12]。論文内番号 [20] (23)。")].sort((a, b) => a - b), [1, 2, 10, 12]);
});

test("expandPassageCitations replaces S-numbers with AuthorYear Section and deduplicates within brackets", () => {
  const sources: CitationSourceLike[] = [
    { n: 2, label: "Roux2020", section: "Introduction", sectionGroup: "intro" },
    { n: 8, label: "Roux2023", section: "Discussion", sectionGroup: "discussion" },
    { n: 10, label: "Wu2017", section: "3.1. Chondrocytes", sectionGroup: "results" },
    { n: 12, label: "Wu2017", section: "3.2. SW1353 cells", sectionGroup: "results" },
    { n: 13, label: "Breuil2021", section: "Osteoblasts", sectionGroup: "review" },
  ];

  assert.equal(passageCitationLabel(sources[2]), "Wu2017 Results");

  const answer = [
    "軟骨細胞での発現が報告されています。[S10, S12]",
    "考察でも同じ所見を引用しています。[S8, S10, S12]",
    "序論と総説にも記載があります。[S2, S13]",
    "未知の参照番号 [S99] や論文内引用 [12] はそのまま。",
  ].join("\n");

  const expanded = expandPassageCitations(answer, sources);
  assert.equal(
    expanded,
    [
      "軟骨細胞での発現が報告されています。[Wu2017 Results]",
      "考察でも同じ所見を引用しています。[Roux2023 Discussion; Wu2017 Results]",
      "序論と総説にも記載があります。[Roux2020 Intro; Breuil2021 Review]",
      "未知の参照番号 [S99] や論文内引用 [12] はそのまま。",
    ].join("\n"),
  );
});
