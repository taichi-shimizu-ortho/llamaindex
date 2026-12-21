// ジャーナルの Impact Factor と JCR Quartile（Q1–Q4）バッジ。未設定の項目は出さない。
import type { JifQuartile } from "../shared/journalMetrics.js";

export function JournalMetricsBadges({
  impactFactor,
  jifQuartile,
  note,
}: {
  impactFactor?: number;
  jifQuartile?: JifQuartile;
  note?: string;
}) {
  if (impactFactor == null && !jifQuartile) return null;
  const suffix = note ? ` (${note})` : "";
  return (
    <>
      {impactFactor != null && (
        <span className="pill metric-pill metric-if" title={`Journal Impact Factor${suffix}`}>
          IF {impactFactor}
        </span>
      )}
      {jifQuartile && (
        <span
          className={`pill metric-pill metric-${jifQuartile.toLowerCase()}`}
          title={`JCR JIF Quartile${suffix}`}
        >
          {jifQuartile}
        </span>
      )}
    </>
  );
}
