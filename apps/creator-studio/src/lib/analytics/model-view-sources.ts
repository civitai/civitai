import type { ModelViewSource } from '@civitai/shared';
import { eachDayIso, shiftIso, type DateRange } from '$lib/date-range';

/** `unrecorded`: views the site counted without a source, so the bars still add up to the page views. */
export type SourceKey = ModelViewSource | 'unrecorded';

export type SourcePoint = { date: string; source: SourceKey; views: number };

type SourceStyle = { key: SourceKey; label: string; color: string; dashed?: boolean };

// Stack and legend order. A source keeps its color whatever else is shown. Eight hues are as many as
// stay apart for color-blind viewers (checked on the panel's dark background), so the last four reuse
// one at lower strength, with a dashed line.
export const SOURCE_STYLES: SourceStyle[] = [
  { key: 'search', label: 'Search', color: '#338ced' },
  { key: 'models', label: 'Models page', color: '#e76624' },
  { key: 'home', label: 'Home', color: '#00a888' },
  { key: 'media', label: 'Images, posts and videos', color: '#d28e05' },
  { key: 'other-model', label: 'Other models', color: '#e24d8b' },
  { key: 'external', label: 'Outside Civitai', color: '#0aac23' },
  { key: 'profile', label: 'Creator profiles', color: '#9887ef' },
  { key: 'generator', label: 'Generator', color: '#eb6263' },
  { key: 'collections', label: 'Collections', color: '#2a63a2', dashed: true },
  { key: 'articles', label: 'Articles', color: '#9f4b20', dashed: true },
  { key: 'notifications', label: 'Notifications', color: '#087661', dashed: true },
  { key: 'other', label: 'Other Civitai pages', color: '#91650c', dashed: true },
  { key: 'unrecorded', label: 'Not recorded', color: '#5c5f66' },
];

export type SourceInterval = 'day' | 'week';

/** Monday of the day's week. */
function weekStart(day: string) {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return shiftIso(day, -((weekday + 6) % 7));
}

/** Views per source per day or week. Days still to come are null, not zero. */
export function bucketSources(
  points: SourcePoint[],
  { range, through, interval }: { range: DateRange; through: string; interval: SourceInterval }
) {
  // A week that began last month is labeled by its first day in this one.
  const bucketOf = (day: string) => {
    if (interval === 'day') return day;
    const monday = weekStart(day);
    return monday < range.from ? range.from : monday;
  };
  const buckets = [...new Set(eachDayIso(range).map(bucketOf))];
  const totals = new Map<string, number>();
  for (const { date, source, views } of points) {
    const key = `${source}|${bucketOf(date)}`;
    totals.set(key, (totals.get(key) ?? 0) + views);
  }
  // Before the first recorded view a source is unknown, not zero.
  const recordedDays = points.filter((p) => p.source !== 'unrecorded').map((p) => p.date);
  const first = recordedDays.length ? bucketOf(recordedDays.sort()[0]) : null;
  return {
    buckets,
    valuesFor: (source: SourceKey) =>
      buckets.map((b) => {
        if (b > through) return null;
        if (source !== 'unrecorded' && (!first || b < first)) return null;
        return totals.get(`${source}|${b}`) ?? 0;
      }),
  };
}

export function sourceTotals(points: SourcePoint[]) {
  const totals = new Map<SourceKey, number>();
  for (const { source, views } of points) totals.set(source, (totals.get(source) ?? 0) + views);
  return totals;
}

/** Adds the views no source was recorded for, per day. */
export function withUnrecorded(
  recorded: SourcePoint[],
  totals: { date: string; views: number }[]
): SourcePoint[] {
  const known = new Map<string, number>();
  for (const { date, views } of recorded) known.set(date, (known.get(date) ?? 0) + views);
  const missing = totals
    .map(({ date, views }) => ({
      date,
      source: 'unrecorded' as const,
      views: views - (known.get(date) ?? 0),
    }))
    .filter((p) => p.views > 0);
  return [...recorded, ...missing];
}
