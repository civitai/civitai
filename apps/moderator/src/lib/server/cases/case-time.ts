import { isoDatetimeCompat } from '@civitai/shared/iso-datetime-compat';

/** A naive `datetime-local` value would be read in the server's zone, hours off from what was meant. */
const utcInstant = isoDatetimeCompat({ offset: true });

const FUTURE_SLACK_MS = 2 * 60_000;

export const isBackdated = (entered: string | null, at: Date | string) =>
  entered != null && Date.parse(entered) < new Date(at).getTime() - FUTURE_SLACK_MS;

/** A typed-in UTC time, or the refusal to show for it. */
export function readEnteredTime(raw: string, what: string): Date | string {
  const parsed = utcInstant.safeParse(raw.trim());
  if (!parsed.success) return 'Enter the time in UTC with its offset, e.g. 2026-01-01T12:00:00Z.';
  const at = new Date(parsed.data);
  if (at.getTime() > Date.now() + FUTURE_SLACK_MS) return `The ${what} is in the future.`;
  return at;
}
