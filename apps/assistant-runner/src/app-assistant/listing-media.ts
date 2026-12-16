import {
  CAPTURE_APP_SCREENSHOTS,
  SET_APP_ICON,
  createListingMediaTools,
  priceCover,
  type CoverEstimator,
} from '@civitai/app-assistant';
import type { ChatTool } from '@civitai/components-chat/core';

import type { CoverListings } from './cover';

/**
 * `capture_app_screenshots` and `set_app_icon` on the server runner (the rule:
 * `@civitai/app-assistant`'s `listing-media.ts`): the page's own tools. The listing is read through
 * civitai as the run's user (the cover's read), a generated icon is priced on the run's `chat`
 * token, and the dev server is asked whether it runs. The runner never captures, uploads, generates
 * or attaches: the page's card does each of those on the user's press.
 */

/** How long the runner waits for the sandbox to say whether its dev server runs. */
export const DEV_SERVER_STATUS_TIMEOUT_MS = 10_000;

/** What the runner asks the open app's sandbox (its `call`). */
export interface DevServerStatusSandbox {
  call(
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: { timeoutMs?: number }
  ): Promise<{ text: string; isError: boolean }>;
}

/**
 * Whether the open app's dev server runs, from the sandbox's own `dev_server_status` (JSON text with
 * `running`). null when there is no clear answer: never read as "stopped".
 */
export async function devServerRunning(
  sandbox: DevServerStatusSandbox,
  signal?: AbortSignal
): Promise<boolean | null> {
  try {
    const answer = await sandbox.call('dev_server_status', {}, signal, {
      timeoutMs: DEV_SERVER_STATUS_TIMEOUT_MS,
    });
    if (answer.isError) return null;
    const status = JSON.parse(answer.text) as { running?: unknown } | null;
    return typeof status?.running === 'boolean' ? status.running : null;
  } catch {
    return null;
  }
}

export interface RunnerListingMediaDeps {
  /** The app open in the reply now (`AppSandbox.active`), or null. */
  currentApp(): string | null;
  listings: CoverListings;
  estimator: CoverEstimator;
  sandbox: DevServerStatusSandbox;
  /** Ids the offers are named by: per run, so an offer from elsewhere never matches. */
  nextId(): string;
  /** Aborted when the run stops. */
  signal?: AbortSignal;
  seed?(): number;
}

/** The page's own `capture_app_screenshots` and `set_app_icon` (`createListingMediaTools`). */
export function runnerListingMediaTools(deps: RunnerListingMediaDeps): Record<string, ChatTool> {
  return createListingMediaTools({
    currentApp: deps.currentApp,
    listing: (app, signal) => deps.listings.listing(app, signal ?? deps.signal),
    price: (workflow) => priceCover(deps.estimator, workflow),
    devServerRunning: (signal) => devServerRunning(deps.sandbox, signal ?? deps.signal),
    nextId: deps.nextId,
    ...(deps.seed ? { seed: deps.seed } : {}),
  });
}

/** Where listing reads are not set up: both tools say so, and offer nothing. */
export const LISTING_MEDIA_NOT_SET_UP = 'Store screenshots and icons cannot be made here.';

export function unconfiguredListingMediaTools(): Record<string, ChatTool> {
  const tools = createListingMediaTools({
    currentApp: () => null,
    listing: async () => null,
    price: async () => 0,
    devServerRunning: async () => null,
    nextId: () => '',
  });
  const refuse = () => Promise.reject(new Error(LISTING_MEDIA_NOT_SET_UP));
  return {
    [CAPTURE_APP_SCREENSHOTS]: { ...tools[CAPTURE_APP_SCREENSHOTS]!, execute: refuse },
    [SET_APP_ICON]: { ...tools[SET_APP_ICON]!, execute: refuse },
  };
}
