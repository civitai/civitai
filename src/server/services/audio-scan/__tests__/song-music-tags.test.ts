import { describe, expect, it } from 'vitest';
import type { MusicTags } from '~/server/services/audio-scan/song-music-tags';
import {
  nextSongTaggingStep,
  readMusicTagging,
  songGenreOptions,
  songStyleTagNames,
  suggestSongGenres,
  toSiteGenre,
} from '~/server/services/audio-scan/song-music-tags';
import { SONG_GENRES } from '~/shared/constants/song-genres';

// A captured musicTagging result for an "acoustic tropical pop" song.
const tropicalPop: MusicTags = {
  durationSeconds: 150.24,
  genres: [
    { name: 'Pop', score: 0.2997 },
    { name: 'Electronic', score: 0.2227 },
  ],
  styles: [
    { genre: 'Pop', name: 'Indie Pop', score: 0.2997 },
    { genre: 'Pop', name: 'Ballad', score: 0.2769 },
    { genre: 'Pop', name: 'K-pop', score: 0.2647 },
    { genre: 'Electronic', name: 'Dance-pop', score: 0.2227 },
    { genre: 'Electronic', name: 'Synth-pop', score: 0.1818 },
    { genre: 'Pop', name: 'Vocal', score: 0.1716 },
    { genre: 'Funk / Soul', name: 'Contemporary R&B', score: 0.1439 },
    { genre: 'Folk, World, & Country', name: 'Folk', score: 0.1157 },
    { genre: 'Electronic', name: 'Downtempo', score: 0.0921 },
    { genre: 'Rock', name: 'Acoustic', score: 0.0865 },
  ],
};

describe('toSiteGenre', () => {
  it.each([
    [{ genre: 'Rock', name: 'Melodic Death Metal' }, 'Metal'],
    [{ genre: 'Rock', name: 'Pop Punk' }, 'Punk'],
    [{ genre: 'Electronic', name: 'Deep House' }, 'House'],
    [{ genre: 'Rock', name: 'Lo-Fi' }, 'Lo-fi'],
    [{ genre: 'Folk, World, & Country', name: 'Bluegrass' }, 'Country'],
    [{ genre: 'Stage & Screen', name: 'Score' }, 'Soundtrack'],
    [{ genre: 'Non-Music', name: 'Speech' }, 'Other'],
  ] as const)('maps %o to %s', (style, genre) => {
    expect(toSiteGenre(style)).toBe(genre);
  });
});

describe('suggestSongGenres', () => {
  it('gives the first three distinct site genres, best first', () => {
    expect(suggestSongGenres(tropicalPop)).toEqual(['Pop', 'K-Pop', 'Dance']);
  });
});

describe('songGenreOptions', () => {
  it('offers every genre for a song never tagged', () => {
    expect(songGenreOptions(undefined, undefined)).toEqual([...SONG_GENRES]);
  });

  it('offers only the suggestions, in the list order', () => {
    expect(songGenreOptions(tropicalPop, 'Pop')).toEqual(['Pop', 'Dance', 'K-Pop']);
  });

  it('keeps a genre the song already had among the choices', () => {
    expect(songGenreOptions(tropicalPop, 'Metal')).toEqual(['Pop', 'Dance', 'Metal', 'K-Pop']);
  });
});

describe('songStyleTagNames', () => {
  it('takes the styles at 0.2 or more, lowercase, leaving out a style named like a genre', () => {
    // "k-pop" is the K-Pop genre's own tag, so the genre select owns it.
    expect(songStyleTagNames(tropicalPop)).toEqual(['indie pop', 'ballad', 'dance-pop']);
  });

  it('falls back to the top style when none scores 0.2', () => {
    const low: MusicTags = {
      ...tropicalPop,
      styles: [
        { genre: 'Jazz', name: 'Cool Jazz', score: 0.15 },
        { genre: 'Jazz', name: 'Bop', score: 0.12 },
      ],
    };
    expect(songStyleTagNames(low)).toEqual(['cool jazz']);
  });

  it('takes at most five', () => {
    const many: MusicTags = {
      ...tropicalPop,
      styles: ['Shoegaze', 'Grunge', 'Post Rock', 'Math Rock', 'Space Rock', 'Surf'].map(
        (name) => ({ genre: 'Rock', name, score: 0.5 })
      ),
    };
    expect(songStyleTagNames(many)).toHaveLength(5);
  });
});

describe('readMusicTagging', () => {
  it('reads the output of a finished workflow', () => {
    expect(
      readMusicTagging({ status: 'succeeded', steps: [{ output: tropicalPop }] } as never)
    ).toEqual({ state: 'tagged', tags: tropicalPop });
  });

  it('is running while the workflow is', () => {
    expect(readMusicTagging({ status: 'processing' })).toEqual({ state: 'running' });
  });

  it('is unusable when the workflow failed, as it does for a file that is not audio', () => {
    expect(readMusicTagging({ status: 'failed' })).toEqual({ state: 'unusable' });
  });

  // Stored scores lock the owner to their suggestions, so a result with none must not be stored.
  it.each([
    ['no style', { ...tropicalPop, styles: [] }],
    ['an output of another shape', { genres: 'Pop' }],
  ])('is unusable for a finished workflow with %s', (_, output) => {
    expect(readMusicTagging({ status: 'succeeded', steps: [{ output }] } as never)).toEqual({
      state: 'unusable',
    });
  });
});

describe('nextSongTaggingStep', () => {
  const song = { type: 'audio', urlAllowed: true };
  it.each([
    ['a song that is not there', { song: null }, { action: 'done' }],
    ['a song that is not audio', { song: { ...song, type: 'image' } }, { action: 'done' }],
    [
      'a song whose file the tagger may not fetch',
      { song: { ...song, urlAllowed: false } },
      { action: 'done' },
    ],
    ['a song that failed recently', { failed: true }, { action: 'done' }],
    ['a song being tagged', { runningWorkflowId: 'wf-1' }, { action: 'read', workflowId: 'wf-1' }],
    ['a song not tagged yet', {}, { action: 'tag' }],
  ])('for %s', (_, input, expected) => {
    expect(nextSongTaggingStep({ song, failed: false, runningWorkflowId: null, ...input })).toEqual(
      expected
    );
  });
});
