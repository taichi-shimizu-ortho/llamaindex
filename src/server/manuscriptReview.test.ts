import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "manuscript-review-test-"));
process.env.OBSIDIAN_DIR = testDirectory;
// 正本（article-ingest）も一時フォルダを見る。実データ（Dropbox の箱）を読まない。
process.env.ARTICLE_JSON_DATA_HOME = path.join(testDirectory, "article-json");
process.env.MANUSCRIPT_LITERATURE_FILE = "";
after(() => fs.rmSync(testDirectory, { recursive: true, force: true }));

const { parseReviewRequest, runManuscriptReview } = await import("./manuscriptReview.js");
const { retrieveLiterature } = await import("./literatureEvidence.js");

const original = "The sample claim uses the intended citation [4].";
const manuscript = {
  title: "Fixture",
  sections: { intro: [{ location: "P1", text: original, sentences: [{ text: original, citations: ["4"] }] }] },
  references: {},
  notes: [],
};

test("anchors source text and excludes invented citations and locators from a verdict", async () => {
  const request = parseReviewRequest({ manuscript, mode: "intro_fact_check", scope: "cited_only" });
  const result = await runManuscriptReview(request, async (_system, input) => {
    const planning = Boolean(JSON.parse(input).sentences);
    return {
      model: "fixture",
      text: JSON.stringify(planning ? {
        claims: [{
          location: "P1.S1", assertion: "A restatement", cited_source_ids: ["[4]", "99"],
          kind: "external", scope: "", query: "sample claim",
        }],
        excluded_locations: ["P999.S1"],
      } : {
        ledger: [{
          claim_id: "C1", verdict: "supported", rationale: "Invalid evidence references.",
          evidence_ids: ["E9999"], internal_locators: ["P9"], suggested_revision: null, candidate_evidence_ids: [],
        }],
        unresolved: [],
      }),
    };
  });

  const [claim] = result.ledger;
  assert.equal(claim.original_text, original);
  assert.equal(claim.assertion, "A restatement");
  assert.equal(claim.verdict, "not_verifiable");
  assert.deepEqual(claim.cited_source_ids, ["4"]);
  assert.deepEqual(claim.evidence_ids, []);
  assert.deepEqual(claim.internal_locators, []);
  assert.equal(result.retrievals[0].source_checks[0].status, "unmapped");
});

test("returns a discussion outline when there is no Results section", async () => {
  const request = parseReviewRequest({ manuscript, mode: "discussion_draft", scope: "cited_and_related" });
  const result = await runManuscriptReview(request, async () => {
    throw new Error("Unexpected model call");
  });
  assert.match(result.draft ?? "", /Discussion outline/);
  assert.deepEqual(result.support_map, []);
});

const refs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i + 1), `Reference ${i + 1}`]));

test("limits claims to the citations of their sentence and reports uncited claims as not searched", async () => {
  const request = parseReviewRequest({
    manuscript: {
      title: "Fixture", references: refs(4), notes: [],
      sections: { intro: [{
        location: "P1", text: "The first claim is cited (2, 3). The second claim is not.",
        sentences: [
          { text: "The first claim is cited (2, 3).", citations: ["2", "3"] }, { text: "The second claim is not.", citations: [] },
        ],
      }] },
    }, mode: "intro_fact_check", scope: "cited_only",
  });
  const claim = (location: string, cited: string[]) => ({
    location, assertion: location, cited_source_ids: cited, kind: "external", scope: "", query: "claim",
  });
  const result = await runManuscriptReview(request, async (_system, input) => ({
    model: "fixture",
    text: JSON.stringify(JSON.parse(input).sentences
      ? { claims: [claim("P1.S1", ["(2)", "3", "4"]), claim("P1.S2", [])], excluded_locations: [] }
      : { ledger: ["C1", "C2"].map((claim_id) => ({
        claim_id, verdict: "not_verifiable", rationale: "None.", evidence_ids: [], internal_locators: [], candidate_evidence_ids: [],
      })), unresolved: [] }),
  }));
  assert.deepEqual(result.ledger.map((row) => row.cited_source_ids), [["2", "3"], []]);
  assert.deepEqual(result.retrievals.map((row) => row.search_status), ["no_relevant_evidence", "not_searched"]);
  assert.deepEqual(result.unresolved.filter((item) => item.startsWith("C2")), ["C2: no citation mapped to this claim."]);
});

test("matches online-first years and omitted subtitles without guessing", () => {
  const source = (title: string, year: string) => ({
    id: "S", title, year, authors: ["Soshi Uchida"], doi: "10.1000/x", pmid: "",
    passages: [{ text: "Shelf graft outcome.", locator: { section: "Results", subsection: null, chunk_id: "1.0.1", paragraph: 1, page: null },
      type: "primary_result" as const, limitations: [], group: "results", terms: new Set(["shelf"]) }],
  });
  const status = (title: string, year: string, reference: string) => retrieveLiterature(
    { sources: [source(title, year)], abstractSources: [], errors: [] },
    { request_id: "R", claim_id: "C1", query: "shelf", cited_source_ids: ["1"], mode: "verify_cited_sources" }, { 1: reference },
  ).source_checks[0].status;
  const title = "Outcomes of endoscopic shelf acetabuloplasty";
  const cite = (author: string, name: string, year: string) => `${author} S, Mori T. ${name}. J Fixture. ${year};2(1):3-9.`;
  assert.equal(status(title, "2017", cite("Uchida", title, "2018")), "resolved");
  assert.equal(status(title, "2016", cite("Uchida", title, "2018")), "not_indexed");
  assert.equal(status(title, "2017", cite("Fawzy", title, "2018")), "not_indexed");
  assert.equal(status(`${title}: a survivorship study`, "2018", cite("Uchida", title, "2018")), "resolved");
  assert.equal(status(`${title}: a survivorship study`, "2018", cite("Uchida", `${title}: a systematic review`, "2018")), "not_indexed");
});
