// RAG 回答・外部 LLM 用コピー・Obsidian 保存 Markdown で共通に使う引用ラベル（AuthorYear Section）。
// 例: [Wu2017 Results], [Roux2020 Intro; Roux2023 Discussion]

export interface CitationSourceLike {
  n: number;
  label: string;
  section: string;
  subsection?: string;
  sectionGroup: string;
}

const SHORT_GROUP_LABEL: Record<string, string> = {
  intro: "Intro",
  methods: "Methods",
  results: "Results",
  discussion: "Discussion",
  conclusion: "Conclusion",
  review: "Review",
  figure: "Figure",
  table: "Table",
};

// 論文の元見出しは長いことがあるため、sectionGroup ベースの短い標準名に揃える。
// Figure / Table に番号があれば "Figure 2" / "Table 1" を残す。
export function citationSectionLabel(source: Pick<CitationSourceLike, "section" | "sectionGroup">): string {
  const rawSection = (source.section ?? "").trim();
  if (source.sectionGroup === "figure") {
    const figNum = rawSection.match(/^(?:fig(?:ure)?\.?)\s*(\d+[a-z]?)\b/i);
    return figNum ? `Figure ${figNum[1]}` : "Figure";
  }
  if (source.sectionGroup === "table") {
    const tabNum = rawSection.match(/^table\s*(\d+[a-z]?)\b/i);
    return tabNum ? `Table ${tabNum[1]}` : "Table";
  }
  const mapped = SHORT_GROUP_LABEL[source.sectionGroup];
  if (mapped) return mapped;

  // sectionGroup === "other" の場合は Abstract や短い見出しならそのまま使う
  const cleaned = rawSection.replace(/^\d+(?:\.\d+)*\.?\s+/, "").trim();
  if (/^abstract\b/i.test(cleaned)) return "Abstract";
  if (cleaned && cleaned.length <= 24) return cleaned;
  return "Other";
}

export function passageCitationLabel(source: Pick<CitationSourceLike, "label" | "section" | "sectionGroup">): string {
  const section = citationSectionLabel(source);
  return section ? `${source.label} ${section}` : source.label;
}

export const PASSAGE_CITATION_GROUP_RE = /\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\]/g;

// 回答中の [S10, S12] を [Wu2017 Results; Roux2023 Discussion] に展開する。
// 同じ括弧内で同一ラベルが重複する場合は 1 つにまとめる。
export function expandPassageCitations(text: string, sources: readonly CitationSourceLike[]): string {
  if (!text || !sources.length) return text;
  const byN = new Map(sources.map((s) => [s.n, s]));
  return text.replace(PASSAGE_CITATION_GROUP_RE, (group) => {
    const numbers = (group.match(/\d+/g) ?? []).map(Number);
    if (!numbers.some((n) => byN.has(n))) return group;
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const n of numbers) {
      const source = byN.get(n);
      const label = source ? passageCitationLabel(source) : `S${n}`;
      if (seen.has(label)) continue;
      seen.add(label);
      labels.push(label);
    }
    return `[${labels.join("; ")}]`;
  });
}
