import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { PATHS } from "./config.js";
import { readManuscript } from "./manuscriptDocx.js";
import { parseReviewRequest } from "./manuscriptReview.js";

// "*text" は太字の段落、"a|b" は 1 行の表。Word ファイルは標準ライブラリの zipfile で作る。
const WRITE_DOCX = `
import io, sys, zipfile
def p(t):
    bold = '<w:rPr><w:b/></w:rPr>' if t.startswith('*') else ''
    return f'<w:p><w:r>{bold}<w:t xml:space="preserve">{t.lstrip("*")}</w:t></w:r></w:p>'
def part(t):
    return '<w:tbl><w:tr>' + ''.join(f'<w:tc>{p(c)}</w:tc>' for c in t.split('|')) + '</w:tr></w:tbl>' if '|' in t else p(t)
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as z:
    z.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + ''.join(map(part, sys.argv[1:])) + '</w:body></w:document>')
sys.stdout.buffer.write(out.getvalue())
`;
const docx = (...parts: string[]) => execFileSync(PATHS.manuscriptPython, ["-X", "utf8", "-c", WRITE_DOCX, ...parts]);

test("extracts the review sections, sentences and citations of a Word manuscript", async () => {
  const manuscript = await readManuscript(docx(
    "Title", "*Abstract", "*Background:", "Abstract text.", "*Results:", "Abstract result.",
    "*Introduction", "Known (1, 3-5). Unknown so far.", "*Methods", "*Patients", "Patients were seen.", "*Results", "It improved.",
    "*Discussion", "It agrees (2).", "*Limitations", "One centre.", "*Conclusion", "It works.", "*Funding", "None.",
    "*References", ...[1, 2, 3, 4, 5].map((n) => `${n}. Author A. Title ${n}. J Test. 2020;1:1-2.`),
    "*Tables", "Table 1. Groups", "Age|30", "Mean values.", "*Figure legends", "Figure 1. Flow.",
  ));
  assert.equal(manuscript.title, "Title");
  assert.deepEqual(manuscript.notes, []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(manuscript.sections).map(([name, blocks]) => [name, blocks.map((b) => [b.location, b.text])])), {
      intro: [["P8", "Known (1, 3-5). Unknown so far."]], methods: [["P11", "Patients were seen."]], results: [["P13", "It improved."]],
      discussion: [["P15", "It agrees (2)."], ["P17", "One centre."]], conclusion: [["P19", "It works."]],
      tables: [["P29", "Table 1. Groups"], ["T1R1", "Age | 30"], ["P30", "Mean values."]], figures: [["P32", "Figure 1. Flow."]],
    },
  );
  assert.deepEqual(manuscript.sections.intro?.[0].sentences, [
    { text: "Known (1, 3-5).", citations: ["1", "3", "4", "5"] }, { text: "Unknown so far.", citations: [] },
  ]);
  assert.equal(manuscript.references["2"], "Author A. Title 2. J Test. 2020;1:1-2.");
  assert.deepEqual(parseReviewRequest({ manuscript, mode: "discussion_verify", folderId: "F1", scope: "cited_only", location: "P15" }).manuscript, manuscript);
});

test("reports conversion warnings and unreadable files", async () => {
  const { notes } = await readManuscript(docx("Title", "*Introduction", "Known [1].", "*Tables", "Stray.", "*References", "1. A."));
  assert.ok(notes.includes('Skipped paragraphs: P5 "Stray."'));
  assert.ok(notes.includes("No results section at the top level"));
  await assert.rejects(readManuscript(Buffer.from("no")), /Not a Word \.docx file/);
});
