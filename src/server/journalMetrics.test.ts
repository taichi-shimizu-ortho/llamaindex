import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { buildJournalMetricsIndex, normalizeJournalName } from "./journalMetrics.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "journal-metrics-test-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("normalizeJournalName strips leading 'The', normalizes '&' and punctuation", () => {
  assert.equal(normalizeJournalName("The American Journal of Sports Medicine"), normalizeJournalName("American Journal of Sports Medicine"));
  assert.equal(normalizeJournalName("Bone & Joint Research"), normalizeJournalName("Bone and Joint Research"));
  assert.equal(normalizeJournalName("Journal of Orthopaedic Research®"), normalizeJournalName("Journal of Orthopaedic Research"));
  assert.equal(normalizeJournalName("Knee Surgery, Sports Traumatology, Arthroscopy"), normalizeJournalName("Knee Surgery Sports Traumatology Arthroscopy"));
});

test("loads CSV and supplements ISO abbreviations from journals.ts while preferring CSV values", () => {
  const csvPath = path.join(tmp, "journals.csv");
  const tsPath = path.join(tmp, "journals.ts");

  fs.writeFileSync(
    csvPath,
    [
      "journal,score,jif_quartile,note,openalex_display_name",
      'American Journal of Sports Medicine,5.8,Q1,JCR2026,The American Journal of Sports Medicine',
      'Arthroscopy: The Journal of Arthroscopic & Related Surgery,6.9,Q1,JCR2025,Arthroscopy The Journal of Arthroscopic and Related Surgery',
      '"Arthroscopy, Sports Medicine, and Rehabilitation",,,,Arthroscopy Sports Medicine and Rehabilitation',
      'Journal of Trauma and Acute Care Surgery,3.9,,,"The Journal of Trauma: Injury, Infection, and Critical Care"',
    ].join("\n"),
    "utf-8",
  );

  fs.writeFileSync(
    tsPath,
    `export const JOURNALS: JournalMeta[] = ${JSON.stringify([
      {
        id: "ajsm",
        title: "American Journal of Sports Medicine",
        pubmedQuery: "Am J Sports Med",
        impactFactor: 5.4,
        jifQuartile: "Q1",
      },
      {
        id: "arthroscopy",
        title: "Arthroscopy: The Journal of Arthroscopic & Related Surgery",
        pubmedQuery: "Arthroscopy",
        impactFactor: 6.9,
        jifQuartile: "Q1",
      },
    ])};`,
    "utf-8",
  );

  const index = buildJournalMetricsIndex({ csvPath, tsPath });

  // CSV 側の値（5.8 / JCR2026）が journals.ts の古い値（5.4）より優先され、ISO 略称にも引き継がれる
  assert.deepEqual(index.get(normalizeJournalName("The American Journal of Sports Medicine")), {
    impactFactor: 5.8,
    jifQuartile: "Q1",
    note: "JCR2026",
  });
  assert.deepEqual(index.get(normalizeJournalName("Am J Sports Med")), {
    impactFactor: 5.8,
    jifQuartile: "Q1",
    note: "JCR2026",
  });

  // pubmedQuery の略称 "Arthroscopy" で照合できる
  assert.deepEqual(index.get(normalizeJournalName("Arthroscopy")), {
    impactFactor: 6.9,
    jifQuartile: "Q1",
    note: "JCR2025",
  });

  // Quartile なし・IF のみの雑誌
  assert.deepEqual(index.get(normalizeJournalName("The Journal of Trauma: Injury, Infection, and Critical Care")), {
    impactFactor: 3.9,
  });

  // IF・Quartile どちらも空の雑誌は登録しない
  assert.equal(index.get(normalizeJournalName("Arthroscopy, Sports Medicine, and Rehabilitation")), undefined);

  // 部分一致で別雑誌に誤マッチしない
  assert.equal(index.get(normalizeJournalName("Sports Medicine")), undefined);
});

test("returns an empty index when configured files do not exist", () => {
  const index = buildJournalMetricsIndex({
    csvPath: path.join(tmp, "missing.csv"),
    tsPath: path.join(tmp, "missing.ts"),
  });
  assert.equal(index.size, 0);
});
