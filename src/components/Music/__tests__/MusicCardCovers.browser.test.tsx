import { beforeEach, describe, expect, test } from 'vitest';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import { SongRow } from '~/components/Music/SongRow';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { NsfwLevel } from '~/server/common/enums';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { renderWithProviders } from '../../../../test/component-setup';

// The /music cards (Recently played and the feed's cards and rows) read their covers through their
// list's one covers read; these render those cards over a network whose covers read is pending,
// answered with none, or failed.

const SONG_ID = 7;
const song = {
  id: SONG_ID,
  url: 'song-7.mp3',
  type: 'audio',
  nsfwLevel: NsfwLevel.PG,
  metadata: { title: 'Midnight Arcade', duration: 185 },
  tagIds: [],
  user: { id: 107, username: 'artist7' },
  stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
} as unknown as ImagesInfiniteModel;

type CoverAnswer = 'unanswered' | 'none' | 'error';
let covers: CoverAnswer = 'unanswered';
const coverRequests: number[][] = [];
beforeEach(() => {
  coverRequests.length = 0;
});

function answer(path: string, input: unknown) {
  if (path !== 'image.getSongCovers') return undefined;
  coverRequests.push((input as { ids: number[] }).ids);
  if (covers === 'unanswered') return undefined;
  if (covers === 'error') throw new Error('covers read failed');
  return [];
}

function onNetwork(ui: React.ReactElement) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>{ui}</FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

const cards: [string, () => React.ReactElement][] = [
  [
    'a Song Card',
    () => (
      <SongListProviders name="Recently played" songs={[song]}>
        <div style={{ width: 240 }}>
          <SongCard data={song} height={320} />
        </div>
      </SongListProviders>
    ),
  ],
  [
    'a Song Row',
    () => (
      <SongListProviders name="All music" songs={[song]}>
        <SongRow data={song} index={0} />
      </SongListProviders>
    ),
  ],
];

const tiles = () => document.querySelectorAll('[data-testid="song-cover-tile"]');
const noteArt = () => document.querySelectorAll('[data-testid="music-cover-placeholder"]');

describe.each(cards)('%s on /music', (_name, card) => {
  test('shows the pulsing loading tile while its cover read is pending', async () => {
    covers = 'unanswered';
    await onNetwork(card());

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(SONG_ID);
    await expect.poll(() => tiles().length, { timeout: 5000 }).toBe(1);
    expect(tiles()[0].className).toContain('motion-safe:animate-pulse');
    expect(noteArt()).toHaveLength(0);
  });

  test('shows the note art once the read answers with no cover', async () => {
    covers = 'none';
    await onNetwork(card());

    await expect.poll(() => noteArt().length, { timeout: 5000 }).toBe(1);
    expect(coverRequests.flat()).toContain(SONG_ID);
    expect(tiles()).toHaveLength(0);
  });

  test('shows the note art when the read fails', async () => {
    covers = 'error';
    await onNetwork(card());

    await expect.poll(() => noteArt().length, { timeout: 5000 }).toBe(1);
    expect(coverRequests.flat()).toContain(SONG_ID);
    expect(tiles()).toHaveLength(0);
  });
});
