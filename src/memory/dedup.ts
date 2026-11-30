/**
 * Near-duplicate detection, ported from claude-mem's dedup tier (#3038):
 * Tier-0 exact-normalized titles merge silently; Tier-1 IDF-cosine pairs are
 * review candidates only. The IDF veto stops merges that differ in one rare
 * token (`rdlp-api` vs `rdlp-plugin`), which cosine alone would accept.
 *
 * Pure math only: the store owns the document-frequency table.
 */

/** Token in at most this many project records counts as discriminating. */
export const VETO_DF = 10;
/** Empirical sweet spot for short titles. */
export const COSINE_THRESHOLD = 0.8;
/** Sparse-vector guard: fewer shared tokens than this cannot be a reword. */
export const MIN_SHARED_TOKENS = 2;
/** Below this many indexed titles IDF is meaningless; Tier-1 stays off. */
export const MIN_PROJECT_DOCS = 10;

export type DedupTier = 'exact' | 'candidate' | 'none';

export interface DedupThresholds {
  cosineThreshold: number;
  /** Resolved as `idf(VETO_DF, docs)` by the caller. */
  vetoThetaIdf: number;
  minSharedTokens: number;
}

/** Case/Unicode-folded title with punctuation collapsed away. */
export function normalizeTitle(value: string): string {
  const normalized = value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(normalized) ? normalized : '';
}

/** Symbol-bearing identifiers inside a title (paths, versions, code tokens). */
function identifiers(value: string): string[] {
  return (
    value
      .normalize('NFC')
      .toLowerCase()
      .trim()
      .match(/[\p{L}\p{N}\p{M}._/\\:@#=<>+~-]+/gu) ?? []
  )
    // Strip a sentence period before deciding what is an identifier: `beta.` is prose.
    .map((token) => (/^(?:\.+)$|[/\\]\.+$/u.test(token) ? token : token.replace(/\.+$/u, '')))
    .filter((token) => /^\.+$/u.test(token) || /[/\\]/.test(token) || /[._@#=<>+~]/.test(token));
}

/** Tier-0: same normalized wording AND the same symbol-bearing identifiers. */
export function exactTitleMatch(a: string, b: string): boolean {
  const norm = normalizeTitle(a);
  if (norm === '' || norm !== normalizeTitle(b)) return false;
  return JSON.stringify(identifiers(a)) === JSON.stringify(identifiers(b));
}

/** Whitespace-only split: compound identifiers stay one rare token. */
export function tokenizeTitle(value: string): string[] {
  return value.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

/** Smoothed IDF; an unseen token is finite and maximal. */
export function idf(df: number, docs: number): number {
  return Math.log(1 + docs / (df + 0.5));
}

export function tfidfCosine(a: readonly string[], b: readonly string[], idfFn: (token: string) => number): number {
  const vector = (tokens: readonly string[]): Map<string, number> => {
    const result = new Map<string, number>();
    for (const token of new Set(tokens)) result.set(token, idfFn(token));
    return result;
  };
  const left = vector(a);
  const right = vector(b);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (const [token, weight] of left) {
    leftNorm += weight * weight;
    const other = right.get(token);
    if (other !== undefined) dot += weight * other;
  }
  for (const weight of right.values()) rightNorm += weight * weight;
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/** Any discriminating token present on exactly one side vetoes the merge. */
export function vetoFires(a: readonly string[], b: readonly string[], idfFn: (token: string) => number, theta: number): boolean {
  const left = new Set(a);
  const right = new Set(b);
  for (const token of left) if (!right.has(token) && idfFn(token) > theta) return true;
  for (const token of right) if (!left.has(token) && idfFn(token) > theta) return true;
  return false;
}

export function classifyPair(a: string, b: string, idfFn: (token: string) => number, thresholds: DedupThresholds): DedupTier {
  if (exactTitleMatch(a, b)) return 'exact';
  const left = tokenizeTitle(a);
  const right = tokenizeTitle(b);
  const rightSet = new Set(right);
  let shared = 0;
  for (const token of new Set(left)) if (rightSet.has(token)) shared += 1;
  if (shared < thresholds.minSharedTokens) return 'none';
  const score = tfidfCosine(left, right, idfFn);
  if (score < thresholds.cosineThreshold) return 'none';
  return vetoFires(left, right, idfFn, thresholds.vetoThetaIdf) ? 'none' : 'candidate';
}

