/**
 * The ClickHouse bucket expression for a `time` column, per analytics granularity — shared by
 * every App Blocks analytics series read from ClickHouse (loads, custom events), so they bucket
 * identically and line up with the Postgres series on the same chart.
 *
 * Both cut in UTC, and weeks start on MONDAY, matching Postgres `date_trunc('week', …)`.
 * `toStartOfWeek` defaults to Sunday, hence mode `1`; it is used rather than `toMonday`
 * because it is the form whose timezone argument ClickHouse documents.
 *
 * A CLOSED set of literals, never input, which is what makes it safe to place in query text.
 * Both return a `Date` (`YYYY-MM-DD`).
 */
export const CLICKHOUSE_UTC_TIME_BUCKET: Readonly<Record<'day' | 'week', string>> = {
  day: `toDate(time, 'UTC')`,
  week: `toStartOfWeek(time, 1, 'UTC')`,
};
