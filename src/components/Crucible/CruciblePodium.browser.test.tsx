import { describe, expect, test, vi } from 'vitest';
import type * as EdgeMediaModule from '~/components/EdgeMedia/EdgeMedia';
import type * as UserAvatarModule from '~/components/UserAvatar/UserAvatar';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

vi.mock('~/components/EdgeMedia/EdgeMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof EdgeMediaModule>()),
  EdgeMedia2: ({ src }: { src: string }) => <span data-src={src} />,
}));
vi.mock('~/components/UserAvatar/UserAvatar', async (importOriginal) => ({
  ...(await importOriginal<typeof UserAvatarModule>()),
  UserAvatar: () => null,
}));

// The gated thumbnail's link to the mature site reads the app's domain providers; this keeps the
// path, so the gated case can see whether that link is drawn.
vi.mock('~/hooks/useRedHref', () => ({ useRedHref: () => (path: string) => path }));

const { CruciblePodium } = await import('~/components/Crucible/CruciblePodium');
type PodiumEntries = Parameters<typeof CruciblePodium>[0]['entries'];

const winner = (place: number) => ({
  id: place,
  prizePlace: place,
  userId: 100 + place,
  user: { id: 100 + place, username: `entrant${place}`, profilePicture: null },
  image: {
    id: place * 10,
    name: null,
    url: `image-${place}`,
    nsfwLevel: 1,
    hash: null,
    type: 'image',
    metadata: null,
  },
});

const imageLinks = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/images/"]')).map((a) =>
    a.getAttribute('href')
  );
const imageButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button.block.size-full'));
const viewerShows = () =>
  document
    .querySelector('[data-testid="crucible-entry-media-viewer"] [data-src]')
    ?.getAttribute('data-src');

describe('CruciblePodium — a winner across a block', () => {
  test('opens in the media viewer instead of linking to the image page', async () => {
    renderWithProviders(
      <CruciblePodium
        entries={[winner(1), winner(2)] as unknown as PodiumEntries}
        prizeWinners={[]}
        buzzType="yellow"
        blockRelations={new Map([[winner(2).userId, true]])}
      />
    );
    await expect.poll(() => imageButtons().length).toBeGreaterThan(0);

    // Desktop and mobile layouts each render every winner.
    expect(new Set(imageLinks())).toEqual(new Set(['/images/10']));

    imageButtons()[0].click();
    await expect.poll(viewerShows).toBe('image-2');
  });

  test('leaves a gated thumbnail unlinked, as there is nothing to open in place', async () => {
    // On green, a mature winner comes without its url but with its hash.
    const gated = { ...winner(2), image: { ...winner(2).image, url: null, hash: 'hash' } };
    renderWithProviders(
      <CruciblePodium
        entries={[winner(1), gated] as unknown as PodiumEntries}
        prizeWinners={[]}
        buzzType="yellow"
        blockRelations={new Map([[gated.userId, true]])}
      />
    );
    await expect.poll(() => imageLinks().length).toBeGreaterThan(0);

    expect(new Set(imageLinks())).toEqual(new Set(['/images/10']));
  });
});
