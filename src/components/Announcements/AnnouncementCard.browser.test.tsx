import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as IsClientProvider from '~/providers/IsClientProvider';
import type * as CurrentUser from '~/hooks/useCurrentUser';
import type * as FeatureFlagsProvider from '~/providers/FeatureFlagsProvider';

const mocks = vi.hoisted(() => ({ openExternalLinkWarning: vi.fn() }));
const viewer = vi.hoisted(() => ({
  current: { id: 1, isModerator: false } as Record<string, unknown>,
}));

vi.mock('~/components/ExternalLinkWarning/openExternalLinkWarning', () => ({
  openExternalLinkWarning: mocks.openExternalLinkWarning,
}));

// `CustomMarkdown` reads both of these, and the scaffold mounts neither provider.
// `useCurrentUser` goes through `useCivitaiSessionContext`, which throws on a missing
// context — a throw during render empties the tree and turns every assertion into a timeout.
vi.mock('~/providers/IsClientProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof IsClientProvider>()),
  useIsClient: () => true,
}));

vi.mock('~/hooks/useCurrentUser', async (importOriginal) => ({
  ...(await importOriginal<typeof CurrentUser>()),
  useCurrentUser: () => viewer.current,
}));

// `useTrackImpression` calls `useFeatureFlags()` unconditionally, even with no
// `impressions` passed.
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProvider>()),
  useFeatureFlags: () => ({}),
}));

const base = { title: 'Hello', content: 'body text', color: 'blue' as const };

/**
 * Runs `act`, reporting whether the card cancelled the event's default, then cancels it anyway so
 * the test frame neither navigates nor opens a tab (either ends the run with the rest skipped).
 */
async function withDefaultObserved(type: 'click' | 'auxclick' | 'contextmenu', act: () => unknown) {
  let cardPrevented: boolean | undefined;
  const observe = (e: Event) => {
    cardPrevented = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener(type, observe);
  try {
    await act();
  } finally {
    window.removeEventListener(type, observe);
  }
  return cardPrevented;
}

describe('AnnouncementCard actions', () => {
  beforeEach(() => {
    mocks.openExternalLinkWarning.mockClear();
  });

  test('an internal action renders an anchor that navigates directly', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    renderWithProviders(
      <AnnouncementCard {...base} actions={[{ link: '/models/123', linkText: 'See the model' }]} />
    );

    const cta = page.getByRole('link', { name: 'See the model' });
    await expect.element(cta).toHaveAttribute('href', '/models/123');
  });

  test('a member announcement renders every one of its three buttons', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const actions = [1, 2, 3].map((n) => ({ link: `/models/${n}`, linkText: `Button ${n}` }));
    renderWithProviders(<AnnouncementCard {...base} actions={actions} />);

    for (const n of [1, 2, 3])
      await expect
        .element(page.getByRole('link', { name: `Button ${n}` }))
        .toHaveAttribute('href', `/models/${n}`);
  });

  // External, so the click opens the (mocked) interstitial instead of navigating the test frame away.
  test('reports which of several buttons was pressed', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onActionClick = vi.fn();
    const actions = [1, 2, 3].map((n) => ({
      link: `https://example.com/${n}`,
      linkText: `Button ${n}`,
    }));
    renderWithProviders(
      <AnnouncementCard {...base} actions={actions} onActionClick={onActionClick} />
    );

    await withDefaultObserved('click', () => page.getByRole('link', { name: 'Button 3' }).click());
    expect(onActionClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledWith(actions[2], 2);
  });

  test('a plain click on an external action opens the interstitial instead of navigating', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onActionClick = vi.fn();
    const action = { link: 'https://t.me/SomeGroup', linkText: 'Join the group' };
    renderWithProviders(
      <AnnouncementCard {...base} actions={[action]} onActionClick={onActionClick} />
    );

    const cta = page.getByRole('link', { name: 'Join the group' });
    // The href is the leaving-Civitai page, so the routes a plain click does not take —
    // middle-click, cmd-click, a copied link — still land on the warning.
    await expect.element(cta).toHaveAttribute('href', '/leaving?url=https://t.me/SomeGroup');

    const cardPrevented = await withDefaultObserved('click', () => cta.click());
    expect(cardPrevented).toBe(true);
    expect(mocks.openExternalLinkWarning).toHaveBeenCalledWith('https://t.me/SomeGroup');
    expect(onActionClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledWith(action, 0);
  });

  test.each([
    ['ctrl/cmd', { modifiers: ['ControlOrMeta'] }],
    ['shift', { modifiers: ['Shift'] }],
  ] as const)(
    'a %s-click on an external action leaves the browser to open the warning page',
    async (_, options) => {
      const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
      const onActionClick = vi.fn();
      const action = { link: 'https://t.me/SomeGroup', linkText: 'Join the group' };
      renderWithProviders(
        <AnnouncementCard {...base} actions={[action]} onActionClick={onActionClick} />
      );

      const cardPrevented = await withDefaultObserved('click', () =>
        page.getByRole('link', { name: 'Join the group' }).click({ ...options })
      );
      expect(cardPrevented).toBe(false);
      expect(mocks.openExternalLinkWarning).not.toHaveBeenCalled();
      expect(onActionClick).toHaveBeenCalledTimes(1);
      expect(onActionClick).toHaveBeenCalledWith(action, 0);
    }
  );

  test('a middle-click on an external action is reported once and opens no modal', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onActionClick = vi.fn();
    const action = { link: 'https://t.me/SomeGroup', linkText: 'Join the group' };
    renderWithProviders(
      <AnnouncementCard {...base} actions={[action]} onActionClick={onActionClick} />
    );

    await withDefaultObserved('auxclick', () =>
      page.getByRole('link', { name: 'Join the group' }).click({ button: 'middle' })
    );
    expect(mocks.openExternalLinkWarning).not.toHaveBeenCalled();
    expect(onActionClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledWith(action, 0);
  });

  test('a right-click on an external action is not reported', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onActionClick = vi.fn();
    renderWithProviders(
      <AnnouncementCard
        {...base}
        actions={[{ link: 'https://t.me/SomeGroup', linkText: 'Join the group' }]}
        onActionClick={onActionClick}
      />
    );

    await withDefaultObserved('contextmenu', () =>
      page.getByRole('link', { name: 'Join the group' }).click({ button: 'right' })
    );
    expect(onActionClick).not.toHaveBeenCalled();
  });

  test('an internal action also reports the click to analytics', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onActionClick = vi.fn();
    // A hash target, not a real path — see the comment on `action` in
    // announcement-tracking.browser.test.tsx: clicking a real path navigates the test
    // iframe and kills the run, silently, with the remaining tests left "skipped".
    const action = { link: '#offer', linkText: 'See the model' };
    renderWithProviders(
      <AnnouncementCard {...base} actions={[action]} onActionClick={onActionClick} />
    );

    await page.getByRole('link', { name: 'See the model' }).click();
    expect(onActionClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledWith(action, 0);
  });

  test('an external link in the body links to the warning page and opens the interstitial', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    renderWithProviders(
      <AnnouncementCard {...base} content="grab them at [my telegram](https://t.me/SomeGroup)" />
    );

    const link = page.getByRole('link', { name: 'my telegram' });
    await expect.element(link).toHaveAttribute('href', '/leaving?url=https://t.me/SomeGroup');
    const cardPrevented = await withDefaultObserved('click', () => link.click());
    expect(cardPrevented).toBe(true);
    expect(mocks.openExternalLinkWarning).toHaveBeenCalledWith('https://t.me/SomeGroup');
  });

  test('a pasted URL in the body becomes a link to the warning page', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    renderWithProviders(
      <AnnouncementCard {...base} content="grab them at https://t.me/SomeGroup today" />
    );

    const link = page.getByRole('link', { name: 'https://t.me/SomeGroup' });
    await expect.element(link).toHaveAttribute('href', '/leaving?url=https://t.me/SomeGroup');
  });

  test('a ctrl/cmd-click on an external body link leaves the browser to open the warning page', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    renderWithProviders(
      <AnnouncementCard {...base} content="grab them at [my telegram](https://t.me/SomeGroup)" />
    );

    const cardPrevented = await withDefaultObserved('click', () =>
      page.getByRole('link', { name: 'my telegram' }).click({ modifiers: ['ControlOrMeta'] })
    );
    expect(cardPrevented).toBe(false);
    expect(mocks.openExternalLinkWarning).not.toHaveBeenCalled();
  });

  test('an internal link in the body is left alone', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    // Hash target — see the comment above on the internal-action test.
    renderWithProviders(<AnnouncementCard {...base} content="see [my model](#offer)" />);

    const link = page.getByRole('link', { name: 'my model' });
    await expect.element(link).toHaveAttribute('href', '#offer');
    await link.click();
    expect(mocks.openExternalLinkWarning).not.toHaveBeenCalled();
  });
});

// 🔴 `warnOnExternalLinks` is opt-in, and every other surface — articles, comments, bios —
// depends on that. Dropping the `warnOnExternalLinks &&` conjunct in `CustomMarkdown` would
// put the interstitial in front of every external link in the app and pass every test above,
// because they all render the one caller that opts in. This is what pins the boundary.
describe('CustomMarkdown without warnOnExternalLinks', () => {
  beforeEach(() => {
    mocks.openExternalLinkWarning.mockClear();
  });

  test('leaves an external link alone', async () => {
    const { CustomMarkdown } = await import('~/components/Markdown/CustomMarkdown');
    // Nothing calls `preventDefault` on this path — that is the property under test — so the
    // click would really open `target="_blank"`. Swallowing the default keeps the run
    // deterministic; React still dispatches the component's own handler, if it has one.
    const swallowNavigation = (e: MouseEvent) => e.preventDefault();
    document.addEventListener('click', swallowNavigation, true);
    try {
      renderWithProviders(
        <CustomMarkdown allowedElements={['a']} unwrapDisallowed>
          grab them at [my telegram](https://t.me/SomeGroup)
        </CustomMarkdown>
      );

      const link = page.getByRole('link', { name: 'my telegram' });
      // Asserted so a "not called" cannot come from the href being mangled into something
      // `isExternalHref` would have called internal anyway.
      await expect.element(link).toHaveAttribute('href', 'https://t.me/SomeGroup');
      await link.click();
      expect(mocks.openExternalLinkWarning).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('click', swallowNavigation, true);
    }
  });
});

describe('AnnouncementCard onNavigate', () => {
  test('an in-site button reports it; an off-site button does not', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const onNavigate = vi.fn();
    renderWithProviders(
      <AnnouncementCard
        {...base}
        onNavigate={onNavigate}
        actions={[
          { link: '/models/123', linkText: 'In site' },
          { link: 'https://example.com/x', linkText: 'Off site' },
        ]}
      />
    );

    await withDefaultObserved('click', () => page.getByRole('link', { name: 'Off site' }).click());
    expect(onNavigate).not.toHaveBeenCalled();

    await withDefaultObserved('click', () => page.getByRole('link', { name: 'In site' }).click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe('AnnouncementCard banner image', () => {
  // 🔴 The half a node test cannot see. `announcement-media-check` probes
  // `getAnnouncementImageUrl`, and that is only the URL users load while THIS component renders the
  // same variant. Let the two drift and the monitor calls a 404ing banner healthy.
  test('renders the exact variant the media-check job probes', async () => {
    const { AnnouncementCard } = await import('~/components/Announcements/AnnouncementCard');
    const { getAnnouncementImageUrl } = await import(
      '~/components/Announcements/announcement-image'
    );
    const key = '7171bdc6-8007-492c-84ad-f607e4dbd320';

    renderWithProviders(<AnnouncementCard {...base} cover={{ kind: 'key', src: key }} />);

    const img = page.getByAltText('Announcement banner image');
    await expect.element(img).toHaveAttribute('src', getAnnouncementImageUrl(key));
    // Named separately: the assertion above compares the card against the helper, so both moving
    // together would keep it green. This is the property they must both have.
    await expect.element(img).toHaveAttribute('src', expect.stringContaining('optimized=true'));
  });
});
