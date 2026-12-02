import { describe, expect, it } from 'vitest';
import { folderPreviewCount } from '~/components/Profile/Folders/folder-preview';

describe('folderPreviewCount', () => {
  it('fills two whole rows when the folder has more', () => {
    // Was 12 cards on 8 columns: one full row and a half-empty one.
    expect(folderPreviewCount({ loaded: 24, count: 51, columns: 8 })).toBe(16);
    expect(folderPreviewCount({ loaded: 24, count: 51, columns: 9 })).toBe(18);
    expect(folderPreviewCount({ loaded: 24, count: 51, columns: 2 })).toBe(4);
  });

  it('shows everything when the whole folder fits within two rows', () => {
    expect(folderPreviewCount({ loaded: 12, count: 12, columns: 8 })).toBe(12);
    expect(folderPreviewCount({ loaded: 3, count: 3, columns: 8 })).toBe(3);
  });

  it('ends on a full row when the feed returns fewer than the folder count', () => {
    // Items the viewer's browsing settings hide are still counted.
    expect(folderPreviewCount({ loaded: 13, count: 51, columns: 8 })).toBe(8);
    expect(folderPreviewCount({ loaded: 5, count: 51, columns: 8 })).toBe(5);
  });

  it('ends on a full row when a full fetch is narrower than two rows', () => {
    expect(folderPreviewCount({ loaded: 24, count: 51, columns: 13 })).toBe(13);
    expect(folderPreviewCount({ loaded: 24, count: 51, columns: 30 })).toBe(24);
  });
});
