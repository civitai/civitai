import { parseRatingHead, ratingHeadSha, type RatingHead } from '@civitai/shared/rating-head';
import { env } from '$env/dynamic/private';
import { getClickhouse } from '../clickhouse';

export const V3_TABLE = 'v3ShadowPredictions';

export type LabHead = { head: RatingHead; sha: string };

let cached: { raw: string; head: LabHead } | undefined;

/**
 * The rating head from the moderator app's own copy of `CURATION_HEAD_JSON`, or null when unset.
 * A value that is set but malformed throws, so a bad deploy is loud rather than "not configured".
 */
export function loadLabHead(): LabHead | null {
  const raw = env.CURATION_HEAD_JSON;
  if (!raw) return null;
  if (cached?.raw !== raw) {
    let head: RatingHead;
    try {
      head = parseRatingHead(JSON.parse(raw));
    } catch {
      // Not rethrown as is: a JSON error quotes the input, and the weights are private.
      throw new Error('CURATION_HEAD_JSON is malformed');
    }
    cached = { raw, head: { head, sha: ratingHeadSha(head) } };
  }
  return cached.head;
}

export type ProducerSha =
  | { kind: 'one'; sha: string }
  /** No image producer has written in the window. */
  | { kind: 'none' }
  /** Two image producers write with different heads: "the V3 in shadow" is not one head. */
  | { kind: 'split' };

const PRODUCER_WINDOW_DAYS = 2;

/**
 * The head sha in every image producer's newest sourceRef (`<head>@<sha>`). Each surface writes its
 * own `v3.<surface>.<head>` question. A producer with no write in `PRODUCER_WINDOW_DAYS` counts as
 * retired, so a head one left behind does not block the Lab until its rows expire.
 */
export async function producerHeadSha(): Promise<ProducerSha> {
  const result = await getClickhouse().query({
    query: `SELECT question, argMax(sourceRef, createdAt) AS latestRef FROM ${V3_TABLE}
      WHERE subjectType = 'image' AND startsWith(question, 'v3.')
        AND createdAt > now() - INTERVAL ${PRODUCER_WINDOW_DAYS} DAY
      GROUP BY question`,
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ question: string; latestRef: string }>();
  // `<head>@<sha>` or, from #11538 on, `<head>@<sha>/<surface>`.
  const shas = new Set(rows.map((r) => r.latestRef.split('@').at(-1)?.split('/')[0] ?? ''));
  if (!shas.size) return { kind: 'none' };
  const [sha] = shas;
  return shas.size === 1 && sha ? { kind: 'one', sha } : { kind: 'split' };
}
