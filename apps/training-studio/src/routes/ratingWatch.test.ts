import { describe, expect, it } from 'vitest';
import type { DatasetRatingCount } from '$lib/dataset-rating';
import {
  RATING_HOLD_MAX_MS,
  RATING_HOLD_POLL_MS,
  RATING_POLLS,
  RATING_STALL_MS,
  holdsSubmit,
  watchDatasetRating,
  type RatingView,
} from './ratingWatch';

const answer = (unrated: number, paused = false): DatasetRatingCount => ({
  enabled: true,
  matureCount: 0,
  unrated,
  paused,
  verdicts: {},
  levels: {},
});

/** Runs a watch to its end over scripted answers, on a fake clock that each sleep moves on. */
async function watch(
  answers: (DatasetRatingCount | Error)[],
  opts: { hold?: boolean } = {},
  ids = ['a.png', 'b.png', 'c.png', 'd.png']
) {
  let clock = 0;
  let asks = 0;
  const views: RatingView[] = [];
  watchDatasetRating(
    ids,
    {
      ask: async () => {
        // A watch that never ends would spin on these instant fakes and hang the suite instead of failing.
        if (asks > 1000) throw new Error('the watch never ended');
        const next = answers[Math.min(asks++, answers.length - 1)]!;
        if (next instanceof Error) throw next;
        return next;
      },
      onAnswer: () => undefined,
      onView: (view) => views.push(view),
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    },
    opts
  );
  // A watch that ends shows nothing more: wait until no ask is pending.
  for (let last = -1; last !== asks; ) {
    last = asks;
    await new Promise((r) => setTimeout(r, 0));
  }
  return { views, asks, last: views.at(-1) };
}

describe('Review waits for the dataset to be rated', () => {
  it('holds Start while rating runs, and lets it go once every image is rated', async () => {
    const { views, last } = await watch([answer(3), answer(1), answer(0)], { hold: true });
    expect(views[0]).toEqual({ kind: 'rating', unrated: 3, total: 4 });
    expect(holdsSubmit(views[0]!, false)).toBe(true);
    expect(last).toEqual({ kind: 'rated' });
    expect(holdsSubmit(last!, false)).toBe(false);
  });

  it('Start now lets Start go while rating still runs', () => {
    const view: RatingView = { kind: 'rating', unrated: 3, total: 4 };
    expect(holdsSubmit(view, false)).toBe(true);
    expect(holdsSubmit(view, true)).toBe(false);
  });

  it('a pause lets Start go for the rest of the visit', async () => {
    const { views, last, asks } = await watch([answer(3), answer(3, true), answer(3)], {
      hold: true,
    });
    expect(last).toEqual({ kind: 'paused', unrated: 3 });
    expect(holdsSubmit(last!, false)).toBe(false);
    // A later answer from a pod that is not paused does not hold Start again.
    expect(asks).toBe(2);
    expect(views).toHaveLength(2);
  });

  it('counts only images: a video is never rated, so it does not keep Start waiting', async () => {
    const { views, last } = await watch([answer(3), answer(1)], { hold: true }, [
      'a.png',
      'b.png',
      'c.jpg',
      'clip.mp4',
    ]);
    expect(views[0]).toEqual({ kind: 'rating', unrated: 2, total: 3 });
    expect(last).toEqual({ kind: 'rated' });
  });

  it('stops waiting when rating makes no progress', async () => {
    const { last, asks } = await watch([answer(3), answer(2)], { hold: true });
    expect(last).toEqual({ kind: 'stalled', unrated: 2 });
    expect(holdsSubmit(last!, false)).toBe(false);
    // Gave up once the stall window passed, so the ask count is bounded by it.
    expect(asks).toBeGreaterThan(RATING_STALL_MS / RATING_HOLD_POLL_MS);
    expect(asks).toBeLessThan((2 * RATING_STALL_MS) / RATING_HOLD_POLL_MS);
  });

  it('stops waiting at the overall cap even while rating keeps making slow progress', async () => {
    const slow = Array.from({ length: 500 }, (_, i) => answer(500 - i));
    const { last, asks } = await watch(
      slow,
      { hold: true },
      Array.from({ length: 500 }, (_, i) => `${i}.png`)
    );
    expect(last?.kind).toBe('stalled');
    expect(asks).toBeLessThanOrEqual(RATING_HOLD_MAX_MS / RATING_HOLD_POLL_MS + 1);
  });

  it('a failed ask lets Start go, the images left on their upload rating', async () => {
    const { last } = await watch([answer(3), new Error('network')], { hold: true });
    expect(last).toEqual({ kind: 'stalled', unrated: 3 });
  });

  it('rating off for this user: no hold', async () => {
    const { last } = await watch([{ enabled: false }], { hold: true });
    expect(last).toEqual({ kind: 'off' });
  });
});

it('the Data step stops asking after a few polls', async () => {
  const { asks, last } = await watch([answer(3)]);
  expect(asks).toBe(RATING_POLLS);
  expect(last).toEqual({ kind: 'rating', unrated: 3, total: 4 });
});
