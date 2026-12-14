import { describe, expect, it } from 'vitest';
import {
  isFeedWithoutHot,
  isSortAvailable,
  resolveFeedSort,
  withheldSortReason,
} from '~/components/Filters/sort-availability';
import { ImageSort, ImageSortHidden, ModelSort } from '~/server/common/enums';
import type { FilterSubTypes } from '~/providers/FiltersProvider';
import parity from './sort-availability.parity.json';
import { feedSortExempt } from '~/server/utils/image-feed-sort';

// The three availabilities the rule distinguishes. `.green` is the domain that
// withholds Newest and Oldest outright; SFW-by-choice (also a guest on .red)
// withholds Newest on the images and videos feeds; a moderator is offered everything.
const green = { isModerator: false, canViewNsfw: false, showNsfw: false };
const sfwByChoice = { isModerator: false, canViewNsfw: true, showNsfw: false };
const moderator = { isModerator: true, canViewNsfw: false, showNsfw: false };

describe('resolveFeedSort', () => {
  it('replaces a sort the menu withholds, on every image-bearing feed', () => {
    for (const type of ['images', 'videos', 'modelImages'] as const) {
      expect(resolveFeedSort({ type, value: ImageSort.Newest }, green)).toBe(
        ImageSort.MostReactions
      );
      expect(resolveFeedSort({ type, value: ImageSort.Oldest }, green)).toBe(
        ImageSort.MostReactions
      );
    }
  });

  it('leaves a sort the menu offers alone', () => {
    expect(resolveFeedSort({ type: 'images', value: ImageSort.MostReactions }, green)).toBe(
      ImageSort.MostReactions
    );
    expect(resolveFeedSort({ type: 'images', value: ImageSort.Newest }, moderator)).toBe(
      ImageSort.Newest
    );
    // Oldest survives SFW-by-choice: that half of the rule is about a freshly
    // posted image, and an oldest-first feed does not front one.
    expect(resolveFeedSort({ type: 'images', value: ImageSort.Oldest }, sfwByChoice)).toBe(
      ImageSort.Oldest
    );
  });

  // hq:newest_sort_withheld_vg9h: /videos answers Newest the way /images does.
  it('withholds Newest on videos exactly where it does on images', () => {
    const matureOn = { isModerator: false, canViewNsfw: true, showNsfw: true };
    for (const type of ['images', 'videos'] as const) {
      expect(isSortAvailable({ type, value: ImageSort.Newest }, sfwByChoice), type).toBe(false);
      expect(resolveFeedSort({ type, value: ImageSort.Newest }, sfwByChoice), type).toBe(
        ImageSort.MostReactions
      );
      expect(withheldSortReason({ type, value: ImageSort.Newest }, sfwByChoice), type).toBe(
        'Newest needs mature content turned on.'
      );
      expect(resolveFeedSort({ type, value: ImageSort.Newest }, matureOn), type).toBe(
        ImageSort.Newest
      );
      expect(resolveFeedSort({ type, value: ImageSort.Newest }, moderator), type).toBe(
        ImageSort.Newest
      );
    }
  });

  it('does not touch a feed that is not made of images', () => {
    // The control for the loop above: `isSortAvailable` withholds Newest from
    // these types too, so an unscoped resolver would rewrite them and this is the
    // only assertion that would catch it.
    expect(isSortAvailable({ type: 'models', value: ModelSort.Newest }, green)).toBe(false);
    expect(resolveFeedSort({ type: 'models', value: ModelSort.Newest }, green)).toBe(
      ModelSort.Newest
    );
    expect(resolveFeedSort({ type: 'threads', value: 'Newest' }, green)).toBe('Newest');
  });

  // Green viewers are withheld Newest and Oldest, so Hot is their only recency-ordered
  // sort. A `value.includes(...)`-style broadening of the rule would strand them.
  it('offers Hot to a viewer who cannot see NSFW, unlike Newest and Oldest', () => {
    expect(isSortAvailable({ type: 'models', value: ModelSort.Hot }, green)).toBe(true);
    expect(isSortAvailable({ type: 'models', value: ModelSort.Newest }, green)).toBe(false);
    expect(isSortAvailable({ type: 'models', value: ModelSort.Oldest }, green)).toBe(false);
    expect(resolveFeedSort({ type: 'models', value: ModelSort.Hot }, green)).toBe(ModelSort.Hot);
  });

  it('never returns a sort the menu would hide', () => {
    // The property the whole thing exists for, over every images sort the menu
    // can offer and all three availabilities.
    const hidden = Object.values(ImageSortHidden);
    const sorts = Object.values(ImageSort).filter((s) => !hidden.includes(s));
    expect(sorts).toHaveLength(6);

    for (const availability of [green, sfwByChoice, moderator]) {
      for (const value of sorts) {
        const resolved = resolveFeedSort({ type: 'images', value }, availability);
        expect(isSortAvailable({ type: 'images', value: resolved }, availability)).toBe(true);
      }
    }
  });
});

describe('the image Hot sort', () => {
  const on = { ...moderator, hotSort: true };

  it('is offered on images and videos only with the flag on', () => {
    for (const type of ['images', 'videos'] as const) {
      expect(isSortAvailable({ type, value: ImageSort.Hot }, on)).toBe(true);
      // A moderator too: the flag is not a viewer rule.
      expect(isSortAvailable({ type, value: ImageSort.Hot }, moderator)).toBe(false);
      expect(resolveFeedSort({ type, value: ImageSort.Hot }, moderator)).toBe(
        ImageSort.MostReactions
      );
    }
    expect(isSortAvailable({ type: 'music', value: ImageSort.Hot }, on)).toBe(false);
  });

  it('is withheld on the model gallery, which nothing serves in Hot', () => {
    expect(isSortAvailable({ type: 'modelImages', value: ImageSort.Hot }, on)).toBe(false);
    expect(resolveFeedSort({ type: 'modelImages', value: ImageSort.Hot }, on)).toBe(
      ImageSort.MostReactions
    );
    expect(withheldSortReason({ type: 'modelImages', value: ImageSort.Hot }, on)).toBe(
      "Hot isn't available on this feed yet."
    );
  });

  it('does not blame mature content for a stored Hot while the flag is off', () => {
    // canViewNsfw: the availability that gives every other withheld sort the mature-content reason.
    const off = { isModerator: false, canViewNsfw: true, showNsfw: false };
    expect(withheldSortReason({ type: 'images', value: ImageSort.Newest }, off)).toBe(
      'Newest needs mature content turned on.'
    );
    expect(withheldSortReason({ type: 'images', value: ImageSort.Hot }, off)).toBe(
      "Hot isn't available here."
    );
  });

  it('is withheld on a feed it has no order for, and the menu says why', () => {
    const followed = { ...on, withoutHot: isFeedWithoutHot({ followed: true }) };
    expect(isSortAvailable({ type: 'images', value: ImageSort.Hot }, followed)).toBe(false);
    expect(withheldSortReason({ type: 'images', value: ImageSort.Hot }, followed)).toBe(
      "Hot isn't available on this feed yet."
    );
    expect(isFeedWithoutHot({ tags: [1] } as object)).toBe(false);
    for (const filters of [{ hubId: 1 }, { newCreators: true }, { postId: 2 }, { ids: [3] }])
      expect(isFeedWithoutHot(filters), JSON.stringify(filters)).toBe(true);
  });
});

describe('a Hot request the feed answered in another sort', () => {
  it('drops Hot from the menu and says why, without touching another sort', () => {
    const refused = { ...moderator, hotSort: true, refusedHot: true };
    expect(isSortAvailable({ type: 'images', value: ImageSort.Hot }, refused)).toBe(false);
    expect(resolveFeedSort({ type: 'images', value: ImageSort.Hot }, refused)).toBe(
      ImageSort.MostReactions
    );
    expect(withheldSortReason({ type: 'images', value: ImageSort.Hot }, refused)).toBe(
      "Hot isn't available on this feed yet."
    );
    expect(withheldSortReason({ type: 'images', value: ImageSort.Newest }, refused)).toBeNull();
  });
});

describe('withheldSortReason', () => {
  it.each([
    [sfwByChoice, ImageSort.Newest, 'Newest needs mature content turned on.'],
    [green, ImageSort.Oldest, "Oldest isn't available here."],
    [green, ImageSort.Newest, "Newest isn't available here."],
    [moderator, ImageSort.Newest, null],
    [sfwByChoice, ImageSort.Oldest, null],
    [green, ImageSort.MostReactions, null],
  ])('%o on %s', (availability, value, reason) => {
    expect(withheldSortReason({ type: 'images', value }, availability)).toBe(reason);
  });

  it('says nothing on a feed that keeps its sort', () => {
    expect(withheldSortReason({ type: 'models', value: ModelSort.Newest }, green)).toBeNull();
  });
});

describe('resolveFeedSort parity cases', () => {
  // The same file drives apps/feed-go's browsing.ResolveFeedSort test, so the two rules cannot drift.
  it('serves every case in sort-availability.parity.json', () => {
    for (const { type, sort, want, ...availability } of parity.cases) {
      expect(
        resolveFeedSort({ type: type as FilterSubTypes, value: sort }, availability),
        JSON.stringify({ type, sort, ...availability })
      ).toBe(want);
    }
  });
});

describe('feedSortExempt parity cases', () => {
  // The `exempt` cases drive apps/feed-go's browsing.FeedSortExempt test too.
  it('exempts every case in sort-availability.parity.json that wants it', () => {
    expect(parity.exempt.length).toBeGreaterThan(0);
    for (const { name, collectionId, userId, sessionUserId, want } of parity.exempt) {
      expect(feedSortExempt({ collectionId, userId }, sessionUserId || undefined), name).toBe(want);
    }
  });
});
