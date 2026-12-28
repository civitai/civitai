import { createHash } from 'node:crypto';

/**
 * A linear softmax head over an image embedding. The weights are deployment config, never part of
 * this repo.
 *
 * Format: `{ classes: string[], dimensions: D, W: number[] }`, row-major. Class k's weights are
 * W[k*(D+1) .. k*(D+1)+D-1] and its bias is W[k*(D+1)+D]. The input vector is L2-normalised first
 * (a zero vector stays zero). The output is softmax(W·v + b): uncalibrated.
 */
export type RatingHead = { classes: string[]; dimensions: number; W: Float64Array };

export function parseRatingHead(json: unknown): RatingHead {
  const { classes, dimensions, W } = (json ?? {}) as Record<string, unknown>;
  if (!Array.isArray(classes) || classes.length < 2 || !classes.every((c) => typeof c === 'string'))
    throw new Error('rating head: classes must be 2+ strings');
  if (new Set(classes).size !== classes.length) throw new Error('rating head: duplicate class');
  if (!Number.isInteger(dimensions) || (dimensions as number) < 1)
    throw new Error('rating head: dimensions must be a positive integer');
  const want = classes.length * ((dimensions as number) + 1);
  if (!Array.isArray(W) || W.length !== want)
    throw new Error(`rating head: W must hold ${want} numbers`);
  if (!W.every((w) => typeof w === 'number' && Number.isFinite(w)))
    throw new Error('rating head: W must be finite numbers');
  return {
    classes: classes as string[],
    dimensions: dimensions as number,
    W: Float64Array.from(W),
  };
}

/** Class probabilities for one vector, in `head.classes` order. */
export function scoreRatingHead(head: RatingHead, vector: ArrayLike<number>): number[] {
  const D = head.dimensions;
  if (vector.length !== D)
    throw new Error(`rating head: vector has ${vector.length} dims, head wants ${D}`);
  let norm = 0;
  for (let d = 0; d < D; d++) norm += vector[d] * vector[d];
  norm = Math.sqrt(norm);
  const scale = norm > 0 ? 1 / norm : 0;

  const z = head.classes.map((_, k) => {
    const base = k * (D + 1);
    let s = head.W[base + D];
    for (let d = 0; d < D; d++) s += head.W[base + d] * vector[d] * scale;
    return s;
  });
  const max = Math.max(...z);
  const e = z.map((s) => Math.exp(s - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

/**
 * A 12-hex id for a head's weights, the `@<sha>` in a producer's sourceRef. Hashed from the parsed
 * head, so two deployments holding the same weights formatted differently get the same id.
 */
export function ratingHeadSha(head: RatingHead): string {
  const canonical = JSON.stringify({
    classes: head.classes,
    dimensions: head.dimensions,
    W: Array.from(head.W),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}
