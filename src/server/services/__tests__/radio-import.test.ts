import { describe, expect, it } from 'vitest';
import {
  planRadioSong,
  radioCreditHtml,
  type RadioSong,
  wasTakenDown,
  radioSongImage,
} from '~/server/services/radio-import.service';

const song = (overrides: Partial<RadioSong> = {}): RadioSong => ({
  id: 'song-1',
  title: 'Neon Sigh',
  audioUrl: 'https://orchestration-new.civitai.com/v2/consumer/blobs/A.mp3',
  coverUrl: null,
  durationSeconds: 154,
  bpm: 120,
  key: 'A minor',
  channel: { id: 'abyss-fm', displayName: 'ABYSS FM', createdBy: 6 },
  ...overrides,
});

describe('planRadioSong', () => {
  it("posts a song under its station's genre, with its audio details", () => {
    expect(planRadioSong(song())).toEqual({
      status: 'ready',
      genre: 'Metal',
      title: 'Neon Sigh',
      metadata: { duration: 154, title: 'Neon Sigh', bpm: 120, key: 'A minor' },
    });
  });

  it('maps a renamed station by its id, not its name', () => {
    const plan = planRadioSong(
      song({ channel: { id: 'psy-tech', displayName: 'Neural Modulations', createdBy: 6 } })
    );
    expect(plan).toMatchObject({ status: 'ready', genre: 'Techno' });
  });

  it('skips the test station', () => {
    expect(
      planRadioSong(song({ channel: { id: 'test', displayName: 'test', createdBy: 6 } }))
    ).toEqual({ status: 'skipped', reason: 'test-station' });
  });

  it('fails a station with no genre rather than guessing one', () => {
    expect(
      planRadioSong(song({ channel: { id: 'new-station', displayName: 'New', createdBy: 6 } }))
    ).toEqual({ status: 'failed', reason: 'unmapped-station' });
  });

  it('cuts a title to the longest a post title can be', () => {
    const plan = planRadioSong(song({ title: 'x'.repeat(300) }));
    expect(plan).toMatchObject({ title: 'x'.repeat(255), metadata: { title: 'x'.repeat(255) } });
  });

  it('leaves out a key too long to store and a missing bpm', () => {
    const plan = planRadioSong(song({ key: 'C sharp mixolydian', bpm: null }));
    expect(plan).toMatchObject({ metadata: { duration: 154, title: 'Neon Sigh' } });
    expect(plan.status === 'ready' && plan.metadata).not.toHaveProperty('key');
    expect(plan.status === 'ready' && plan.metadata).not.toHaveProperty('bpm');
  });
});

describe('radioCreditHtml', () => {
  it("credits the station and links its creator's profile", () => {
    expect(radioCreditHtml('ABYSS FM', 'someone')).toBe(
      '<p>From <strong>ABYSS FM</strong> on Civitai Radio, powered by <a href="/user/someone">@someone</a>.</p>'
    );
  });

  it("escapes the creator's name as text and in the link", () => {
    expect(radioCreditHtml('ABYSS FM', 'a&b <c>')).toBe(
      '<p>From <strong>ABYSS FM</strong> on Civitai Radio, powered by <a href="/user/a%26b%20%3Cc%3E">@a&amp;b &lt;c&gt;</a>.</p>'
    );
  });

  it('credits the station alone when its creator is gone', () => {
    expect(radioCreditHtml('ABYSS FM', null)).toBe(
      '<p>From <strong>ABYSS FM</strong> on Civitai Radio.</p>'
    );
  });

  it('escapes a station name as text', () => {
    expect(radioCreditHtml('Iron & Neon <FM>', null)).toBe(
      '<p>From <strong>Iron &amp; Neon &lt;FM&gt;</strong> on Civitai Radio.</p>'
    );
  });
});

describe('wasTakenDown', () => {
  it('holds a post a moderator or a hold unpublished', () => {
    const unpublished = {
      radioSongId: 'song-1',
      unpublishedAt: '2026-12-08T20:00:00.000Z',
      unpublishedReason: 'csam-hold',
      prevPublishedAt: '2026-12-08T19:00:00.000Z',
    };
    expect(wasTakenDown(unpublished)).toBe(true);
  });

  it('lets a draft that was never published through', () => {
    expect(wasTakenDown({ radioSongId: 'song-1', radioStationId: 'abyss-fm' })).toBe(false);
    expect(wasTakenDown(null)).toBe(false);
  });
});

describe('radioSongImage', () => {
  // A song without a generation workflow is posted only when it carries both marks.
  it('marks the song as a server-staged import', () => {
    const image = radioSongImage({ url: 'key', metadata: { duration: 3 } }, { title: 'Song' });
    expect(image).toMatchObject({
      type: 'audio',
      serverMintedUrl: true,
      songSource: 'radio-import',
      metadata: { duration: 3, title: 'Song' },
    });
  });
});
