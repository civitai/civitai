import { describe, expect, it } from 'vitest';
import { songDownloadName } from '~/components/Music/song-download-name';

describe('a downloaded song is named after its title', () => {
  it('keeps the file extension', () => {
    expect(songDownloadName('Go go power senpai!', '19MKCJPFT1HZAHB5J75PJBT2J0.mp3')).toBe(
      'Go go power senpai!.mp3'
    );
    expect(songDownloadName('Bohemian Gas Odyssey', 'AK8D2K7YPXRGDR7CMASTMZ8KH0.mp4')).toBe(
      'Bohemian Gas Odyssey.mp4'
    );
  });

  it('drops the characters a file name cannot hold', () => {
    expect(songDownloadName('AC/DC: "Live"  <remix>?', 'a.mp3')).toBe('ACDC Live remix.mp3');
  });

  it('falls back to the file name without a usable title', () => {
    expect(songDownloadName(undefined, 'a.mp3')).toBe('a.mp3');
    expect(songDownloadName('  ', 'a.mp3')).toBe('a.mp3');
    expect(songDownloadName('///', 'a.mp3')).toBe('a.mp3');
    expect(songDownloadName('Song', null)).toBeUndefined();
  });
});
