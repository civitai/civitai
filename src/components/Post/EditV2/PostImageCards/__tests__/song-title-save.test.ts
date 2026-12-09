import { describe, expect, it } from 'vitest';
import {
  titleSaveOnCommit,
  titleSavesWhileTyping,
} from '~/components/Post/EditV2/PostImageCards/song-title-save';

/**
 * Every title save of a published song is scanned, so its title is saved only when committed (blur
 * or the pending-save flush); a draft's is also saved, unscanned, while it is typed.
 */

describe("a song title's saves", () => {
  it('saves nothing while a published song title is typed, and one committed save on blur', () => {
    expect(titleSavesWhileTyping({ published: true })).toBe(false);
    const saved = { typed: 'Night Drive', sent: 'Old', committed: 'Old' };
    expect(titleSaveOnCommit(saved)).toEqual({ title: 'Night Drive', scanTitle: true });
    expect(
      titleSaveOnCommit({ typed: 'Night Drive', sent: 'Night Drive', committed: 'Night Drive' })
    ).toBeNull();
  });

  it("saves a draft's title unscanned while typed, then once committed on blur", () => {
    expect(titleSavesWhileTyping({ published: false })).toBe(true);
    // The typing saves sent the title, unscanned.
    const typed = { typed: 'Night Drive', sent: 'Night Drive', committed: 'Old' };
    expect(titleSaveOnCommit(typed)).toEqual({ title: 'Night Drive', scanTitle: true });
  });

  it('sends a commit after a committed title was typed over and typed back', () => {
    expect(titleSaveOnCommit({ typed: 'Night', sent: 'Night Dr', committed: 'Night' })).toEqual({
      title: 'Night',
      scanTitle: true,
    });
  });
});
