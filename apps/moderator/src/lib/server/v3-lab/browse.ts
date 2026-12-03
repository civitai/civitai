import { getClickhouse } from '../clickhouse';
import { clickhouseDate } from '../clickhouse-date';
import {
  PAGE_SIZE,
  type AgreementCell,
  type Browse,
  type BrowseOptions,
  type DailyRow,
  type DisagreementRow,
} from '$lib/v3-lab';
import { v3AllowedIds } from './allowed';
import { V3_TABLE } from './head';

type Query = { query: string; query_params: Record<string, unknown> };
type Scoped = Pick<Browse, 'days' | 'surface'> & { ref: string };

async function run({ query, query_params }: Query): Promise<Record<string, unknown>[]> {
  const resp = await getClickhouse().query({ query, query_params, format: 'JSONEachRow' });
  return resp.json<Record<string, unknown>>();
}

const WINDOW = `subjectType = 'image' AND startsWith(question, 'v3.')
  AND createdAt > now() - toIntervalDay({days:UInt32})`;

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

/** The heads and surfaces in the window, and the head the panels show: the one asked for if it is
 *  there, else the newest. */
export async function getBrowseOptions(
  filters: Pick<Browse, 'days' | 'ref'>
): Promise<BrowseOptions> {
  const rows = await run({
    query: `SELECT sourceRef AS ref, groupUniqArray(surface) AS surfaces, max(createdAt) AS newest
      FROM ${V3_TABLE} WHERE ${WINDOW} GROUP BY sourceRef ORDER BY newest DESC`,
    query_params: { days: filters.days },
  });
  const refs = rows.map((r) => String(r.ref));
  const ref = refs.includes(filters.ref) ? filters.ref : refs[0] ?? null;
  const surfaces = (rows.find((r) => r.ref === ref)?.surfaces ?? []) as string[];
  return { refs, surfaces: [...surfaces].sort(), ref };
}

// ClickHouse's JSON format quotes 64-bit integers, so counts arrive as strings.
export async function getDaily(filters: Scoped): Promise<DailyRow[]> {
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
  const { from, params } = scoped(filters);
  const rows = await run({
    query: `SELECT v1Value AS v1, value AS v3, count() AS count
      FROM ${from} AND v1Value != '' GROUP BY v1, v3 ORDER BY v1, v3`,
    query_params: params,
  });
  return rows.map((r) => ({ v1: String(r.v1), v3: String(r.v3), count: Number(r.count) }));
}

/**
 * One page of predictions that disagree with V1, newest first.
 *
 * 🔴 Every id is re-checked against `v3_allowed` before it is returned: a hold can land after the
 * row was written and before the sweep deletes it. A refused row is dropped from the page, so a page
 * can hold fewer than PAGE_SIZE; the total is the unfiltered count and says nothing about which.
 */
export async function getDisagreements(
  filters: Scoped & Pick<Browse, 'page'>
): Promise<{ rows: DisagreementRow[]; total: number }> {
  const { from, params } = scoped(filters);
  const where = `${from} AND v1Value != '' AND value != v1Value`;
  const [rows, count] = await Promise.all([
    run({
      query: `SELECT subjectId, surface, v1Value, value, confidence, createdAt FROM ${where}
        ORDER BY createdAt DESC, subjectId DESC LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
      query_params: { ...params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    }),
    run({ query: `SELECT count() AS total FROM ${where}`, query_params: params }),
  ]);
  const parsed = rows
    .map((r) => ({
      imageId: Number(r.subjectId),
      surface: String(r.surface),
      v1: String(r.v1Value),
      v3: String(r.value),
      confidence: Number(r.confidence),
      createdAt: clickhouseDate(String(r.createdAt)),
    }))
    .filter((r) => Number.isSafeInteger(r.imageId) && r.imageId > 0);
  const allowed = await v3AllowedIds([...new Set(parsed.map((r) => r.imageId))]);
  return {
    rows: parsed.filter((r) => allowed.has(r.imageId)),
    total: Number(count[0]?.total ?? 0),
  };
}
