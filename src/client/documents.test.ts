import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorYearLabel,
  cleanDoi,
  documentFolderIds,
  documentSourceLink,
  documentsInFolder,
  manuscriptArticles,
  unfiledArticles,
  zoteroFoldersOnly,
} from "./documents.js";
import type { ArticleSetSummary, LibraryState } from "./types.js";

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

test("uses Zotero collections exclusively for folders and keeps manuscripts separate", () => {
  const mk = (id: string, articleType: ArticleSetSummary["articleType"]): ArticleSetSummary => ({
    id,
    title: id,
    sourceUrl: "",
    chunkCount: 1,
    createdAt: "2026-01-01T00:00:00Z",
    articleType,
  });
  const sets = [mk("paper1", "original"), mk("paper2", "review"), mk("draft1", "manuscript")];
  const library: LibraryState = {
    folders: [
      { id: "z_hip", name: "hip radiology", parentId: null, createdAt: "2026-01-01", source: "zotero", zoteroKey: "HIP" },
      { id: "f_manual", name: "hip-radiology", parentId: null, createdAt: "2026-01-01" },
    ],
    assignments: {
      paper1: "z_hip",
      paper2: "f_manual",
      draft1: "z_hip",
    },
    zoteroFolders: {
      paper1: ["z_hip"],
    },
  };

  assert.deepEqual(zoteroFoldersOnly(library.folders).map((f) => f.id), ["z_hip"]);
  assert.deepEqual(documentFolderIds(library, "paper1"), ["z_hip"]);
  assert.deepEqual(documentFolderIds(library, "paper2"), []);
  assert.deepEqual(documentsInFolder(sets, library, "z_hip", true).map((s) => s.id), ["paper1"]);
  assert.deepEqual(unfiledArticles(sets, library).map((s) => s.id), ["paper2"]);
  assert.deepEqual(manuscriptArticles(sets).map((s) => s.id), ["draft1"]);
});
