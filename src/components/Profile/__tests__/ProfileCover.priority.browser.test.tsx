import { describe, expect, test, vi } from 'vitest';
import { ProfileCoverFill, ProfileCoverImage } from '~/components/Profile/ProfileCoverFill';
import { MediaType } from '~/shared/utils/prisma/enums';
import { renderWithProviders } from '../../../../test/component-setup';

// The profile cover heads the page and is usually its largest paint, so both covers the profile
// header renders (the classic one and the redesign's fill) load it at once and at high priority.
// The real EdgeMedia renders the `<img>`, so this reads the attributes the browser acts on.

const COVER = { id: 501, url: 'cover-501.jpeg', name: 'cover', type: MediaType.image, width: 1600 };

const coverImg = () => document.querySelector<HTMLImageElement>('img[src*="cover-501.jpeg"]');

describe('the profile cover', () => {
  test.each([
    ['the classic cover', ProfileCoverImage],
    ["the redesign's cover fill", ProfileCoverFill],
  ])('%s loads at once and at high priority', async (_, Cover) => {
    renderWithProviders(<Cover image={COVER} />);

    await vi.waitFor(() => expect(coverImg()).not.toBeNull());
    expect(coverImg()!.getAttribute('loading')).toBe('eager');
    expect(coverImg()!.getAttribute('fetchpriority')).toBe('high');
  });

  // An animated cover, as recorded at upload, is served as uploaded; a still one keeps the resized,
  // re-encoded variant.
  test.each([
    ['the classic cover', true, ProfileCoverImage],
    ['the classic cover', false, ProfileCoverImage],
    ["the redesign's cover fill", true, ProfileCoverFill],
    ["the redesign's cover fill", false, ProfileCoverFill],
  ])('%s (animated: %s) requests the matching variant', async (_, animated, Cover) => {
    renderWithProviders(<Cover image={{ ...COVER, metadata: { coverImage: true, animated } }} />);

    await vi.waitFor(() => expect(coverImg()).not.toBeNull());
    const src = coverImg()!.getAttribute('src');
    if (animated) expect(src).toContain('/original=true/');
    else expect(src).toContain('/width=1600,optimized=true/');
  });
});
