import type { BlockHostSurface } from '~/components/AppBlocks/blockInitFragmentGate';
import { WORK_QUERY_PARAM } from '~/shared/constants/app-work.constants';
import { canAccessAppAssistant } from '~/shared/utils/app-blocks-access';

/**
 * "WORK ON THIS APP" — the pure half of the entry points' gate (no providers, no queries), so a
 * surface that reads its flags its own way (My apps) shares the rule without the React half.
 * Each gate only HIDES; who is on the team is the server's answer.
 */

type WorkFlags = { appBlocks?: boolean; appAssistant?: boolean; appBlocksWorkOnApp?: boolean };

/** The viewer-side gate: signed in, with App Assistant and the `app-blocks-work-on-app` flag. */
export function canOfferWork(features: WorkFlags | null | undefined, signedIn: boolean): boolean {
  return signedIn && !!features && canAccessAppAssistant(features) && !!features.appBlocksWorkOnApp;
}

/** The App Assistant URL that opens the app with "Work on this app". */
export function workAssistantHref(slug: string): string {
  return `/apps/build?${WORK_QUERY_PARAM}=${encodeURIComponent(slug)}`;
}

/**
 * Which app hosts offer "Work on this app" in the ⋮ menu. Unlike Fork, a private run (a delisted
 * or suspended app) still belongs to its team: the item asks the server by the app's slug, not
 * through the store's listing read, which a delisted app is not in. Not on the dev tunnel (the
 * author is already running their own code) nor the review preview (a moderator's view). A total
 * `Record`, so a new host surface is a compile error here until someone decides.
 */
export const WORK_HOST_SURFACES: Record<BlockHostSurface, boolean> = {
  'model-slot': true,
  'page-run': true,
  'private-run': true,
  'dev-tunnel': false,
  'review-preview': false,
};
