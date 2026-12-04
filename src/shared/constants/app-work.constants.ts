/**
 * "WORK ON THIS APP" — the owner and accepted editors of an on-site app open its newest submitted
 * version in App Assistant. Server refusals and the App Assistant page's query parameter.
 */

/** The button's label, on the listing, the store page, My apps and the running app's ⋮ menu. */
export const WORK_ACTION_LABEL = 'Work on this app';

/** The App Assistant page's query parameter naming the app to work on (its slug). */
export const WORK_QUERY_PARAM = 'work';

/**
 * Per-user caps on loading an app's code with "Work on this app", each a usage-limit registry
 * entry (`app-usage-limits.ts`). Each load builds and uploads a copy of the app's source.
 */
export const WORK_START_LIMIT_IDS = ['apps.work-starts-hourly', 'apps.work-starts-daily'] as const;

/** Refusals of `appListings.startWork`, pinned whole by the tests. */
export const WORK_SETTING_DISABLED_MESSAGE =
  '“Work on this app” is not available for your account yet.';
/** Also the answer for anyone outside the app's team: identical to a missing app. */
export const WORK_APP_UNAVAILABLE_MESSAGE = 'This app isn’t available.';
export const WORK_UNAVAILABLE_HERE_MESSAGE = '“Work on this app” isn’t available on this site yet.';
export const WORK_TOO_LARGE_MESSAGE = 'This app is too large to open in App Assistant.';
export const WORK_BUSY_MESSAGE = 'Loading apps is busy right now. Try again in a moment.';
export const WORK_SOURCE_UNREADABLE_MESSAGE = 'This app’s code couldn’t be loaded.';
export const WORK_BLOCK_ID_MISMATCH_MESSAGE =
  'This version’s manifest names a different app, so it can’t be loaded here.';

/**
 * The work-start refusal, naming the user's resolved hourly and daily limits. A disabled window
 * (an override, `Infinity`) is left out rather than named.
 */
export function workRateLimitedMessage(hourly: number, daily: number): string {
  const limits = [
    Number.isFinite(hourly) ? `${hourly} times an hour` : null,
    Number.isFinite(daily) ? `${daily} ${Number.isFinite(hourly) ? '' : 'times '}a day` : null,
  ].filter((part): part is string => part !== null);
  return `You can load an app’s code up to ${limits.join(' and ')}. Try again later.`;
}
