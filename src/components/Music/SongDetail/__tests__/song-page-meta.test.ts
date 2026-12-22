import { describe, expect, it } from 'vitest';
import { songPageMeta } from '~/components/Music/SongDetail/song-page-meta';

const song = (over: Partial<Parameters<typeof songPageMeta>[0]> = {}) => ({
  id: 7,
  nsfwLevel: 1,
  metadata: { title: 'Midnight Drive' },
  user: { username: 'singer' },
  ...over,
});

describe('songPageMeta', () => {
  it("names the song and its creator, and previews the song's own card", () => {
    expect(songPageMeta(song())).toEqual({
      title: 'Midnight Drive by singer | Civitai Music',
      description: 'Listen to Midnight Drive by singer on Civitai Music.',
      linkPreview: {
        title: 'Midnight Drive by singer',
        description: 'Listen to Midnight Drive by singer on Civitai Music.',
      },
      ogEndpoint: '/api/og?type=song&id=7',
    });
  });

  it('calls a song without a title an untitled song', () => {
    expect(songPageMeta(song({ metadata: { title: '  ' } })).title).toBe(
      'Untitled song by singer | Civitai Music'
    );
  });

  it("keeps a mature song's title off its link preview", () => {
    const meta = songPageMeta(song({ nsfwLevel: 4 }));
    expect(meta.title).toBe('Midnight Drive by singer | Civitai Music');
    expect(meta.linkPreview).toEqual({
      title: 'Song by singer',
      description: 'Listen to this song by singer on Civitai Music.',
    });
  });
});
