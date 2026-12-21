import assert from "node:assert/strict";
import { test } from "node:test";
import { authorYearLabel, cleanDoi, documentSourceLink } from "./documents.js";

test("uses family names in archived author-year labels", () => {
  assert.equal(authorYearLabel({
    id: "rxfp1.Soh2012", year: "2012",
    authors: ["Soh, Yu May", "Tiwari, Anjana", "Mahendroo, Mala"],
  }), "Soh et al., 2012");
  assert.equal(authorYearLabel({
    id: "Example2026", year: "2026",
    authors: ["de Charleroy, Charles", "Ayanoğlu, Semih"],
  }), "de Charleroy & Ayanoğlu, 2026");
});

test("keeps family names in given-name-first records and handles suffixes", () => {
  assert.equal(authorYearLabel({
    id: "Example2026", year: "2026", authors: ["Nir Altschuler", "Alex Smith, Jr."],
  }), "Altschuler & Smith, 2026");
  assert.equal(authorYearLabel({ id: "Example2026", authors: [""] }), "Example2026");
});

test("documentSourceLink prefers normalized DOI and falls back to sourceUrl", () => {
  assert.equal(cleanDoi("https://doi.org/10.1177/0363546524123456"), "10.1177/0363546524123456");
  assert.equal(cleanDoi("doi: 10.1002/jor.25123"), "10.1002/jor.25123");
  assert.deepEqual(
    documentSourceLink({ doi: "https://doi.org/10.1177/0363546524123456", sourceUrl: "https://example.com/paper" }),
    { href: "https://doi.org/10.1177/0363546524123456", label: "doi:10.1177/0363546524123456", isDoi: true },
  );
  assert.deepEqual(
    documentSourceLink({ doi: "", sourceUrl: "https://example.com/paper" }),
    { href: "https://example.com/paper", label: "https://example.com/paper", isDoi: false },
  );
  assert.equal(documentSourceLink({ doi: "", sourceUrl: "" }), null);
});
