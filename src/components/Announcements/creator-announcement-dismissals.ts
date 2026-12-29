import { recordAnnouncementDismissals } from '~/components/Announcements/announcement-dismissal-sync';
import { createDismissalStore, localStorageDismissalStorage } from '~/store/dismissal-store';

/**
 * Dismissed creator announcements, in localStorage rather than the announcements cookie.
 *
 * The cookie exists so the SERVER can render the sitewide carousel at its true height from
 * frame 0, and its bucket map is `Record<AnnouncementType, number[]>` — deliberately a
 * closed literal, so a creator bucket cannot be added without widening `AnnouncementType`,
 * which is what the sitewide queries filter on. Creator announcements render only in the
 * notifications panel, which is client-only and never SSRs, so none of the cookie's
 * property is needed here and paying for it would mean reaching into sitewide filtering.
 */
export const CREATOR_ANNOUNCEMENTS_DISMISSED_KEY = 'creator-announcements-dismissed';

const BUCKET = 'creators';
/** Marked as read: out of the badge, still in the panel. Kept on this device only. */
const READ_BUCKET = 'read';

const store = createDismissalStore<number, typeof BUCKET | typeof READ_BUCKET>({
  storage: localStorageDismissalStorage({
    key: CREATOR_ANNOUNCEMENTS_DISMISSED_KEY,
    buckets: [BUCKET, READ_BUCKET],
    isId: (value): value is number => typeof value === 'number',
  }),
  defaultBucket: BUCKET,
});

export const useDismissedCreatorAnnouncements = () => store.useDismissed();
export const useReadCreatorAnnouncements = () => store.useDismissed(READ_BUCKET);

export function markCreatorAnnouncementsRead(ids: number[]) {
  store.dismiss(ids, READ_BUCKET);
}

export function dismissCreatorAnnouncements(ids: number | number[]) {
  store.dismiss(ids);
  recordAnnouncementDismissals(ids);
}

/**
 * The account-level merge's way in. Local only: routing it through `dismissCreatorAnnouncements`
 * would send every merged id back to the server it just came from.
 */
export function mergeDismissedCreatorAnnouncements(ids: number[]) {
  store.dismiss(ids);
}

/**
 * The panel renders these and the badge counts the unread ones among them, so the predicate has
 * one owner: a dismissed card must never be counted.
 */
export function selectUndismissedAnnouncements<T extends { id: number }>(
  announcements: T[],
  dismissedIds: number[]
) {
  return announcements.filter((x) => !dismissedIds.includes(x.id));
}

export function pruneDismissedCreatorAnnouncements(live: Iterable<number>) {
  const ids = [...live];
  store.prune(ids);
  store.prune(ids, READ_BUCKET);
}

/**
 * Drop every dismissal and read mark. Exists for tests: resetting by pruning against an empty live set
 * would depend on the very behaviour `AnnouncementsPanel` guards against, so the day anyone
 * hardens `pruneDismissals` to refuse an empty set, the reset would silently no-op and the
 * leak would surface as a timeout on an unrelated control.
 */
export function clearDismissedCreatorAnnouncements() {
  store.useStore.setState({ dismissed: { [BUCKET]: [], [READ_BUCKET]: [] } });
}
