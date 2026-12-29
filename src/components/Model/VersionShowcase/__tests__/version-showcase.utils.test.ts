import { describe, expect, it } from 'vitest';
import {
  addPick,
  buildShowcaseItems,
  canBeCover,
  draftRows,
  inheritedSite,
  mixedShowcaseOrder,
  movePick,
  parseImageId,
  removePick,
  savedDraft,
  setCover,
} from '../version-showcase.utils';

describe('parseImageId', () => {
  it('reads the id from an image link, with or without a query, or a bare number', () => {
    expect(parseImageId('https://civitai.com/images/12345')).toBe(12345);
    expect(parseImageId('https://civitai.red/images/678/?postId=1#x')).toBe(678);
    expect(parseImageId(' 42 ')).toBe(42);
  });
  it('refuses anything else', () => {
    expect(parseImageId('https://civitai.com/models/12')).toBeNull();
    expect(parseImageId('not an image')).toBeNull();
    expect(parseImageId('https://example.com/images/12')).toBeNull();
    expect(parseImageId('')).toBeNull();
  });
});

describe('buildShowcaseItems', () => {
  const image = (id: number) => ({
    id,
    url: `u${id}`,
    type: 'image',
    metadata: null,
    nsfwLevel: 1,
  });
  const data = {
    rows: [
      { imageId: 2, site: 'red', source: 'Owner', position: null, excluded: true },
      { imageId: 9, site: 'red', source: 'Community', position: 0, excluded: false },
      { imageId: 3, site: 'red', source: 'Owner', position: 1, excluded: false },
      { imageId: 1, site: 'com', source: 'Owner', position: 0, excluded: false },
    ],
    ownerImages: [image(1), image(2), image(3)],
    community: [{ ...image(9), site: 'red', authorUsername: 'ann' }],
  } as never;

  it('lists one site in carousel order: positioned first, then the rest, hidden ones marked', () => {
    const items = buildShowcaseItems(data, 'red');
    expect(items.map((item) => [item.imageId, item.excluded])).toEqual([
      [9, false],
      [3, false],
      [1, false],
      [2, true],
    ]);
    expect(items[0]).toMatchObject({ source: 'Community', author: 'ann' });
  });

  it('keeps each site separate', () => {
    expect(buildShowcaseItems(data, 'com').map((item) => item.imageId)).toEqual([1, 2, 3]);
  });

  it('shows an uncurated site the other site’s showcase, without .red-only community images on .com', () => {
    const redOnly = {
      rows: [
        { imageId: 8, site: 'red', source: 'Community', position: 0, excluded: false },
        { imageId: 9, site: 'red', source: 'Community', position: 1, excluded: false },
      ],
      ownerImages: [image(1)],
      community: [
        { ...image(8), site: 'red', authorUsername: 'ann' },
        { ...image(9), nsfwLevel: 4, site: 'red', authorUsername: 'bob' },
      ],
    } as never;
    expect(inheritedSite(redOnly, 'com')).toBe('red');
    expect(inheritedSite(redOnly, 'red')).toBeNull();
    expect(buildShowcaseItems(redOnly, 'com').map((item) => item.imageId)).toEqual([8, 1]);
    expect(buildShowcaseItems(redOnly, 'red').map((item) => item.imageId)).toEqual([8, 9, 1]);
  });
});

describe('canBeCover', () => {
  const owner = { imageId: 1, source: 'Owner', excluded: false, url: 'u1', nsfwLevel: 1 } as const;
  const featured = { ...owner, imageId: 9, source: 'Community' } as const;
  const curated = (site: 'com' | 'red') => ({
    isLatestPublished: true,
    rows: [{ imageId: 9, site, source: 'Community', position: 0, excluded: false }],
  });

  it('offers a featured image', () => {
    expect(canBeCover(curated('red') as never, 'red', featured)).toBe(true);
  });

  it('refuses an image added by link and not saved yet', () => {
    expect(canBeCover(curated('red') as never, 'red', { ...featured, url: undefined })).toBe(false);
  });

  it('refuses a hidden image, one above PG-13 on civitai.com, and any image on an older version', () => {
    expect(canBeCover(curated('com') as never, 'com', { ...owner, excluded: true })).toBe(false);
    expect(canBeCover(curated('com') as never, 'com', { ...owner, nsfwLevel: 4 })).toBe(false);
    expect(canBeCover({ ...curated('red'), isLatestPublished: false } as never, 'red', owner)).toBe(
      false
    );
  });
});

describe('songs in a showcase', () => {
  const item = (imageId: number, type: string) => ({
    imageId,
    type,
    source: 'Owner' as const,
    excluded: false,
    url: `u${imageId}`,
    nsfwLevel: 1,
  });

  it('leads with an image and keeps the ten listed songs inside the served first twenty', () => {
    const songs = Array.from({ length: 12 }, (_, i) => item(100 + i, 'audio'));
    const visuals = Array.from({ length: 15 }, (_, i) => item(200 + i, i ? 'image' : 'video'));
    const ids = mixedShowcaseOrder([...songs, ...visuals]).map((row) => row.imageId);

    expect(ids[0]).toBe(200);
    expect(ids.slice(0, 20).filter((id) => id < 200)).toEqual(
      songs.slice(0, 10).map((row) => row.imageId)
    );
    expect(ids).toHaveLength(27);
  });

  it('gives an item taken out neither the lead nor a listed place', () => {
    const out = (row: ReturnType<typeof item>) => ({ ...row, excluded: true });
    const songs = Array.from({ length: 12 }, (_, i) => item(100 + i, 'audio'));
    const ids = mixedShowcaseOrder([
      out(item(200, 'image')),
      item(201, 'image'),
      ...songs.slice(0, 2).map(out),
      ...songs.slice(2),
    ]).map((row) => row.imageId);

    expect(ids).toEqual([201, ...songs.slice(2).map((row) => row.imageId), 200, 100, 101]);
  });

  it('never offers a song as the cover', () => {
    const data = { rows: [], isLatestPublished: true } as never;
    expect(canBeCover(data, 'red', item(1, 'image'))).toBe(true);
    expect(canBeCover(data, 'red', item(1, 'audio'))).toBe(false);
  });
});

describe('editing a draft', () => {
  const own = (imageId: number) => ({ imageId, source: 'Owner', excluded: false } as const);
  const featured = { imageId: 9, source: 'Community', excluded: false } as const;
  const draft = { items: [own(1), own(2), featured], cover: null };
  const ids = (d: { items: { imageId: number }[] }) => d.items.map((item) => item.imageId);

  it('saves an own item taken out as hidden, and drops a featured one', () => {
    const next = removePick(removePick(draft, 1), 9);
    expect(draftRows(next, false)).toEqual([
      { imageId: 1, position: 0, excluded: true },
      { imageId: 2, position: 1, excluded: false },
    ]);
  });

  it('brings an own item back at the end, still as the creator’s own', () => {
    const next = addPick(removePick(draft, 1), { ...featured, imageId: 1 });
    expect(ids(next)).toEqual([2, 9, 1]);
    expect(next.items[2]).toMatchObject({ source: 'Owner', excluded: false });
  });

  it('keeps the cover first when another item is dragged before it', () => {
    const covered = setCover(draft, 9);
    expect(ids(covered)).toEqual([9, 1, 2]);
    expect(ids(movePick(covered, 2, 9))).toEqual([9, 2, 1]);
  });

  it('goes back to the default cover when the cover is taken out', () => {
    expect(removePick(setCover(draft, 9), 9).cover).toBeNull();
    expect(removePick(setCover(draft, 9), 1).cover).toBe(9);
  });

  it('opens with the cover first on the latest version only', () => {
    const data = {
      rows: [],
      community: [],
      covers: { com: null, red: 2 },
      isLatestPublished: true,
      ownerImages: [{ id: 1 }, { id: 2 }],
    };
    expect(ids(savedDraft(data as never, 'red'))).toEqual([2, 1]);
    const older = savedDraft({ ...data, isLatestPublished: false } as never, 'red');
    expect(ids(older)).toEqual([1, 2]);
    // Taking the model's cover out of an older version's showcase must not reset it.
    expect(removePick(older, 2).cover).toBe(older.cover);
  });
});
