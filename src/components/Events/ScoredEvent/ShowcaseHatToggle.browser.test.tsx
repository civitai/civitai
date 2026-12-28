import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as Constants from '~/shared/constants/showcase-hat.constants';

import '~/styles/globals.css';

const h = vi.hoisted(() => ({
  state: { pick: null, showing: 11, off: false } as {
    pick: number | null;
    showing: number | null;
    off: boolean;
  } | null,
  hats: [{ cosmeticId: 11, name: 'Party Cap' }] as { cosmeticId: number; name: string }[],
  ornaments: [{ cosmeticId: 21, name: 'Otter', url: 'otter.webp' }],
  live: true,
  canPickOrnament: true,
  user: { id: 1 } as { id: number } | null,
  set: vi.fn(),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof Trpc>()),
    trpc: makeTrpcProxy({
      'event.getMyShowcaseHat': { useQuery: () => ({ data: h.state }) },
      'event.getMyHats': { useQuery: () => ({ data: h.hats }) },
      'treeFarm.getMyShowcaseOrnaments': { useQuery: () => ({ data: h.ornaments }) },
      'event.setShowcaseHat': { useMutation: () => ({ isPending: false, mutate: h.set }) },
    }),
  };
});
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => h.user }));
vi.mock('~/shared/constants/showcase-hat.constants', async (importOriginal) => ({
  ...(await importOriginal<typeof Constants>()),
  isShowcaseLive: () => h.live,
  canPickShowcaseOrnament: () => h.canPickOrnament,
}));

import { SHOWCASE_ORNAMENT_EVENT } from '~/shared/constants/showcase-hat.constants';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ShowcaseHatButton } from './ShowcaseHatPicker';
import { ShowcaseHatPickerToggle, ShowcaseHatSetting } from './ShowcaseHatToggle';
import { renderWithProviders } from '../../../../test/component-setup';
import { cleanup } from 'vitest-browser-react';

const toggle = () =>
  document.body.querySelector<HTMLInputElement>('[data-testid="showcase-hat-toggle"]');

beforeEach(() => {
  h.state = { pick: null, showing: 11, off: false };
  h.hats = [{ cosmeticId: 11, name: 'Party Cap' }];
  h.ornaments = [{ cosmeticId: 21, name: 'Otter', url: 'otter.webp' }];
  h.live = true;
  h.canPickOrnament = true;
  h.user = { id: 1 };
  h.set.mockReset();
});
afterEach(() => {
  // The store outlives cleanup(): an open picker would answer the next test's queries.
  dialogStore.closeAll();
  cleanup();
});

describe.each([
  ['picker', () => <ShowcaseHatPickerToggle />],
  ['account settings', () => <ShowcaseHatSetting />],
])('showcase hat toggle in the %s', (_name, view) => {
  test('on by default; flipping it off writes { off: true }', async () => {
    renderWithProviders(view());
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.checked).toBe(true);
    toggle()!.click();
    expect(h.set).toHaveBeenCalledWith({ event: 'birthday2026', off: true });
  });

  test('off reads as unchecked; flipping it back on writes { off: false }', async () => {
    h.state = { pick: null, showing: null, off: true };
    renderWithProviders(view());
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.checked).toBe(false);
    toggle()!.click();
    expect(h.set).toHaveBeenCalledWith({ event: 'birthday2026', off: false });
  });

  test('stays disabled until the setting has loaded', async () => {
    h.state = null;
    renderWithProviders(view());
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.disabled).toBe(true);
  });
});

describe('account settings gate', () => {
  test.each([
    ['the event is over', () => void (h.live = false)],
    ['the user owns no event hat', () => void (h.hats = [])],
    ['signed out', () => void (h.user = null)],
  ])('shows nothing when %s', async (_name, setup) => {
    setup();
    renderWithProviders(<ShowcaseHatSetting />);
    await new Promise((r) => setTimeout(r, 300));
    expect(toggle()).toBeNull();
  });
});

const openPicker = async (event = 'birthday2026') => {
  renderWithProviders(
    <>
      <DialogProvider />
      <ShowcaseHatButton event={event} />
    </>
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="showcase-hat-button"]')).not.toBeNull()
  );
  (document.querySelector('[data-testid="showcase-hat-button"]') as HTMLElement).click();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="showcase-hat-auto"]')).not.toBeNull()
  );
  return document.querySelector('[data-testid="showcase-hat-auto"]') as HTMLElement;
};

describe('picker Automatic tile', () => {
  test('says so when the default shows no hat yet', async () => {
    h.state = { pick: null, showing: null, off: false };
    expect((await openPicker()).textContent).toContain('No hat until you place one');
  });

  test('says "Your top hat" when the default has one', async () => {
    expect((await openPicker()).textContent).toContain('Your top hat');
  });

  test('is not marked selected while the hat is off', async () => {
    h.state = { pick: null, showing: null, off: true };
    expect((await openPicker()).getAttribute('aria-pressed')).toBe('false');
  });
});

describe('ornament picker', () => {
  const offTile = () => document.querySelector<HTMLElement>('[data-testid="showcase-hat-off"]')!;

  // The server refuses ornament picks from claim close on (canPickShowcaseOrnament, whose boundary
  // event.service.showcase-hat.test.ts pins), so the button must not outlive it.
  test('shows no button once ornament picks close', async () => {
    h.canPickOrnament = false;
    renderWithProviders(<ShowcaseHatButton event={SHOWCASE_ORNAMENT_EVENT} />);
    await new Promise((r) => setTimeout(r, 300));
    expect(document.querySelector('[data-testid="showcase-hat-button"]')).toBeNull();
  });

  test('Automatic reads "Your first ornament"; None writes { off: true }', async () => {
    const auto = await openPicker(SHOWCASE_ORNAMENT_EVENT);
    expect(auto.textContent).toContain('Your first ornament');
    expect(auto.getAttribute('aria-pressed')).toBe('true');
    expect(offTile().getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelectorAll('[data-testid="showcase-hat-option"]')).toHaveLength(1);
    offTile().click();
    expect(h.set).toHaveBeenCalledWith({ event: SHOWCASE_ORNAMENT_EVENT, off: true });
  });

  test('while off, None is selected and Automatic writes { cosmeticId: null }', async () => {
    h.state = { pick: null, showing: null, off: true };
    const auto = await openPicker(SHOWCASE_ORNAMENT_EVENT);
    expect(offTile().getAttribute('aria-pressed')).toBe('true');
    expect(auto.getAttribute('aria-pressed')).toBe('false');
    auto.click();
    expect(h.set).toHaveBeenCalledWith({ event: SHOWCASE_ORNAMENT_EVENT, cosmeticId: null });
  });
});
