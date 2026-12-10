/** The UTC day or month containing `now`. */
export function calendarWindow(type: 'utc-day' | 'utc-month', now: number) {
  const d = new Date(now);
  const start =
    type === 'utc-day'
      ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
      : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const end =
    type === 'utc-day'
      ? new Date(start.getTime() + 24 * 60 * 60 * 1000)
      : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return { start, end };
}
