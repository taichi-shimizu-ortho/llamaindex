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

const { PATHS } = await import("./config.js");
const { collectManuscriptEvidence, parseReviewRequest } = await import("./manuscriptReview.js");
const { retrieveLiterature } = await import("./literatureEvidence.js");
const { manuscriptPrompt } = await import("../shared/manuscriptPrompt.js");

const passage = "Implant wear was observed in 4 of 20 hips after example surgery.";
fs.mkdirSync(PATHS.articleOutputDir, { recursive: true });
fs.writeFileSync(path.join(PATHS.articleOutputDir, "Doe2020.json"), JSON.stringify({
  id: "Doe2020", title: "Example implant outcomes", authors: ["Jane Doe"], year: "2020", doi: "10.1234/example", createdAt: "",
  sections: [{ title: "Results", type: "results", paragraphs: [passage], subsections: [] }],
}));

const block = (location: string, ...sentences: [string, string[]][]) => ({
  location, text: sentences.map(([text]) => text).join(" "), sentences: sentences.map(([text, citations]) => ({ text, citations })),
});
const manuscript = {
  title: "Fixture", notes: ["A warning."],
  references: { 1: "Doe J. Example implant outcomes. J Test. 2020;1:1-2. doi:10.1234/example", 2: "Roe R. Missing work. J Test. 2021;1:1-2.", 3: "Unused." },
  sections: {
    intro: [
      block("P1", ["Implant wear occurs after example surgery (1, 2).", ["1", "2"]], ["Implant wear matters (1).", ["1"]], ["We tested this.", []]),
      block("P2", ["Other.", []]),
    ],
    results: [block("P3", ["Implant wear occurred in 5 hips.", []])],
    discussion: [block("P4", ["Implant wear was common (1).", ["1"]])],
  },
};
const collect = (mode: string, location: string, scope = "cited_only") =>
  collectManuscriptEvidence(parseReviewRequest({ manuscript, mode, scope, location }));

test("collects the passages of the cited works for each sentence, without calling a model", async () => {
  const review = await collect("intro_fact_check", "P1");
  assert.deepEqual(review.targets.map((target) => [target.location, target.search_status, target.evidence_ids]), [
    ["P1.S1", "evidence_returned", ["E1"]], ["P1.S2", "evidence_returned", ["E1"]], ["P1.S3", "not_searched", []],
  ]);
  assert.deepEqual(review.targets[0].source_checks.map((check) => check.status), ["resolved", "not_indexed"]);
  assert.deepEqual(review.evidence.map((record) => [record.evidence_id, record.source_id, record.excerpt]), [["E1", "1", passage]]);
  assert.deepEqual(Object.keys(review.references), ["1", "2"]);
  assert.deepEqual(review.study, []);
  assert.ok(review.notes.includes("A warning."));
});

test("writes a prompt whose labels match the passages on screen", async () => {
  const review = await collect("intro_fact_check", "P1");
  const prompt = manuscriptPrompt(review);
  assert.ok(prompt.includes("[P1.S1] Implant wear occurs after example surgery (1, 2).\n- 引用: [1] [2]\n- 引用文献の抜粋: E1"));
  assert.ok(prompt.includes("[P1.S3] We tested this.\n- 引用: なし"));
  assert.ok(prompt.includes("- [2] Roe R. Missing work. J Test. 2021;1:1-2.（手元のライブラリにない）"));
  assert.ok(prompt.includes(`[E1] 引用文献 [1] | Results\n${passage}`));
  assert.equal(prompt.split(passage).length, 2);
  assert.ok(!prompt.includes("## 研究データ（"));

  const single = manuscriptPrompt(review, "P1.S3");
  assert.ok(single.includes("段落 P1 の全文"));
  assert.ok(single.includes("[P1.S3]") && !single.includes("[P1.S1]"));
  assert.ok(!single.includes(passage));
});

test("adds the study data for the Discussion and related passages for a draft", async () => {
  const check = manuscriptPrompt(await collect("discussion_verify", "P4"));
  assert.ok(check.includes("### results\n\n[P3] Implant wear occurred in 5 hips."));
  const review = await collect("discussion_draft", "P3");
  assert.deepEqual(review.evidence.map((record) => record.retrieval_origin), ["broader_search"]);
  const draft = manuscriptPrompt(review);
  assert.ok(draft.includes("### Results の段落\n\n[P3] Implant wear occurred in 5 hips.\n- 関連文献の抜粋: E1"));
  assert.ok(draft.includes("[E1] 関連文献: Example implant outcomes, 2020 | Results"));
});

test("accepts one Word paragraph of the section for the mode", () => {
  const parse = (location?: string) => parseReviewRequest({ manuscript, mode: "intro_fact_check", scope: "cited_only", location }).location;
  assert.equal(parse("P2"), "P2");
  for (const location of [undefined, "", "P3", "P99"]) assert.throws(() => parse(location), /Choose one Word paragraph/);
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
