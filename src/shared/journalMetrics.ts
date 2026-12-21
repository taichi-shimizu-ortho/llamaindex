// ジャーナル指標（Impact Factor・JCR Quartile）の共有型定義
export type JifQuartile = "Q1" | "Q2" | "Q3" | "Q4";

export interface JournalMetrics {
  impactFactor?: number;
  jifQuartile?: JifQuartile;
  /** 指標の出典メモ（例: "JCR2025"） */
  note?: string;
}
