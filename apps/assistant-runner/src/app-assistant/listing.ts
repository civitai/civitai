import {
  BLOCK_SLUG,
  LISTING_NOT_SET_UP,
  SHOW_LISTING,
  createShowListingTool,
  listingManifestTextOf,
  type AssistantListingDeps,
  type ListingManifestText,
  type ReadAssistantListing,
} from '@civitai/app-assistant';
import type { ChatTool } from '@civitai/components-chat/core';

import { exactTextOf } from './platform-updates';
import type { SdkPinSandbox } from './sdk-pin';

/**
 * The open app's store listing on the server runner (the rule: `@civitai/app-assistant`'s
 * `listing-state.ts`): civitai's read as the run's user (`CivitaiCovers.forRun`'s
 * `assistantListing`), with the open app's listing text read from its block.manifest.json through
 * its sandbox tools, never from the model.
 */
export function openAppListingDeps(
  sandbox: SdkPinSandbox,
  read: ReadAssistantListing,
  signal?: AbortSignal
): AssistantListingDeps {
  return {
    currentApp: () => sandbox.active?.app ?? null,
    // The read stops with the run, and with the read's own bound (`readOpenAppListing`).
    read: (app, opts, s) =>
      read(app, opts, s && signal ? AbortSignal.any([s, signal]) : s ?? signal),
    manifest: () => openAppListingText(sandbox, signal),
  };
}

/** The open app's listing text from its block.manifest.json; null when it cannot be read. */
export async function openAppListingText(
  sandbox: SdkPinSandbox,
  signal?: AbortSignal
): Promise<ListingManifestText | null> {
  const app = sandbox.active?.app;
  if (!app || !BLOCK_SLUG.test(app)) return null;
  try {
    const read = await sandbox.call('read_file', { path: `${app}/block.manifest.json` }, signal);
    const text = read.isError ? null : exactTextOf(read.text);
    return text === null ? null : listingManifestTextOf(text);
  } catch {
    return null;
  }
}

/** `show_listing` on the runner: the page's own tool (`createShowListingTool`). */
export function runnerListingTools(deps: AssistantListingDeps): Record<string, ChatTool> {
  return createShowListingTool(deps);
}

/**
 * The listing deps where civitai's listing read is not set up: every read fails as unreadable, so
 * the gate FAILS CLOSED (report_ready says the listing could not be read; submit_for_review is
 * refused) rather than offering a submit no listing was checked for.
 */
export function unconfiguredListingDeps(
  sandbox: SdkPinSandbox,
  signal?: AbortSignal
): AssistantListingDeps {
  return {
    currentApp: () => sandbox.active?.app ?? null,
    read: async () => {
      throw new Error(LISTING_NOT_SET_UP);
    },
    manifest: () => openAppListingText(sandbox, signal),
  };
}

/** `show_listing` where civitai's listing read is not set up: it says so. */
export function unconfiguredListingTools(): Record<string, ChatTool> {
  const tool = createShowListingTool({
    currentApp: () => null,
    read: async () => null,
    manifest: async () => null,
  })[SHOW_LISTING]!;
  return {
    [SHOW_LISTING]: { ...tool, execute: () => Promise.reject(new Error(LISTING_NOT_SET_UP)) },
  };
}
