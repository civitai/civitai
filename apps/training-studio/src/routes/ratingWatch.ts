import {
  RATING_PAUSED_NOTE,
  UPLOAD_RATING_NOTE,
  type DatasetRatingCount,
} from '$lib/dataset-rating';
import { isImageAir } from '$lib/media';

type RatingAnswer = Extract<DatasetRatingCount, { enabled: true }>;

/** Where rating a dataset stands. `off`: the v2 rating is off for this user, or the first ask failed.
 *  `stalled`: the wait ended or errored with images still unrated; they stay on their upload rating. */
export type RatingView =
  | { kind: 'off' }
  | { kind: 'rating'; unrated: number; total: number }
  | { kind: 'paused'; unrated: number }
  | { kind: 'stalled'; unrated: number }
  | { kind: 'rated' };

/** Polls on the Data step, where nothing waits on the answer. */
export const RATING_POLLS = 6;
export const RATING_POLL_MS = 5000;
/** While paused: slower, and past the longest all-users pause (5 min), so the note lifts with it. */
export const RATING_PAUSED_POLL_MS = 60_000;
/** On Review: each ask reads every file of the dataset again, so it waits longer between them. */
export const RATING_HOLD_POLL_MS = 10_000;
/** Review waits for rating no longer than this in all, and stops waiting once the unrated count has
 *  not dropped for RATING_STALL_MS. */
export const RATING_HOLD_MAX_MS = 15 * 60_000;
export const RATING_STALL_MS = 2 * 60_000;

/** Review holds Start while images are being rated, until the user starts anyway. */
export const holdsSubmit = (view: RatingView, startNow: boolean) =>
  view.kind === 'rating' && !startNow;

/** Under Start once it no longer waits: why images not rated yet count from their upload rating. */
export function ratingNote(view: RatingView, startNow: boolean): string | null {
  if (view.kind === 'paused') return RATING_PAUSED_NOTE;
  if (view.kind === 'stalled' || (view.kind === 'rating' && startNow)) return UPLOAD_RATING_NOTE;
  return null;
}

export function ratingProgressMessage(view: Extract<RatingView, { kind: 'rating' }>): string {
  const rated = Math.max(0, view.total - view.unrated);
  const images = view.unrated === 1 ? '1 image' : `${view.unrated.toLocaleString()} images`;
  return `Rating ${images}… (${rated.toLocaleString()} of ${view.total.toLocaleString()} rated)`;
}

export interface RatingWatchDeps {
  ask(blobIds: string[]): Promise<DatasetRatingCount>;
  /** Each answer, for the tiles and the count, before its view is shown. */
  onAnswer(res: RatingAnswer): void;
  onView(view: RatingView): void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Polls the server to rate a dataset and reports how far it got; each ask also starts rating what is
 *  left. With `hold` (Review), it polls until every image is rated, rating pauses, or the wait stalls or
 *  runs out; without (the Data step), it stops after RATING_POLLS. Only images are rated, so other files
 *  are left out of the counts. An error ends the watch: `stalled` if images were left unrated, else `off`. */
export function watchDatasetRating(
  blobIds: string[],
  deps: RatingWatchDeps,
  { delayMs = 0, hold = false }: { delayMs?: number; hold?: boolean } = {}
): () => void {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  let stopped = false;
  let unrated: number | undefined;
  // The server counts every file it was sent as unrated until rated, and only images get rated.
  const others = blobIds.filter((id) => !isImageAir(id)).length;
  const total = blobIds.length - others;
  const show = (view: RatingView) => {
    if (!stopped) deps.onView(view);
  };

  const run = async () => {
    if (delayMs > 0) await sleep(delayMs);
    const started = now();
    let fewest = Infinity;
    let droppedAt = started;
    for (let poll = 1; ; poll++) {
      if (stopped) return;
      const res = await deps.ask(blobIds);
      if (stopped) return;
      if (!res.enabled) return show({ kind: 'off' });
      deps.onAnswer(res);
      unrated = Math.max(0, res.unrated - others);
      if (unrated === 0) return show({ kind: 'rated' });
      if (res.paused) {
        show({ kind: 'paused', unrated });
        // A pause lets Review's Start go for the visit: one pod may answer paused and the next not, and
        // Start must not flip between held and free with each answer.
        if (hold) return;
      } else show({ kind: 'rating', unrated, total });
      if (!hold) {
        if (poll >= RATING_POLLS) return;
      } else {
        if (unrated < fewest) {
          fewest = unrated;
          droppedAt = now();
        }
        if (now() - started >= RATING_HOLD_MAX_MS || now() - droppedAt >= RATING_STALL_MS)
          return show({ kind: 'stalled', unrated });
      }
      await sleep(res.paused ? RATING_PAUSED_POLL_MS : hold ? RATING_HOLD_POLL_MS : RATING_POLL_MS);
    }
  };

  if (blobIds.length === 0) show({ kind: 'off' });
  else
    run().catch(() => {
      show(unrated ? { kind: 'stalled', unrated } : { kind: 'off' });
    });
  return () => {
    stopped = true;
  };
}
