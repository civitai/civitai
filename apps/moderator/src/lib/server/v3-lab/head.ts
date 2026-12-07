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

const PRODUCER_WINDOW_DAYS = 2;

/** A sourceRef, `<head>@<sha>` or `<head>@<sha>/<surface>`, as its head and sha. */
export function parseHeadRef(ref: string) {
  const [name, rest = ''] = ref.split('@');
  return { name, sha: rest.split('/')[0] };
}

/**
 * Each head's shas in the image producers' newest sourceRefs. Each surface writes its own
 * `v3.<surface>.<head>` question, so a head two surfaces run at different shas has two. A producer
 * with no write in `PRODUCER_WINDOW_DAYS` counts as retired, so a head one left behind does not
 * linger until its rows expire.
 */
export async function producerHeadShas(): Promise<Map<string, Set<string>>> {
  const result = await getClickhouse().query({
    query: `SELECT question, argMax(sourceRef, createdAt) AS latestRef FROM ${V3_TABLE}
      WHERE subjectType = 'image' AND startsWith(question, 'v3.')
        AND createdAt > now() - INTERVAL ${PRODUCER_WINDOW_DAYS} DAY
      GROUP BY question`,
    format: 'JSONEachRow',
  });
  const byHead = new Map<string, Set<string>>();
  for (const { latestRef } of await result.json<{ question: string; latestRef: string }>()) {
    const { name, sha } = parseHeadRef(latestRef);
    byHead.set(name, (byHead.get(name) ?? new Set()).add(sha));
  }
  return byHead;
}
