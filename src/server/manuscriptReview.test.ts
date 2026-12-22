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
// 動いているローカルの埋め込みサーバーを使わない。ベクトルは必要なテストで渡す。
process.env.EMBED_PROVIDER = "openai";
after(() => fs.rmSync(testDirectory, { recursive: true, force: true }));

const { PATHS } = await import("./config.js");
const { collectManuscriptEvidence, parseReviewRequest } = await import("./manuscriptReview.js");
const { loadLiterature, retrieveLiterature } = await import("./literatureEvidence.js");
const { writeLibrary } = await import("./library.js");
const { manuscriptPrompt } = await import("../shared/manuscriptPrompt.js");

const passage = "Implant wear was observed in 4 of 20 hips after example surgery.";
fs.mkdirSync(PATHS.articleOutputDir, { recursive: true });
fs.writeFileSync(path.join(PATHS.articleOutputDir, "Doe2020.json"), JSON.stringify({
  id: "Doe2020", title: "Example implant outcomes", authors: ["Jane Doe"], year: "2020", doi: "10.1234/example", createdAt: "", articleType: "original",
  sections: [{ title: "Results", type: "results", paragraphs: [passage], subsections: [] }],
}));

// 原稿のフォルダ「Fixture」に論文を入れる。
const fileInFolder = (...ids: string[]) => writeLibrary({
  folders: [{ id: "F1", name: "Fixture", parentId: null, createdAt: "" }, { id: "F2", name: "Child", parentId: "F1", createdAt: "" }],
  assignments: Object.fromEntries(ids.map((id) => [id, "F1"])),
});
fileInFolder("Doe2020");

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
  collectManuscriptEvidence(parseReviewRequest({ manuscript, mode, scope, location, folderId: "F1" }));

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
  assert.ok(prompt.includes("[P1.S1] Implant wear occurs after example surgery (1, 2).\n- 引用 [1] の抜粋: E1\n- 引用 [2] の抜粋: なし（この原稿のフォルダにない）"));
  assert.ok(prompt.includes("[P1.S3] We tested this.\n- 引用: なし"));
  assert.ok(prompt.includes("- [2] Roe R. Missing work. J Test. 2021;1:1-2.（この原稿のフォルダにない）"));
  assert.ok(prompt.includes(`[E1] 引用文献 [1] | 結果 | Results\n${passage}`));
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
  assert.ok(draft.includes("[E1] 関連文献: Example implant outcomes, 2020 | 結果 | Results"));
});

test("accepts one Word paragraph of the section for the mode", () => {
  const parse = (location?: string) => parseReviewRequest({ manuscript, mode: "intro_fact_check", scope: "cited_only", location, folderId: "F1" }).location;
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

// 1 本の論文を article_sets に置き、同じ検索語で返る抜粋の節を見る。
const sectionsFound = (id: string, articleType: string, sections: [string, string][]) => {
  const doi = `10.1234/${id.toLowerCase()}`;
  const file = path.join(PATHS.articleOutputDir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({
    id, title: `Graft study ${id}`, authors: ["Jane Doe"], year: "2020", doi, createdAt: "", articleType,
    sections: sections.map(([type, title], i) => ({ title, type, paragraphs: [`Graft resorption statement number ${i}.`], subsections: [] })),
  }));
  try {
    const result = retrieveLiterature(loadLiterature(), {
      request_id: "R", claim_id: "C", query: "graft resorption statement", cited_source_ids: ["1"], mode: "verify_cited_sources",
    }, { 1: `doi:${doi}` });
    assert.equal(result.source_checks[0].article_id, id);
    return result.evidence.map((record) => record.locator.section).sort();
  } finally {
    fs.rmSync(file);
  }
};

test("checks a citation against the study's own Results and Methods, not its Introduction or Discussion", () => {
  const imrad: [string, string][] = [["abstract", "Abstract"], ["intro", "Introduction"], ["methods", "Methods"], ["results", "Results"], ["discussion", "Discussion"], ["conclusion", "Conclusion"]];
  assert.deepEqual(sectionsFound("Imrad2020", "original", imrad), ["Methods", "Results"]);
  assert.deepEqual(sectionsFound("Systematic2020", "review", imrad), ["Methods", "Results"]);
  // 見出しが内容名だけの雑誌。最初の無題の節（Other）は Introduction。
  assert.deepEqual(sectionsFound("Descriptive2020", "original", [
    ["abstract", "Abstract"], ["other", "Other"], ["other", "Patient Selection"], ["other", "Graft Outcomes"], ["discussion", "Discussion"], ["other", "Closing"],
  ]), ["Graft Outcomes", "Patient Selection"]);
});

test("treats the second use of a Methods heading as Results", () => {
  assert.deepEqual(sectionsFound("Repeated2020", "original", [
    ["methods", "Patients"], ["methods", "Evaluation"], ["methods", "Statistics"], ["methods", "Evaluation"], ["results", "Survivorship"], ["figure", "Figure 1"],
  ]), ["Evaluation", "Figure 1", "Patients", "Survivorship"]);
});

test("falls back when a cited work has no Results section", () => {
  assert.deepEqual(sectionsFound("Narrative2020", "review", [["abstract", "Abstract"], ["intro", "Introduction"], ["other", "Graft Biology"], ["conclusion", "Conclusion"]]),
    ["Conclusion", "Graft Biology", "Introduction"]);
  assert.deepEqual(sectionsFound("Abstract2020", "original", [["abstract", "Abstract"]]), ["Abstract"]);
  assert.deepEqual(sectionsFound("Partial2020", "original", [["abstract", "Abstract"], ["intro", "Introduction"], ["discussion", "Discussion"]]), ["Abstract"]);
});

test("removes the cited paper's own reference numbers from the excerpt", () => {
  const before = "Graft resorption occurred in 4 of 20 hips [9, 20], as in the range [55-100].";
  const dir = path.join(testDirectory, "article-json", "articles");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "10-1234-marked.json");
  const mark = (text: string) => ({ type: "xref", refType: "bibr", span: [before.indexOf(text), before.indexOf(text) + text.length] });
  fs.writeFileSync(file, JSON.stringify({
    id: "10-1234-marked", aliases: [], meta: { title: "Marked graft study", doi: "10.1234/marked", authors: [], year: 2020 },
    classification: { articleType: "original" }, warnings: [], source: { flavor: "jats", file: "marked.xml", sha256: "x", parsedAt: "" }, abstract: [], figures: [], tables: [], references: [],
    sections: [{ id: "s1", title: "Results", level: 1, type: "results", sections: [], paragraphs: [
      { id: "s1-p1", text: before, marks: [mark("9"), mark("20]")].map((m, i) => i ? { ...m, span: [m.span[0], m.span[1] - 1] } : m), refIds: [], figIds: [], tableIds: [], sentences: [] },
    ] }],
  }));
  try {
    const { evidence } = retrieveLiterature(loadLiterature(), {
      request_id: "R", claim_id: "C", query: "graft resorption hips", cited_source_ids: ["1"], mode: "verify_cited_sources",
    }, { 1: "doi:10.1234/marked" });
    assert.deepEqual(evidence.map((record) => record.excerpt), ["Graft resorption occurred in 4 of 20 hips, as in the range [55-100]."]);
  } finally {
    fs.rmSync(file);
  }
});

test("finds a reworded result by meaning, and says when embeddings are missing", async () => {
  const file = path.join(PATHS.articleOutputDir, "Meaning2020.json");
  const reworded = "Wear was greater when the cup was placed steeply.";
  fs.writeFileSync(file, JSON.stringify({
    id: "Meaning2020", title: "Cup position study", authors: ["Jane Doe"], year: "2020", doi: "10.1234/meaning", createdAt: "", articleType: "original",
    sections: [{ title: "Results", type: "results", paragraphs: [`Surgery time was recorded. ${"Other data. ".repeat(320)}`, reworded, `Follow-up was complete. ${"Other data. ".repeat(320)}`], subsections: [] }],
  }));
  fileInFolder("Doe2020", "Meaning2020");
  try {
    const request = parseReviewRequest({
      mode: "intro_fact_check", scope: "cited_only", location: "P1", folderId: "F1",
      manuscript: { title: "M", notes: [], references: { 1: "doi:10.1234/meaning" }, sections: { intro: [block("P1", ["Inclined sockets erode (1).", ["1"]], ["We tested this.", []])] } },
    });
    const embedded: string[] = [];
    const services = {
      embedQuery: async (text: string) => { embedded.push(text); return [1, 0]; },
      passageVectors: async () => (_section: string, text: string) => [text === reworded ? [1, 0.1] : [0, 1]],
    };
    const found = await collectManuscriptEvidence(request, services);
    assert.equal(found.evidence[0].excerpt, reworded);
    assert.equal(found.evidence.length, 2);
    assert.deepEqual(embedded, ["Inclined sockets erode (1)."]);

    assert.notEqual((await collectManuscriptEvidence(request, undefined)).evidence[0].excerpt, reworded);
    const missing = await collectManuscriptEvidence(request, { ...services, passageVectors: async () => { throw new Error("down"); } });
    assert.ok(missing.notes.some((note) => note.startsWith("No embeddings for Meaning2020.")));
    const down = await collectManuscriptEvidence(request, { ...services, embedQuery: async () => { throw new Error("down"); } });
    assert.ok(down.notes.some((note) => note.startsWith("The local embedding server is unavailable.")));
  } finally {
    fileInFolder("Doe2020");
    fs.rmSync(file);
  }
});

test("searches only the folder of the manuscript, and names a cited paper filed elsewhere", async () => {
  const file = path.join(PATHS.articleOutputDir, "Outside2020.json");
  fs.writeFileSync(file, JSON.stringify({
    id: "Outside2020", title: "Implant wear elsewhere", authors: ["Jane Doe"], year: "2020", doi: "10.1234/outside", createdAt: "", articleType: "original",
    sections: [{ title: "Results", type: "results", paragraphs: ["Implant wear occurred after example surgery elsewhere."], subsections: [] }],
  }));
  const request = parseReviewRequest({
    mode: "intro_fact_check", scope: "cited_and_related", location: "P1", folderId: "F1",
    manuscript: { title: "M", notes: [], references: { 1: "doi:10.1234/outside" }, sections: { intro: [block("P1", ["Implant wear occurs after example surgery (1).", ["1"]])] } },
  });
  const asked: [string, boolean | undefined][] = [];
  const services = {
    embedQuery: async () => [1, 0],
    passageVectors: async (id: string, cachedOnly?: boolean) => { asked.push([id, cachedOnly]); return undefined; },
  };
  try {
    const review = await collectManuscriptEvidence(request, services);
    assert.deepEqual(review.evidence.map((record) => record.article_id), ["Doe2020"]);
    assert.deepEqual(review.targets[0].source_checks.map((check) => check.status), ["not_indexed"]);
    assert.deepEqual(asked, [["Doe2020", true]]);
    assert.ok(review.notes.some((note) => note.startsWith('Citation [1] is in the library but not in the folder "Fixture".')));
    assert.ok(review.notes.some((note) => note.startsWith("1 papers in the folder have no embeddings yet")));
  } finally {
    fs.rmSync(file);
  }
  await assert.rejects(collectManuscriptEvidence({ ...request, folderId: "Gone" }), /folder was not found/);
  assert.throws(() => parseReviewRequest({ manuscript, mode: "intro_fact_check", scope: "cited_only", location: "P1" }), /Choose the library folder/);
});

test("reuses the loaded literature until a file changes", () => {
  const first = loadLiterature().sources;
  assert.equal(loadLiterature().sources[0], first[0]);
  const file = path.join(PATHS.articleOutputDir, "Added2020.json");
  fs.writeFileSync(file, JSON.stringify({ id: "Added2020", title: "Added", authors: [], year: "2020", doi: "10.1234/added", createdAt: "", sections: [] }));
  try {
    assert.ok(loadLiterature().sources.some((source) => source.id === "Added2020"));
  } finally {
    fs.rmSync(file);
  }
  assert.ok(!loadLiterature().sources.some((source) => source.id === "Added2020"));
});

test("returns all Results text of a cited paper with short Results, even where no word matches", () => {
  const file = path.join(PATHS.articleOutputDir, "Short2020.json");
  const survival = "Kaplan-Meier analysis showed 86% at five years.";
  fs.writeFileSync(file, JSON.stringify({
    id: "Short2020", title: "Short report", authors: ["Jane Doe"], year: "2020", doi: "10.1234/short", createdAt: "", articleType: "original",
    sections: [{ title: "Results", type: "results", paragraphs: ["Walking distance improved.", "Implant position was measured.", "Implant score improved.", "Implant loosening was rare.", survival], subsections: [] }],
  }));
  try {
    const { evidence } = retrieveLiterature(loadLiterature(), {
      request_id: "R", claim_id: "C", query: "implant outcomes were good", cited_source_ids: ["1"], mode: "verify_cited_sources",
    }, { 1: "doi:10.1234/short" });
    assert.equal(evidence.length, 5);
    assert.ok(evidence.some((record) => record.excerpt === survival));
  } finally {
    fs.rmSync(file);
  }
});

test("gives Results text room before a second Methods paragraph or figure legend", () => {
  const paragraph = (type: string, n: number): [string, string] => [type, `${type} ${n}`];
  assert.deepEqual(sectionsFound("Crowded2020", "original", [
    ...[1, 2, 3, 4].map((n) => paragraph("methods", n)), ...[1, 2, 3].map((n) => paragraph("results", n)),
  ]), ["methods 1", "results 1", "results 2", "results 3"]);
  assert.deepEqual(sectionsFound("Figures2020", "original", [
    ...[1, 2].map((n) => paragraph("results", n)), ...[1, 2, 3, 4].map((n) => paragraph("figure", n)),
  ]).filter((title) => title.startsWith("results")), ["results 1", "results 2"]);
  assert.equal(sectionsFound("MethodsOnly2020", "original", [1, 2, 3].map((n) => paragraph("methods", n))).length, 3);
});
