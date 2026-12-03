import dayjs from '~/shared/utils/dayjs';

/** A window bound as a `datetime-local` value read in UTC, never the browser's zone. */
export const toUtcInput = (date: Date | null | undefined) =>
  date ? dayjs.utc(date).format('YYYY-MM-DDTHH:mm') : '';

/** The instant a UTC `datetime-local` value names, as ISO with `Z`; empty clears the bound. */
export const fromUtcInput = (value: string) =>
  value ? dayjs.utc(value, 'YYYY-MM-DDTHH:mm', true).toISOString() : null;
