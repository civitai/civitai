import { StrictMode, useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { nextLayout, renderAtViewport } from '../../../../test/geometry-setup';
import { useFillScrollParent } from '~/components/Apps/AppAssistant/useFillScrollParent';

// The app's `.scroll-area` is a flex container, so every child opts out of shrinking, as the real
// page body does.
const rigid = { flexShrink: 0 } as const;

function Page({ bandHeight, withFill }: { bandHeight: number; withFill: boolean }) {
  const ref = useFillScrollParent<HTMLDivElement>();
  return (
    <div className="scroll-area" style={{ height: 600, overflowY: 'auto' }} data-testid="scroller">
      <div style={{ ...rigid, height: bandHeight }} />
      <div
        ref={withFill ? ref : undefined}
        data-testid="fill"
        style={{ ...rigid, height: 'var(--assistant-fill-height, 900px)' }}
      />
      <div style={{ ...rigid, height: 16 }} />
    </div>
  );
}

/**
 * The workspace as the App Assistant page lays it out: the filled element is a column whose child
 * scrolls on its own (the chat's thread), with a control outside it (the app switcher) whose click
 * re-renders the page.
 */
function Workspace() {
  const ref = useFillScrollParent<HTMLDivElement>();
  const [open, setOpen] = useState(false);
  return (
    <div className="scroll-area" style={{ height: 600, overflowY: 'auto' }} data-testid="scroller">
      <div style={{ ...rigid, height: 140 }} />
      <button type="button" onClick={() => setOpen((o) => !o)}>
        {open ? 'Close switcher' : 'Open switcher'}
      </button>
      <div
        ref={ref}
        data-testid="fill"
        style={{
          ...rigid,
          display: 'flex',
          flexDirection: 'column',
          height: 'var(--assistant-fill-height, 900px)',
        }}
      >
        <div data-testid="thread" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <div style={{ height: 3000 }} />
        </div>
      </div>
      <div style={{ ...rigid, height: 16 }} />
    </div>
  );
}

const scroller = () => document.querySelector<HTMLElement>('[data-testid="scroller"]')!;
const fill = () => document.querySelector<HTMLElement>('[data-testid="fill"]')!;

describe('useFillScrollParent', () => {
  test.each([40, 140, 260])(
    'leaves the scroller without overflow under a %i px band',
    async (bandHeight) => {
      await renderAtViewport(<Page bandHeight={bandHeight} withFill />);
      expect(scroller().scrollHeight).toBe(scroller().clientHeight);
    }
  );

  test('the same page overflows without the hook', async () => {
    await renderAtViewport(<Page bandHeight={140} withFill={false} />);
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
  });

  test('grows back when the scroller grows and the window resizes', async () => {
    await renderAtViewport(<Page bandHeight={140} withFill />);
    const before = fill().getBoundingClientRect().height;
    scroller().style.height = '800px';
    window.dispatchEvent(new Event('resize'));
    await nextLayout();
    expect(fill().getBoundingClientRect().height).toBe(before + 200);
    expect(scroller().scrollHeight).toBe(scroller().clientHeight);
  });

  test('grows back when only the scroller is resized, with no window event', async () => {
    await renderAtViewport(<Page bandHeight={140} withFill />);
    const before = fill().getBoundingClientRect().height;
    scroller().style.height = '800px';
    await nextLayout();
    await nextLayout();
    expect(fill().getBoundingClientRect().height).toBe(before + 200);
  });

  // 🔴 The App Assistant chat jumped to its first message whenever the page re-rendered (opening or
  // closing the app switcher): the hook measured by stretching the element to 20000px, which for that
  // one forced layout made the thread's content fit, so the browser clamped its scrollTop to 0.
  test('a scroller inside the element keeps its place across re-renders and a resize', async () => {
    await renderAtViewport(<Workspace />, { width: 375, height: 700 });
    const thread = document.querySelector<HTMLElement>('[data-testid="thread"]')!;
    // The control: the thread scrolls, and is scrolled to the middle, not to an end.
    expect(thread.scrollHeight - thread.clientHeight).toBeGreaterThan(1000);
    thread.scrollTop = 1234;
    await nextLayout();
    expect(thread.scrollTop).toBe(1234);

    await page.getByRole('button', { name: 'Open switcher' }).click();
    await expect.element(page.getByRole('button', { name: 'Close switcher' })).toBeVisible();
    await nextLayout();
    expect(thread.scrollTop).toBe(1234);
    await page.getByRole('button', { name: 'Close switcher' }).click();
    await expect.element(page.getByRole('button', { name: 'Open switcher' })).toBeVisible();
    await nextLayout();
    expect(thread.scrollTop).toBe(1234);

    scroller().style.height = '640px';
    window.dispatchEvent(new Event('resize'));
    await nextLayout();
    await nextLayout();
    expect(thread.scrollTop).toBe(1234);
    // Still filling: the element grew with the scroller and nothing overflows.
    expect(scroller().scrollHeight).toBe(scroller().clientHeight);
  });

  test('still follows the scroller after the effects re-run, as in StrictMode', async () => {
    await renderAtViewport(
      <StrictMode>
        <Page bandHeight={140} withFill />
      </StrictMode>
    );
    const before = fill().getBoundingClientRect().height;
    scroller().style.height = '800px';
    await nextLayout();
    await nextLayout();
    expect(fill().getBoundingClientRect().height).toBe(before + 200);
  });
});
