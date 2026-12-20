/**
 * THE FOLDER SHELF'S ARROWS: ONLY WHEN IT SCROLLS, AND NEVER OVER A CARD.
 *
 * Geometry tier: overflow and positioning need the real Tailwind cascade (see
 * `test/geometry-setup.tsx`). Real `FolderCard`s with no preview items; the network answers nothing.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { ScriptedTrpcNetwork } from '../../../../../test/scriptedTrpcNetwork';
import { cascadeEvidence, nextLayout, renderAtViewport } from '../../../../../test/geometry-setup';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { FolderRow } from '~/components/Profile/Folders/FolderRow';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ProfileFolder } from '~/server/services/profile-folders.service';

const folders = (count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      ({
        id: i + 1,
        name: `Folder ${i + 1}`,
        description: null,
        read: 'Public',
        hidden: false,
        counts: {},
        preview: [],
      } as unknown as ProfileFolder)
  );

const shelf = (count: number) => (
  <SignedOutSessionProvider>
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <AccountProvider>
          <BrowserSettingsProvider>
            <HiddenPreferencesProvider>
              <IntersectionObserverProvider id="folder-row-test">
                <div style={{ width: 1100 }}>
                  <FolderRow
                    row={{ name: '', folders: folders(count) }}
                    user={{ id: 1, username: 'tester' }}
                    isOwner={false}
                  />
                </div>
              </IntersectionObserverProvider>
            </HiddenPreferencesProvider>
          </BrowserSettingsProvider>
        </AccountProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  </SignedOutSessionProvider>
);
const desktop = { width: 1280, height: 900 };
const scroller = () => document.querySelector<HTMLElement>('.snap-x')!;
const arrow = (side: 'left' | 'right') => page.getByLabelText(`Scroll folders ${side}`).query();

afterEach(cleanup);

describe('FolderRow shelf arrows', () => {
  test('the real cascade is loaded, else the assertions below are vacuous', async () => {
    await renderAtViewport(shelf(3), desktop);
    expect(cascadeEvidence().tailwindFlexUtilityResolves).toBe(true);
    expect(getComputedStyle(scroller()).overflowX).toBe('auto');
  });

  test('shows no arrows when every folder fits', async () => {
    await renderAtViewport(shelf(3), desktop);
    await nextLayout();
    expect(scroller().scrollWidth).toBeLessThanOrEqual(scroller().clientWidth);
    expect(arrow('left')).toBeNull();
    expect(arrow('right')).toBeNull();
  });

  test('with overflow, the arrows sit outside the cards and the left one waits until it can scroll', async () => {
    await renderAtViewport(shelf(8), desktop);
    await nextLayout();
    expect(scroller().scrollWidth).toBeGreaterThan(scroller().clientWidth);
    await expect.poll(() => arrow('right')).not.toBeNull();
    expect(arrow('left')?.hasAttribute('disabled')).toBe(true);
    expect(arrow('right')?.hasAttribute('disabled')).toBe(false);

    // Clear of the cards: the arrows end above where the scroller begins.
    const top = scroller().getBoundingClientRect().top;
    expect(arrow('right')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(top);
    expect(arrow('left')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(top);

    scroller().scrollLeft = scroller().scrollWidth;
    await expect.poll(() => arrow('right')?.hasAttribute('disabled')).toBe(true);
    expect(arrow('left')?.hasAttribute('disabled')).toBe(false);
  });
});
