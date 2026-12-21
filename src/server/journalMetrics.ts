// pubmed-mcp 側の IF / JCR Quartile リスト（orthopedic_journals_with_issn.csv と web/lib/journals.ts）を
// 読み込み、論文のジャーナル名から Impact Factor と Quartile を引く。
// 似た名前の雑誌が多いため部分一致は使わず、記号・冠詞・&/and を吸収した完全一致のみで照合する。
import fs from "node:fs";
import type { JifQuartile, JournalMetrics } from "../shared/journalMetrics.js";
import { PATHS } from "./config.js";

const VALID_QUARTILES = new Set<JifQuartile>(["Q1", "Q2", "Q3", "Q4"]);

export function normalizeJournalName(value: string | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/^\s*the\s+/, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function parseQuartile(value: string | undefined): JifQuartile | undefined {
  const upper = (value ?? "").trim().toUpperCase();
  return VALID_QUARTILES.has(upper as JifQuartile) ? (upper as JifQuartile) : undefined;
}

function parseImpactFactor(value: string | number | undefined): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  const trimmed = (value ?? "").trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function parseCsvLine(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

interface RawJournalRecord {
  names: string[];
  metrics: JournalMetrics;
}

function parseMetricsCsv(text: string): RawJournalRecord[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idx = (name: string) => headers.indexOf(name);
  const iJournal = idx("journal");
  const iOpenAlex = idx("openalex_display_name");
  const iScore = idx("score");
  const iQuartile = idx("jif_quartile");
  const iNote = idx("note");
  if (iJournal < 0) return [];

  const records: RawJournalRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const impactFactor = iScore >= 0 ? parseImpactFactor(cols[iScore]) : undefined;
    const jifQuartile = iQuartile >= 0 ? parseQuartile(cols[iQuartile]) : undefined;
    const note = iNote >= 0 ? cols[iNote]?.trim() || undefined : undefined;
    if (impactFactor == null && !jifQuartile) continue;
    const names = [cols[iJournal], iOpenAlex >= 0 ? cols[iOpenAlex] : ""].map((s) => (s ?? "").trim()).filter(Boolean);
    if (!names.length) continue;
    records.push({
      names,
      metrics: {
        ...(impactFactor != null ? { impactFactor } : {}),
        ...(jifQuartile ? { jifQuartile } : {}),
        ...(note ? { note } : {}),
      },
    });
  }
  return records;
}

function parseJournalsTs(text: string): RawJournalRecord[] {
  // pubmed-mcp/web/lib/journals.ts の JOURNALS 配列リテラルから title / pubmedQuery（ISO略称）と指標を拾う。
  const match = text.match(/export\s+const\s+JOURNALS(?:\s*:\s*[^=]+)?\s*=\s*(\[[\s\S]*?\])\s*;/);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const records: RawJournalRecord[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const impactFactor = parseImpactFactor(typeof row.impactFactor === "number" || typeof row.impactFactor === "string" ? row.impactFactor : undefined);
    const jifQuartile = parseQuartile(typeof row.jifQuartile === "string" ? row.jifQuartile : undefined);
    if (impactFactor == null && !jifQuartile) continue;
    const names = [row.title, row.pubmedQuery]
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!names.length) continue;
    records.push({
      names,
      metrics: {
        ...(impactFactor != null ? { impactFactor } : {}),
        ...(jifQuartile ? { jifQuartile } : {}),
      },
    });
  }
  return records;
}

export function buildJournalMetricsIndex(options: { csvPath?: string; tsPath?: string }): Map<string, JournalMetrics> {
  const index = new Map<string, JournalMetrics>();
  const csvByPrimaryName = new Map<string, JournalMetrics>();

  // 1. CSV を優先ソースとして登録（score / jif_quartile / note / openalex_display_name）
  if (options.csvPath && fs.existsSync(options.csvPath)) {
    try {
      const records = parseMetricsCsv(fs.readFileSync(options.csvPath, "utf-8"));
      for (const rec of records) {
        const primaryKey = normalizeJournalName(rec.names[0]);
        if (primaryKey) csvByPrimaryName.set(primaryKey, rec.metrics);
        for (const name of rec.names) {
          const key = normalizeJournalName(name);
          if (key && !index.has(key)) index.set(key, rec.metrics);
        }
      }
    } catch (e) {
      console.warn(`[journal-metrics] failed to read ${options.csvPath}: ${String((e as Error)?.message ?? e)}`);
    }
  }

  // 2. journals.ts の pubmedQuery（ISO 略称: "Arthroscopy", "J Orthop Res" 等）と未登録誌を補完。
  //    同じ雑誌が CSV にもある場合は、CSV 側の最新値（note 含む）を引き継ぐ。
  if (options.tsPath && fs.existsSync(options.tsPath)) {
    try {
      const records = parseJournalsTs(fs.readFileSync(options.tsPath, "utf-8"));
      for (const rec of records) {
        const primaryKey = normalizeJournalName(rec.names[0]);
        const metrics = (primaryKey && csvByPrimaryName.get(primaryKey)) || rec.metrics;
        for (const name of rec.names) {
          const key = normalizeJournalName(name);
          if (key && !index.has(key)) index.set(key, metrics);
        }
      }
    } catch (e) {
      console.warn(`[journal-metrics] failed to read ${options.tsPath}: ${String((e as Error)?.message ?? e)}`);
    }
  }

  return index;
}

function fileMtime(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

let cached: { stamp: string; index: Map<string, JournalMetrics> } | null = null;

function currentIndex(): Map<string, JournalMetrics> {
  const csvPath = PATHS.journalMetricsCsv;
  const tsPath = PATHS.journalMetricsTs;
  const stamp = `${csvPath}:${fileMtime(csvPath)}|${tsPath}:${fileMtime(tsPath)}`;
  if (cached?.stamp === stamp) return cached.index;
  const index = buildJournalMetricsIndex({ csvPath, tsPath });
  cached = { stamp, index };
  return index;
}

export function lookupJournalMetrics(journal: string | undefined): JournalMetrics | undefined {
  const key = normalizeJournalName(journal);
  if (!key) return undefined;
  return currentIndex().get(key);
}
