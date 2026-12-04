import { parseRatingHead, scoreRatingHead, type RatingHead } from '@civitai/shared/rating-head';

/** Which head classes pre-empt an image, and how sure the head must be. Private config. */
export type PreemptPolicy = { classes: string[]; minProb: number };

export function parsePreemptPolicy(json: unknown, head: RatingHead): PreemptPolicy {
  const { classes, minProb } = (json ?? {}) as Record<string, unknown>;
  if (!Array.isArray(classes) || !classes.length)
    throw new Error('preempt policy: classes must be a non-empty list');
  for (const c of classes)
    if (!head.classes.includes(c as string))
      throw new Error(`preempt policy: ${String(c)} is not a head class`);
  if (typeof minProb !== 'number' || !(minProb >= 0 && minProb <= 1))
    throw new Error('preempt policy: minProb must be in [0, 1]');
  return { classes: classes as string[], minProb };
}

/**
 * The head and policy from their private env values (`CURATION_HEAD_JSON`,
 * `CURATION_PREEMPT_POLICY`). Null when either is unset: the selector skips its run. A value that
 * is set but malformed throws, so a bad deploy is loud rather than a silent skip.
 */
export function loadSelectorConfig(raw: { head?: string; policy?: string }) {
  if (!raw.head || !raw.policy) return null;
  const head = parseRatingHead(JSON.parse(raw.head));
  return { head, policy: parsePreemptPolicy(JSON.parse(raw.policy), head) };
}

/**
 * Splits candidate ids for one run. Each id lands in exactly one list, checked in this order:
 * - `gateFailed`: not in `gateKept`. Dropped from picks; no CurationExclusion row.
 * - `noVector`: passed the gate, no stored vector. Dropped from this run's picks; no CurationExclusion row.
 * - `preempt`: the head's top class is a policy class at `minProb` or above. Dropped and recorded,
 *   unless a moderator undid it (see `runSelector`).
 * - `keep`: the rest.
 * Only the counts and ids leave here; no score does.
 */
export function judgeCandidates({
  ids,
  gateKept,
  vectors,
  head,
  policy,
}: {
  ids: number[];
  gateKept: Set<number>;
  vectors: Map<number, ArrayLike<number>>;
  head: RatingHead;
  policy: PreemptPolicy;
}) {
  const preemptClass = new Set(policy.classes);
  const out = {
    keep: [] as number[],
    gateFailed: [] as number[],
    noVector: [] as number[],
    preempt: [] as number[],
  };
  for (const id of ids) {
    if (!gateKept.has(id)) {
      out.gateFailed.push(id);
      continue;
    }
    const vector = vectors.get(id);
    if (!vector) {
      out.noVector.push(id);
      continue;
    }
    const p = scoreRatingHead(head, vector);
    let top = 0;
    for (let k = 1; k < p.length; k++) if (p[k] > p[top]) top = k;
    if (preemptClass.has(head.classes[top]) && p[top] >= policy.minProb) out.preempt.push(id);
    else out.keep.push(id);
  }
  return out;
}
