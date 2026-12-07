const STOP = new Set("about after also among and are both can does during each from had has have how into its may more most only other over some such than that the their them then there these they this those through use was were what when where which who will with would".split(" "));
const BM25_STOP = new Set([
  ...STOP,
  "a", "an", "as", "at", "be", "been", "by", "did", "do", "for", "in", "is", "it", "of", "on", "or", "to", "used", "using",
]);

export const searchTerms = (text: string) => new Set(
  (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((term) => term.length > 2 && !STOP.has(term))
    .map((term) => term.length > 4 ? term.replace(/(?<!s)s$/, "") : term),
);

export interface Ranked<T> { item: T; score: number }

export function rankByText<T>(query: string, items: T[], termsOf: (item: T) => Set<string>,
  boost: (item: T) => number = () => 1): Ranked<T>[] {
  const terms = [...searchTerms(query)];
  const candidates = items.map((item) => ({ item, terms: termsOf(item) }));
  const weights = terms.map((term) =>
    Math.log(1 + candidates.length / (1 + candidates.filter((candidate) => candidate.terms.has(term)).length)),
  );
  return candidates.flatMap(({ item, terms: passageTerms }) => {
    const matches = terms.map((term, i) => passageTerms.has(term) ? weights[i] : 0).filter(Boolean);
    if (matches.length < Math.min(2, terms.length) || !matches.length) return [];
    const score = boost(item) * matches.reduce((sum, weight) => sum + weight, 0) / Math.sqrt(12 + passageTerms.size);
    return [{ item, score }];
  }).sort((a, b) => b.score - a.score);
}

function lightStem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") && word.length > 6) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length > 5) return word.slice(0, -2);
  if (word.endsWith("es") && word.length > 5) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is") && word.length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

export function bm25Tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((term) => term.length >= 2 && !BM25_STOP.has(term))
    .map(lightStem);
}

interface QueryClause {
  phrases: string[];
  tokens: string[];
}

// Supports quoted phrases ("postless traction") and OR groups (OT OR OXT OR oxytocin).
function parseBm25Query(query: string): QueryClause[] {
  const phrases: string[] = [];
  const rest = query.replace(/"([^"]+)"/g, (_, inner: string) => {
    const cleaned = inner.trim().toLowerCase().replace(/\s+/g, " ");
    if (cleaned) phrases.push(cleaned);
    return " ";
  });

  const clauses: QueryClause[] = phrases.map((phrase) => ({ phrases: [phrase], tokens: [] }));
  // Split explicit OR groups like `OXT OR OT` (uppercase OR or `|`) while treating spaces as separate clauses.
  const rawTokens = rest.trim().split(/\s+/).filter(Boolean);

  for (let i = 0; i < rawTokens.length; i++) {
    const group: string[] = [rawTokens[i]];
    while (i + 2 < rawTokens.length && (rawTokens[i + 1] === "OR" || rawTokens[i + 1] === "|")) {
      group.push(rawTokens[i + 2]);
      i += 2;
    }
    const toks = [...new Set(group.flatMap((part) => part.split("|").flatMap((s) => bm25Tokens(s))))];
    if (toks.length) clauses.push({ phrases: [], tokens: toks });
  }
  return clauses;
}

// Okapi BM25 ranking for biomedical passages. Keeps 2-char abbreviations (OT, OA, CL),
// handles light suffix stemming, quoted phrases, and explicit `OR` / `|` synonym groups.
export function rankByBM25<T>(
  query: string,
  items: T[],
  textOf: (item: T) => string,
  k1 = 1.2,
  b = 0.75,
): Ranked<T>[] {
  const N = items.length;
  const clauses = parseBm25Query(query);
  if (!N || !clauses.length) return [];

  const docs = items.map((item) => {
    const raw = textOf(item);
    const lower = raw.toLowerCase();
    const tokens = bm25Tokens(raw);
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    return { item, lower, dl: tokens.length, tf };
  });
  const avgdl = docs.reduce((sum, d) => sum + d.dl, 0) / N || 1;

  const clauseHits = clauses.map((clause) => {
    const hits = new Map<number, number>();
    docs.forEach((doc, idx) => {
      let tfSum = 0;
      for (const phrase of clause.phrases) {
        let pos = 0;
        let count = 0;
        while ((pos = doc.lower.indexOf(phrase, pos)) !== -1) {
          count++;
          pos += phrase.length;
        }
        tfSum += count * 2;
      }
      for (const token of clause.tokens) {
        tfSum += doc.tf.get(token) ?? 0;
      }
      if (tfSum > 0) hits.set(idx, tfSum);
    });
    const df = hits.size;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    return { idf, hits };
  });

  const scored: Ranked<T>[] = [];
  docs.forEach((doc, idx) => {
    let score = 0;
    let matched = 0;
    for (const { idf, hits } of clauseHits) {
      const tf = hits.get(idx) ?? 0;
      if (tf > 0) {
        matched++;
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.dl) / avgdl)));
      }
    }
    if (score > 0) {
      // Mild concept-coverage boost favors passages matching multiple query terms over one repeated term.
      scored.push({ item: doc.item, score: score * (0.5 + 0.5 * (matched / clauses.length)) });
    }
  });
  return scored.sort((a, b) => b.score - a.score);
}

export function fusePassageRanks<T>(text: Ranked<T>[], vectors: Ranked<T>[], window: number): Ranked<T>[] {
  if (!vectors.length) return text;
  if (!text.length) return vectors;
  const scores = new Map<T, number>();
  for (const ranking of [vectors, text]) {
    ranking.slice(0, window).forEach(({ item }, i) => {
      scores.set(item, (scores.get(item) ?? 0) + 1 / (60 + i + 1));
    });
  }
  return [...scores].map(([item, score]) => ({ item, score })).sort((a, b) => b.score - a.score);
}
