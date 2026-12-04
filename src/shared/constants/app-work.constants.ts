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

// ---------------------------------------------------------------------------
// The App Assistant page (`/apps/build?work=<slug>`).
// ---------------------------------------------------------------------------

/** A version's label: `v0.1.2 (live)` or `v0.1.3 (in review)`. */
export function workVersionLabel(version: string, state: 'live' | 'in-review'): string {
  return `v${version} (${state === 'live' ? 'live' : 'in review'})`;
}

/** The card on a freshly loaded copy. Nothing is sent until the user types. */
export function workLoadedPrompt(version: string, state: 'live' | 'in-review'): string {
  return `Loaded ${workVersionLabel(version, state)}. What do you want to change?`;
}

/** A loaded copy never carries `.env*` files (the seed leaves them out). */
export const WORK_SECRETS_NOTE =
  'Secrets in .env files aren’t copied: add them again before you run anything that needs them.';

/** What the target's notice (`AppWorkNotice`) says, with the version that was loaded. */
export function workNoticeText(
  notice:
    | { kind: 'in-review-by-teammate'; submitterUsername: string | null }
    | { kind: 'civitai-update-in-review' }
    | { kind: 'other-version-in-review' }
    | { kind: 'latest-not-approved'; version: string; status: 'rejected' | 'withdrawn' },
  loaded: { version: string; state: 'live' | 'in-review' }
): string {
  switch (notice.kind) {
    case 'in-review-by-teammate':
      return `In review, submitted by ${
        notice.submitterUsername ? `@${notice.submitterUsername}` : 'a teammate'
      }; your submit waits until it’s decided.`;
    case 'civitai-update-in-review':
      return 'A Civitai update is in review.';
    case 'other-version-in-review':
      return 'Another version is in review; your submit waits until it’s decided.';
    case 'latest-not-approved':
      return `Your latest submission v${notice.version} was ${
        notice.status
      }; this is ${workVersionLabel(loaded.version, loaded.state)}.`;
  }
}

export const WORK_LOADING_MESSAGE = 'Loading your app’s code…';
/** No target for this user (not on the team, gone, or the feature is off for them). */
export const WORK_TARGET_MISSING_MESSAGE = 'This app isn’t available to work on.';
/** The copy could not be made (any reason but the keep-limit). */
export const WORK_CREATE_FAILED_MESSAGE = 'Your app’s code couldn’t be loaded. Try again.';
/** The sleeping apps could not be read, so no copy was made (it might sleep there). */
export const WORK_CHECK_FAILED =
  'Your sleeping apps couldn’t be checked, so nothing was loaded. Try again.';
/** Creating a copy paused the app that was running (one runs at a time). */
export function workPausedNote(app: string): string {
  return `${app} was paused: one app runs at a time.`;
}

/** The drift notice on a `?work=` arrival at a copy that no longer holds the target's source. */
export function workDriftNotice(version: string, state: 'live' | 'in-review'): string {
  return `Your workspace differs from ${workVersionLabel(version, state)}.`;
}
/** The reset button: replace the workspace copy with the target version. */
export function workResetLabel(version: string): string {
  return `Load v${version} instead`;
}
/** What the reset does first, said beside its button. */
export function workResetNote(app: string): string {
  return `You confirm first, and your workspace downloads as ${app}.zip before anything is deleted.`;
}
/** The reset's confirmation: its whole cost, including what the download leaves out. */
export function workResetConfirmTitle(version: string): string {
  return `Replace your workspace with v${version}?`;
}
export function workResetConfirmMessage(app: string, version: string): string {
  return `Your workspace downloads as ${app}.zip, then this copy is deleted and v${version} loads in its place. The download leaves out .env files, keys, logs and caches: anything only there is lost. This cannot be undone.`;
}
export const WORK_RESET_CONFIRM_LABEL = 'Download and replace';
/** The app also sleeps as a copy this one was not woken from: the reset will not touch either. */
export const WORK_RESET_HAS_SLEEPING_COPY =
  'This app also has a sleeping copy this one wasn’t woken from, which may hold work this one doesn’t, so nothing was changed.';
/** The workspace changed between the export and the confirm (a reply still writing): stopped. */
export const WORK_RESET_CHANGED =
  'Your workspace changed while you were deciding, so nothing was deleted. Your download is from before the change; press again to replace it.';
/** The sleeping apps could not be read before the reset: nothing was changed. */
export const WORK_RESET_CHECK_FAILED =
  'Your sleeping apps couldn’t be checked, so nothing was changed. Try again.';
/** The reset stopped at its first step: nothing was deleted. */
export const WORK_RESET_EXPORT_FAILED =
  'Your workspace couldn’t be downloaded first, so nothing was changed.';
/** The reset stopped after the download, before the copy was replaced. */
export const WORK_RESET_FAILED = 'The workspace couldn’t be replaced, so it was left as it is.';
