/**
 * The eye-icon popover must open fully on screen and paint over the sticky header, sub-nav and
 * banner. It sits in a body portal, so those only cover it if its own z-index fails to apply.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { box, nextLayout, renderAtViewport } from '../../../test/geometry-setup';

const settings = {
  showNsfw: true,
  blurNsfw: true,
  disableHidden: false,
  showEventCosmetics: true,
  eventPointPops: 'all',
  browsingLevel: 31,
  setState: () => undefined,
};
vi.mock('~/providers/BrowserSettingsProvider', () => ({
  useBrowsingSettings: (selector: (s: typeof settings) => unknown) => selector(settings),
  useToggleBrowsingLevel: () => () => undefined,
  useShowEventCosmetics: () => true,
}));
vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => ({ canViewNsfw: true, isRed: false, knights: false }),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));
vi.mock('~/hooks/useIsRegionRestricted', () => ({
  useIsRegionRestricted: () => ({ isRestricted: false }),
}));
vi.mock('~/shared/constants/knights.constants', () => ({
  getKnightsLink: () => ({ visible: false, href: '' }),
}));

import { BrowsingModeIcon } from '~/components/BrowsingMode/BrowsingMode';

const HEADER = 60;
const BANNER = 90;

function Page() {
  return (
    <div style={{ height: 4000 }}>
      <div
        className="z-[199]"
        style={{
          position: 'sticky',
          top: 0,
          height: HEADER,
          background: 'white',
          display: 'flex',
          justifyContent: 'flex-end',
          alignItems: 'center',
          padding: 8,
        }}
      >
        <BrowsingModeIcon />
      </div>
      <div
        className="z-[100]"
        style={{ position: 'sticky', top: HEADER, height: BANNER, background: 'tomato' }}
      />
    </div>
  );
}

beforeEach(() => {
  document.body.innerHTML = '';
  window.scrollTo(0, 0);
});

describe.each([
  ['desktop, 2260x1070', { width: 2260, height: 1070 }],
  ['laptop, 1280x720', { width: 1280, height: 720 }],
  ['phone, 390x844', { width: 390, height: 844 }],
])('browsing mode popover at %s', (_label, viewport) => {
  test.each([0, 600])(
    'opened at scroll %ipx it is in view and paints over the chrome',
    async (scrollY) => {
      await renderAtViewport(<Page />, viewport);
      window.scrollTo(0, scrollY);
      await nextLayout();

      await page.getByLabelText('Browsing mode', { exact: true }).click();
      await nextLayout();
      await nextLayout();

      const dropdown = document.querySelector('[data-position]') as HTMLElement;
      expect(dropdown).not.toBeNull();
      const b = box(dropdown);
      expect(b.bottom).toBeLessThanOrEqual(viewport.height + 1);
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + 20);
      expect(dropdown.contains(hit), `topmost element: ${hit?.className}`).toBe(true);
    }
  );
});
