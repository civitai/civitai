import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import {
  LOADABLE_IMAGE_DATA_URI,
  nextLayout,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { ProfilePageBackground } from '~/components/Profile/ProfilePageCustomization';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';

afterEach(() => cleanup());

const DESKTOP = { width: 1280, height: 800 } as const;
const HEADER = 64;
const FOOTER = 48;

// The shell's shape (AppLayout's MainContent): a scroll area below the header holding the tab bar,
// the profile content and the footer.
function ShortProfilePage() {
  return (
    <div className="flex flex-col" style={{ height: DESKTOP.height }}>
      <div style={{ height: HEADER, flexShrink: 0 }} />
      <ScrollArea data-testid="scroller">
        <main className="min-w-0 flex-1">
          <div style={{ height: 52 }} />
          <div className="px-6" data-profile-content>
            <ProfilePageBackground image={{ url: LOADABLE_IMAGE_DATA_URI }} />
            <p>This folder is empty.</p>
          </div>
        </main>
        <footer className="mt-3" style={{ height: FOOTER, flexShrink: 0 }} />
      </ScrollArea>
    </div>
  );
}

describe('ProfilePageBackground', () => {
  test('a page shorter than the screen does not scroll, so the footer stays at the bottom', async () => {
    const { observed } = await renderAtViewport(<ShortProfilePage />, DESKTOP);
    expect(observed).toEqual(DESKTOP);
    await nextLayout();

    const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    expect(scroller.clientHeight).toBe(DESKTOP.height - HEADER);
    // The background layer is a full screen tall from below the tab bar; unclipped it reaches past
    // the footer and the page scrolls into bare background.
    expect(scroller.scrollHeight).toBe(scroller.clientHeight);

    const footer = scroller.querySelector('footer')!;
    expect(footer.getBoundingClientRect().bottom).toBe(DESKTOP.height);
  });
});
