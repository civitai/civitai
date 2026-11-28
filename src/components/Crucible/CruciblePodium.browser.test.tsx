import { afterEach, beforeEach, describe, expect, test } from 'vitest';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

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

// Image-page links, as paths: the gated thumbnail's goes to the mature site's host.
const imageLinks = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/images/"]')).map(
    (a) => new URL(a.href).pathname
  );
const imageButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button.block.size-full'));
const viewerShows = () =>
  document
    .querySelector<HTMLImageElement>('[data-testid="crucible-entry-media-viewer"] img')
    ?.getAttribute('src');

// The card and media render for real, so they get the app's provider stack.
let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());
const render = (ui: React.ReactElement) =>
  renderWithTrpcWire(ui, { viewer: { id: 1, username: 'viewer' }, flags: {} });

describe('CruciblePodium — a winner across a block', () => {
  test('opens in the media viewer instead of linking to the image page', async () => {
    render(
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
    await expect.poll(viewerShows).toContain('image-2');
  });

  test('leaves a gated thumbnail unlinked, as there is nothing to open in place', async () => {
    // On green, a mature winner comes without its url but with its hash.
    const gated = { ...winner(2), image: { ...winner(2).image, url: null, hash: 'hash' } };
    render(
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
