// Runtime values the browser buffers import. Keep zod and server schema code out of this file: it
// ships in every page's bundle.
import type { TrackActionInput, TrackBatchEvent } from '~/server/schema/track.schema';

export const TRACK_BATCH_MAX = 100;

// Closed enum: the column is LowCardinality(String), and free text from a tampered client would
// blow up its dictionary.
export const IMPRESSION_SURFACES = [
  'home',
  'images',
  'videos',
  'posts',
  'models',
  'articles',
  'collections',
  'bounties',
  'search',
  'user',
  'hubs',
  'challenges',
  '3d-models',
  'ecosystems',
  'tag',
  'tools',
  'comics',
  'crucibles',
  'events',
  'other',
] as const;

// Server ceiling per event, so a tampered body can't become an unbounded ClickHouse insert.
export const IMPRESSION_ENTITIES_MAX = 250;

// `addAction` kinds flushed at once instead of coalesced: a browser crash is not covered by
// sendBeacon (it fires only on navigation/tab-hide), so a buffered one would be lost. Limited to
// money/conversion and child-safety events, chosen to stay low-volume; when in doubt, add it here.
export const IMMEDIATE_FLUSH_ACTION_TYPES = new Set<TrackActionInput['type']>([
  // money / conversion
  'Generator_Submit',
  'PurchaseFunds_Confirm',
  'PurchaseFunds_Cancel',
  'NotEnoughFunds',
  'Tip_Confirm',
  'AddToBounty_Confirm',
  'AwardBounty_Confirm',
  'Membership_Cancel',
  'Membership_Downgrade',
  // child-safety: must never be crash-lost
  'CSAM_Help_Triggered',
]);

// Searches are never immediate; they always batch.
export function isImmediateFlushTrackEvent(event: TrackBatchEvent): boolean {
  return event.kind === 'action' && IMMEDIATE_FLUSH_ACTION_TYPES.has(event.data.type);
}
