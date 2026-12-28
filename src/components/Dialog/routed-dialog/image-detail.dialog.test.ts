import { describe, expect, it } from 'vitest';
import { imageDetailDialog } from '~/components/Dialog/routed-dialog/image-detail.dialog';

const { resolve } = imageDetailDialog;

describe('imageDetail route, a link to the comments', () => {
  it('puts it in the URL, where the detail reads it, not in dialog state', () => {
    const result = resolve({ dialog: 'imageDetail' }, { imageId: 3, comments: true });
    expect(result.query).toEqual({ dialog: 'imageDetail', imageId: 3, comments: 1 });
    expect(result.asPath).toBe('/images/3?comments=1');
    expect(result.state).toEqual({});
  });

  it('is not inherited by an image opened from a detail that had one', () => {
    const result = resolve({ dialog: ['imageDetail'], imageId: 3, comments: '1' }, { imageId: 4 });
    expect(result.query).toEqual({ dialog: ['imageDetail'], imageId: 4 });
    expect(result.asPath).toBe('/images/4');
  });

  it('gives way to a link that names a comment', () => {
    const result = resolve({}, { imageId: 3, highlight: 9, comments: true });
    expect(result.asPath).toBe('/images/3?highlight=9');
    expect(result.query).toEqual({ imageId: 3, highlight: 9 });
  });
});

describe('imageDetail route, a detail opened from inside a stepped song', () => {
  // What a song detail stepping through its creator's songs leaves in the router's query.
  const stepped = {
    dialog: ['imageDetail'],
    imageId: 302,
    username: 'neonwave',
    userId: 9,
    types: ['audio'],
    sort: 'Newest',
    creatorSongs: 1,
  };

  it("does not carry the creator's song list into the new detail", () => {
    const result = resolve(stepped, { imageId: 5 });
    expect(result.query).toEqual({ dialog: ['imageDetail'], imageId: 5, username: 'neonwave' });
  });

  it("still carries the page's own filters when no song list was stepped through", () => {
    const result = resolve({ dialog: ['imageDetail'], imageId: 3, userId: 9 }, { imageId: 5 });
    expect(result.query).toEqual({ dialog: ['imageDetail'], imageId: 5, userId: 9 });
  });
});
