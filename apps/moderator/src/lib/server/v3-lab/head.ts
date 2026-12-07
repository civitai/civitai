import { parseRatingHead, ratingHeadSha, type RatingHead } from '@civitai/shared/rating-head';
import { env } from '$env/dynamic/private';
import { getClickhouse } from '../clickhouse';
import { EMBED_DIMENSIONS } from './workflow';

export const V3_TABLE = 'v3ShadowPredictions';

const NAME = /^[a-z0-9][a-z0-9.-]{0,39}$/;

/**
 * One head the Lab scores with. `pending` heads are listed but never scored. `flagClasses` (a `mature`
 * or `minor` head only) names the classes that count toward `csamClassFlag`: the flag is set when a
 * live `mature` head and a live `minor` head both read one of theirs as the top class. The class
 * names are private config. `role` is null when the config names none.
 */
export type LabHead = {
  name: string;
  question: string;
  status: 'live' | 'pending';
  head: RatingHead;
  sha: string;
  role: 'mature' | 'minor' | 'none' | null;
  flagClasses: string[] | null;
};

/** 🔴 Fail closed: a head's readings show only when its config says `mature` or `none`. A `minor`
 *  head, or one with no role, is withheld everywhere (chips and browse). */
export const headShown = (h: LabHead) => h.role === 'mature' || h.role === 'none';

let cached: { raw: string; heads: LabHead[] } | undefined;

function parseEntry(entry: unknown, dimensions: number): LabHead {
  const e = (entry ?? {}) as Record<string, unknown>;
  if (typeof e.name !== 'string' || !NAME.test(e.name)) throw new Error('bad name');
  if (typeof e.question !== 'string' || !e.question || e.question.length > 200)
    throw new Error('bad question');
  if (e.status !== 'live' && e.status !== 'pending') throw new Error('bad status');
  const head = parseRatingHead(e.head);
  if (head.dimensions !== dimensions) throw new Error('bad dimensions');
  const role = e.role === undefined ? null : e.role;
  if (role !== null && role !== 'mature' && role !== 'minor' && role !== 'none')
    throw new Error('bad role');
  let flagClasses: string[] | null = null;
  if (e.flag !== undefined) {
    const f = (e.flag ?? {}) as Record<string, unknown>;
    // An old `flag.role` beside a new top-level role could contradict it unseen.
    if (Object.keys(f).some((k) => k !== 'classes')) throw new Error('flag takes only classes');
    const classes = f.classes;
    if (role !== 'mature' && role !== 'minor') throw new Error('flag needs a mature or minor role');
    if (
      !Array.isArray(classes) ||
      !classes.length ||
      !classes.every((c) => typeof c === 'string' && head.classes.includes(c))
    )
      throw new Error('bad flag classes');
    flagClasses = classes as string[];
  }
  return {
    name: e.name,
    question: e.question,
    status: e.status,
    head,
    sha: ratingHeadSha(head),
    role,
    flagClasses,
  };
}

/**
 * Every head in `V3_LAB_HEADS_JSON`, in its order, or [] when unset. A value that is set but malformed
 * throws, so a bad deploy is loud rather than "not configured".
 */
export function loadLabHeads(): LabHead[] {
  const raw = env.V3_LAB_HEADS_JSON;
  if (!raw) return [];
  if (cached?.raw !== raw) {
    let heads: LabHead[];
    try {
      const list: unknown = JSON.parse(raw);
      if (!Array.isArray(list) || !list.length) throw new Error('not a list');
      heads = list.map((entry) => parseEntry(entry, EMBED_DIMENSIONS));
      if (new Set(heads.map((h) => h.name)).size !== heads.length)
        throw new Error('duplicate name');
    } catch {
      // Not rethrown as is: a JSON error quotes the input, and the weights are private.
      throw new Error('V3_LAB_HEADS_JSON is malformed');
    }
    cached = { raw, heads };
  }
  return cached.heads;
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
