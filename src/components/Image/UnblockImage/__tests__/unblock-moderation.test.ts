import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUnblock } from '~/components/Image/UnblockImage/unblockModeration';
import { imageStore } from '~/store/image.store';

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(imageStore, 'setImage');
});

describe('the Unblock button', () => {
  it('leaves an image the unblock kept blocked as it was, and says so', () => {
    const warn = vi.fn();
    expect(applyUnblock(1, { restored: 0, kept: 1 }, warn)).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ message: 'This image stays blocked.' });
    expect(imageStore.setImage).not.toHaveBeenCalled();
  });

  it.each([
    ['restored', { restored: 1, kept: 0 }],
    ['answered without counts, by an older moderator app', {}],
    ['answered with nothing, by an older web server', undefined],
  ])('shows the image unblocked when it was %s', (_, counts) => {
    const warn = vi.fn();
    expect(applyUnblock(1, counts, warn)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(imageStore.setImage).toHaveBeenCalledExactlyOnceWith(1, {
      ingestion: 'Scanned',
      blockedFor: undefined,
    });
  });
});
