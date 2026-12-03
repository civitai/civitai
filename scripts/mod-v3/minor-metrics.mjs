/**
 * Grading shared by minor-baseline.ts and minor-head.mjs, so the detector and the head are scored by the
 * same code on the same rows. Aggregates only.
 */

/** Below this many rows in a class, a rate built on that class is withheld (n is still printed). */
export const MIN_CLASS_N = 100;

/** Wilson 95% interval for k of n. */
export function wilson(k, n) {
  if (!n) return null;
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { rate: p, lo: Math.max(0, c - h), hi: Math.min(1, c + h), k, n };
}

/**
 * Precision, recall, FPR and FNR of `predicted` against `truth` (both 0/1 arrays). A rate whose
 * denominator class has fewer than MIN_CLASS_N rows is reported as withheld, with its n.
 */
export function confusion(truth, predicted) {
  let tp = 0,
    fp = 0,
    tn = 0,
    fn = 0;
  truth.forEach((y, i) => {
    if (y && predicted[i]) tp++;
    else if (y) fn++;
    else if (predicted[i]) fp++;
    else tn++;
  });
  const pos = tp + fn;
  const neg = fp + tn;
  const gated = (k, n, classN) => (classN < MIN_CLASS_N ? { withheld: true, k, n } : wilson(k, n));
  return {
    n: truth.length,
    positives: pos,
    negatives: neg,
    tp,
    fp,
    tn,
    fn,
    recall: gated(tp, pos, pos),
    fnr: gated(fn, pos, pos),
    fpr: gated(fp, neg, neg),
    // Precision depends on the base rate of this sample, which is not the site's: read it as this set's only.
    precision:
      pos < MIN_CLASS_N || neg < MIN_CLASS_N
        ? { withheld: true, k: tp, n: tp + fp }
        : wilson(tp, tp + fp),
  };
}

/** ROC AUC by the rank-sum, ties counted half. */
export function auc(truth, scores) {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  let rankSum = 0,
    pos = 0,
    i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const rank = (i + j) / 2 + 1;
    for (let t = i; t <= j; t++)
      if (truth[idx[t]]) {
        rankSum += rank;
        pos++;
      }
    i = j + 1;
  }
  const neg = truth.length - pos;
  if (!pos || !neg) return null;
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** AUC with a 95% percentile bootstrap interval (stratified by class, fixed seed). */
export function aucCi(truth, scores, reps = 1000, seed = 7) {
  const point = auc(truth, scores);
  if (point === null) return null;
  const posIdx = truth.flatMap((y, i) => (y ? [i] : []));
  const negIdx = truth.flatMap((y, i) => (y ? [] : [i]));
  if (posIdx.length < MIN_CLASS_N || negIdx.length < MIN_CLASS_N)
    return { withheld: true, positives: posIdx.length, negatives: negIdx.length };
  let s = seed >>> 0;
  const rand = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const draws = [];
  for (let r = 0; r < reps; r++) {
    const pick = [
      ...posIdx.map(() => posIdx[Math.floor(rand() * posIdx.length)]),
      ...negIdx.map(() => negIdx[Math.floor(rand() * negIdx.length)]),
    ];
    draws.push(
      auc(
        pick.map((i) => truth[i]),
        pick.map((i) => scores[i])
      )
    );
  }
  draws.sort((a, b) => a - b);
  return {
    auc: point,
    lo: draws[Math.floor(reps * 0.025)],
    hi: draws[Math.ceil(reps * 0.975) - 1],
  };
}

/**
 * The threshold on `scores` whose FPR on this set is closest to `targetFpr` without exceeding it:
 * the matched operating point. It is chosen on the eval set itself, which is stated on every report.
 */
export function thresholdAtFpr(truth, scores, targetFpr) {
  const neg = scores.filter((_, i) => !truth[i]).sort((a, b) => b - a);
  if (!neg.length) return null;
  const allowed = Math.floor(targetFpr * neg.length);
  // Strictly above the (allowed+1)-th highest negative score.
  return allowed >= neg.length ? -Infinity : neg[allowed] + 1e-12;
}

/** The domain an anime label falls in, given the anime label list fixed before grading. */
export const domainOf = (label, animeLabels) =>
  !label ? 'unknown' : animeLabels.includes(label) ? 'anime' : 'real';
