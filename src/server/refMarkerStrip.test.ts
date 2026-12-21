import assert from "node:assert/strict";
import { test } from "node:test";
import type { InlineMark } from "article-ingest/types";
import { stripStructuredNumericRefMarkers } from "./refMarkerStrip.js";

function mark(text: string, needle: string, refType: string, fromIndex = 0): InlineMark {
  const start = text.indexOf(needle, fromIndex);
  assert.ok(start >= 0, `needle not found: ${needle}`);
  return { type: "xref", refType, span: [start, start + needle.length] };
}

test("removes structured numeric bibr markers in brackets and bare superscripts safely", () => {
  const bracketed = "High-impact sports like soccer [6, 28, 36]. Muscle size [8, 9, 19–21] increased by 15% (p < 0.01).";
  const bracketMarks: InlineMark[] = [
    mark(bracketed, "6", "bibr"),
    mark(bracketed, "28", "bibr"),
    mark(bracketed, "36", "bibr"),
    mark(bracketed, "8, 9, 19–21", "bibr"),
  ];
  assert.equal(
    stripStructuredNumericRefMarkers(bracketed, bracketMarks),
    "High-impact sports like soccer. Muscle size increased by 15% (p < 0.01).",
  );

  const bare = "Complications (6%–37%). 8 However, surface. 3 , 4 , 5 Recent studies of arthroplasty 1 , 2 report similar outcomes.";
  const bareMarks: InlineMark[] = [
    mark(bare, " 8 ", "bibr"),
    mark(bare, " 3 ", "bibr"),
    mark(bare, "4 ", "bibr"),
    mark(bare, "5 ", "bibr"),
    mark(bare, " 1 ", "bibr"),
    mark(bare, "2 ", "bibr"),
  ];
  assert.equal(
    stripStructuredNumericRefMarkers(bare, bareMarks),
    "Complications (6%–37%). However, surface. Recent studies of arthroplasty report similar outcomes.",
  );
});

test("preserves author-year citations, year-only bibr marks, figures/tables, and unmarked brackets", () => {
  const authorYear = "Members of this family (James et al., 1977; Gibson et al. 1995) and Clohisy et al. (2009) showed Table 1 and Fig. 2.";
  const marks: InlineMark[] = [
    mark(authorYear, "James et al., 1977", "bibr"),
    mark(authorYear, "1995", "bibr"),
    mark(authorYear, "2009", "bibr"),
    mark(authorYear, "1", "table"),
    mark(authorYear, "2", "fig"),
  ];
  assert.equal(stripStructuredNumericRefMarkers(authorYear, marks), authorYear);

  // 構造化マークが無いプレーンテキストの [20] や (23) は一律に削除しない
  const plain = "Chondrocytes expressed OXTR [20] at 10 nM (23) with n = 12 (p = 0.004).";
  assert.equal(stripStructuredNumericRefMarkers(plain, undefined), plain);
  assert.equal(stripStructuredNumericRefMarkers(plain, []), plain);

  // "Reference 12" のように文中の語として直接指す番号は保持する
  const referential = "Reference 12 reported a 2-fold increase in Oxtr mRNA.";
  assert.equal(stripStructuredNumericRefMarkers(referential, [mark(referential, "12", "bibr")]), referential);
});
