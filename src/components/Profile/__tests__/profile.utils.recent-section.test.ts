import { describe, expect, it } from 'vitest';
import {
  getAllAvailableProfileSections,
  shouldDisplayUserNullState,
} from '~/components/Profile/profile.utils';
import type { ProfileSectionSchema } from '~/server/schema/user-profile.schema';

// Every other section switched off, so "Most recent" alone decides what the page shows.
const onlyRecent: ProfileSectionSchema[] = [
  { key: 'showcase', enabled: false },
  { key: 'popularModels', enabled: false },
  { key: 'popularArticles', enabled: false },
  { key: 'modelsOverview', enabled: false },
  { key: 'imagesOverview', enabled: false },
  { key: 'recentReviews', enabled: false },
  { key: 'shop', enabled: false },
  { key: 'onSale', enabled: false },
  { key: 'creatorJourney', enabled: false },
  { key: 'recent', enabled: true },
  { key: 'music', enabled: false },
];
const userWithProfile = {
  bannedAt: null,
  profile: { profileSectionsSettings: onlyRecent, showcaseItems: [] },
} as never;
const overview = (counts: {
  imageCount?: number;
  videoCount?: number;
  articleCount?: number;
  audioCount?: number;
}) => ({
  modelCount: 3,
  imageCount: 0,
  videoCount: 0,
  articleCount: 0,
  hasReceivedReviews: false,
  audioCount: 0,
  ...counts,
});

describe('shouldDisplayUserNullState with the Most recent section', () => {
  it.each([{ imageCount: 2 }, { videoCount: 1 }, { articleCount: 1 }])(
    'shows the profile when Most recent has something to show (%o)',
    (counts) => {
      expect(
        shouldDisplayUserNullState({
          overview: overview(counts),
          userWithProfile,
          withRecentSection: true,
        })
      ).toBe(false);
    }
  );

  it('shows the empty state when Most recent has nothing to show', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({}),
        userWithProfile,
        withRecentSection: true,
      })
    ).toBe(true);
  });

  it('ignores Most recent for a viewer without the redesign, who cannot see it', () => {
    expect(
      shouldDisplayUserNullState({ overview: overview({ imageCount: 2 }), userWithProfile })
    ).toBe(true);
  });
});

describe('where Most recent sits on the Overview', () => {
  it('opens the page for a creator who never saved a section order', () => {
    expect(getAllAvailableProfileSections([])[0]).toEqual({ key: 'recent', enabled: true });
  });

  it('joins a saved order at the end, leaving the saved sections where they were', () => {
    const sections = getAllAvailableProfileSections([
      { key: 'imagesOverview', enabled: true },
      { key: 'popularModels', enabled: true },
    ]);
    expect(sections.slice(0, 2).map((s) => s.key)).toEqual(['imagesOverview', 'popularModels']);
    expect(sections.slice(-4).map((s) => s.key)).toEqual(['recent', 'music', 'holiday', 'folders']);
  });
});

describe('shouldDisplayUserNullState with the Music section', () => {
  // Every other section off, so the Music section alone decides.
  const onlyMusic = {
    bannedAt: null,
    profile: {
      profileSectionsSettings: onlyRecent.map((s) => ({ ...s, enabled: s.key === 'music' })),
      showcaseItems: [],
    },
  } as never;

  it('shows the profile when the creator has songs', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({ audioCount: 2 }),
        userWithProfile: onlyMusic,
        withMusicSection: true,
      })
    ).toBe(false);
  });

  it('shows the empty state when the creator has no songs', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({}),
        userWithProfile: onlyMusic,
        withMusicSection: true,
      })
    ).toBe(true);
  });

  it('ignores the Music section for a viewer without the music flag, who cannot see it', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({ audioCount: 2 }),
        userWithProfile: onlyMusic,
      })
    ).toBe(true);
  });
});

describe('shouldDisplayUserNullState with the Folders section', () => {
  // Every other section off, so the Folders section alone decides.
  const onlyFolders = {
    bannedAt: null,
    profile: {
      profileSectionsSettings: [
        ...onlyRecent.map((s) => ({ ...s, enabled: false })),
        { key: 'folders', enabled: true },
      ],
      showcaseItems: [],
    },
  } as never;

  it('shows the profile when the section has folders to show', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({}),
        userWithProfile: onlyFolders,
        withFoldersSection: true,
        folderCount: 2,
      })
    ).toBe(false);
  });

  it('shows the empty state when the section has no folders to show', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({}),
        userWithProfile: onlyFolders,
        withFoldersSection: true,
        folderCount: 0,
      })
    ).toBe(true);
  });

  it('ignores the Folders section for a viewer without the folder flags, who cannot see it', () => {
    expect(
      shouldDisplayUserNullState({
        overview: overview({}),
        userWithProfile: onlyFolders,
        folderCount: 2,
      })
    ).toBe(true);
  });
});
