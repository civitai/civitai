import { getClickhouse } from '../clickhouse';
import { clickhouseDate } from '../clickhouse-date';
import {
  PAGE_SIZE,
  type AgreementCell,
  type Browse,
  type BrowseOptions,
  type DailyRow,
  EMPTY_DISAGREEMENTS,
  type DisagreementPage,
  type DisagreementRow,
} from '$lib/v3-lab';
import type { RoleUser } from '../access';
import { csamRefused } from './csam-refusal';
import { V3_TABLE, headShown, loadLabHeads } from './head';

type Query = { query: string; query_params: Record<string, unknown> };
type Scoped = Pick<Browse, 'days' | 'surface'> & { ref: string };

async function run({ query, query_params }: Query): Promise<Record<string, unknown>[]> {
  const resp = await getClickhouse().query({ query, query_params, format: 'JSONEachRow' });
  return resp.json<Record<string, unknown>>();
}

const WINDOW = `subjectType = 'image' AND startsWith(question, 'v3.')
  AND createdAt > now() - toIntervalDay({days:UInt32})`;

/** 🔴 Whether a head's predictions may be browsed: a configured head that `headShown` allows, as
 *  `scoreHeads` does, at its configured sha (an older sha may have had another role).
 *  `ref` is `<head>@<sha>[/<surface>]`. */
const browsable = (ref: string) => {
  const [name, rest = ''] = ref.split('@');
  const sha = rest.split('/')[0];
  return loadLabHeads().some((h) => h.name === name && h.sha === sha && headShown(h));
};

/**
 * Image predictions of one head, one row per (image, question). FINAL because the sweep and a
 * re-score replace rows, and a count over unmerged parts would count both.
 */
function scoped(filters: Scoped) {
  return {
    from: `${V3_TABLE} FINAL WHERE ${WINDOW} AND sourceRef = {ref:String}${
      filters.surface ? ' AND surface = {surface:String}' : ''
    }`,
    params: { days: filters.days, ref: filters.ref, surface: filters.surface },
  };
}

/** The heads and surfaces in the window, and what the panels show: the head asked for if it is there,
 *  else the newest; the surface asked for if that head has it, else every surface. */
export async function getBrowseOptions(
  filters: Pick<Browse, 'days' | 'ref' | 'surface'>
): Promise<BrowseOptions> {
  const rows = await run({
    query: `SELECT sourceRef AS ref, groupUniqArray(surface) AS surfaces, max(createdAt) AS newest
      FROM ${V3_TABLE} WHERE ${WINDOW} GROUP BY sourceRef ORDER BY newest DESC`,
    query_params: { days: filters.days },
  });
  const all = rows.map((r) => String(r.ref));
  const refs = all.filter(browsable);
  const ref = refs.includes(filters.ref) ? filters.ref : refs[0] ?? null;
  const surfaces = (rows.find((r) => r.ref === ref)?.surfaces ?? []) as string[];
  const surface = surfaces.includes(filters.surface) ? filters.surface : '';
  return {
    refs,
    surfaces: [...surfaces].sort(),
    ref,
    surface,
    hiddenOnly: !refs.length && !!all.length,
  };
}

// ClickHouse's JSON format quotes 64-bit integers, so counts arrive as strings.
export async function getDaily(filters: Scoped): Promise<DailyRow[]> {
  if (!browsable(filters.ref)) return [];
  const { from, params } = scoped(filters);
  const rows = await run({
    query: `SELECT toString(toDate(createdAt, 'UTC')) AS day,
        count() AS predicted,
        countIf(v1Value != '') AS compared,
        countIf(v1Value != '' AND value = v1Value) AS agreed
      FROM ${from} GROUP BY day ORDER BY day DESC`,
    query_params: params,
  });
  return rows.map((r) => ({
    day: String(r.day),
    predicted: Number(r.predicted),
    compared: Number(r.compared),
    agreed: Number(r.agreed),
  }));
}

export async function getAgreement(filters: Scoped): Promise<AgreementCell[]> {
  if (!browsable(filters.ref)) return [];
  const { from, params } = scoped(filters);
  const rows = await run({
    query: `SELECT v1Value AS v1, value AS v3, count() AS count
      FROM ${from} AND v1Value != '' GROUP BY v1, v3 ORDER BY v1, v3`,
    query_params: params,
  });
  return rows.map((r) => ({ v1: String(r.v1), v3: String(r.v3), count: Number(r.count) }));
}

/** Rows read from ClickHouse per round trip while filling a page. */
const CHUNK = 200;
/** Stop reading after this many rows; past it the list says only that more may exist.
 *  shortcut: offset paging re-reads earlier pages; switch to a keyset cursor if deep pages matter. */
const MAX_SCAN = 5_000;

/**
 * One page of predictions that disagree with V1, newest first, counting only rows whose image
 * `csamRefused` does not name for `user` now. It reads ahead until the page is full, so a page's size and `more` depend
 * only on the rows it shows.
 */
export async function getDisagreements(
  user: RoleUser,
  filters: Scoped & Pick<Browse, 'page'>
): Promise<DisagreementPage> {
  if (!filters.ref || !browsable(filters.ref)) return EMPTY_DISAGREEMENTS;
  const { from, params } = scoped(filters);
  const skip = (filters.page - 1) * PAGE_SIZE;
  const shown: DisagreementRow[] = [];
  // Offset paging across chunks: a row written between two reads shifts the rest, so the same row
  // can come back twice. `question` is `v3.<surface>.<head>`, so this key is one row per surface.
  const seen = new Set<string>();
  for (let offset = 0; offset < MAX_SCAN; offset += CHUNK) {
    const rows = await run({
      query: `SELECT subjectId, question, surface, v1Value, value, confidence, createdAt
        FROM ${from} AND v1Value != '' AND value != v1Value
        ORDER BY createdAt DESC, subjectId DESC, question LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
      query_params: { ...params, limit: CHUNK, offset },
    });
    const parsed = rows
      .map((r) => ({
        imageId: Number(r.subjectId),
        question: String(r.question),
        surface: String(r.surface),
        v1: String(r.v1Value),
        v3: String(r.value),
        confidence: Number(r.confidence),
        createdAt: clickhouseDate(String(r.createdAt)),
      }))
      .filter((r) => Number.isSafeInteger(r.imageId) && r.imageId > 0);
    const refused = await csamRefused(user, [...new Set(parsed.map((r) => r.imageId))]);
    for (const r of parsed) {
      const key = `${r.imageId}:${r.question}`;
      if (refused.has(r.imageId) || seen.has(key)) continue;
      seen.add(key);
      shown.push(r);
    }
    // One row past the page answers `more`.
    if (shown.length > skip + PAGE_SIZE)
      return { rows: shown.slice(skip, skip + PAGE_SIZE), more: true, capped: false };
    if (rows.length < CHUNK)
      return { rows: shown.slice(skip, skip + PAGE_SIZE), more: false, capped: false };
  }
  // Past the cap nothing is reachable: say so, if anything lies past it, rather than let an end of
  // reading pass for an end of list.
  const past = await run({
    query: `SELECT 1 FROM ${from} AND v1Value != '' AND value != v1Value LIMIT 1 OFFSET {offset:UInt32}`,
    query_params: { ...params, offset: MAX_SCAN },
  });
  return { rows: shown.slice(skip, skip + PAGE_SIZE), more: false, capped: past.length > 0 };
}
