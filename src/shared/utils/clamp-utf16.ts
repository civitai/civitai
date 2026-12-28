import { APP_FEEDBACK_LONE_SURROGATE } from '~/server/schema/app-feedback.schema';

/**
 * At most `max` UTF-16 units (the unit zod's `.max()` counts), never ending on half of a
 * surrogate pair, and with any lone surrogate already in the text removed: either would make the
 * stored text invalid and the write fail. Client-safe.
 */
export function clampUtf16Units(text: string, max: number): string {
  const whole = text.replace(APP_FEEDBACK_LONE_SURROGATE, '');
  if (whole.length <= max) return whole;
  const cut = whole.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}
