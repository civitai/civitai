import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { nextLayout, PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { GenerationTextEditor } from '~/components/Generate/Input/GenerationTextEditor';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';

// The prompt editor on a phone, with the rest of the form below it. Text from an on-screen keyboard
// arrives as an IME commit, which the browser does not count as recent input, so if the editor grows
// with it, the form below moves and that move counts as a layout shift. CDP's `Input.insertText` is
// that path: "text that doesn't come from a key press, for example an emoji keyboard or an IME".
// Geometry project: the real app stylesheet, so the editor is the height users see.
//
// The hold is behind `generateEditorTouchHold`; every case names the flag's state.

type Cdp = { send: (method: string, params?: object) => Promise<unknown> };
const client = () => cdp() as unknown as Cdp;

type LayoutShift = PerformanceEntry & { value: number; hadRecentInput: boolean };

// About 600 characters: a prompt pasted from the keyboard's clipboard.
const PASTED_PROMPT = 'masterpiece, best quality, a lighthouse at dusk, '.repeat(12).trim();

// 6 rows of 22 px plus the shell's 16 px of padding: the held editor's least height.
const SIX_ROWS_PX = 148;

let taps = 0;

function Form({ touchHold }: { touchHold: boolean }) {
  const [value, setValue] = useState('');
  return (
    <FixedFeatureFlagsProvider flags={{ generateEditorTouchHold: touchHold }}>
      <div className="flex flex-col gap-3 p-2">
        <GenerationTextEditor value={value} onChange={setValue} label="Prompt" minRows={2} />
        <div data-testid="below" style={{ height: 400 }}>
          <button type="button" style={{ height: 36 }} onClick={() => (taps += 1)}>
            Aspect ratio
          </button>
          the rest of the form
        </div>
      </div>
    </FixedFeatureFlagsProvider>
  );
}

const COARSE = '(pointer: coarse)';

/**
 * A touch device, as the editor sees it: `matchMedia('(pointer: coarse)')` matches. Stubbed in this
 * file's own window, NOT emulated with CDP `Emulation.setTouchEmulationEnabled`: that emulation is
 * page-wide, the runner runs the next test files in the same page, and turning it off does not
 * bring `(hover: hover)` back (measured in Chromium's headless shell: it stays false after the
 * emulation is off, whatever else is reset), so the files run after this one in that page saw
 * no hover (`RoutedDialogLink.underline` failed on it).
 * Taps are real touch input all the same (`touchTap`).
 */
function touchDevice(enabled: boolean) {
  // The fine-pointer control is only a control if the browser really is one.
  expect(window.matchMedia(COARSE).matches, 'the test browser reports a coarse pointer').toBe(
    false
  );
  if (!enabled) return;
  const real = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) =>
    query === COARSE
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        } as MediaQueryList)
      : real(query)
  );
  expect(window.matchMedia(COARSE).matches).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
  taps = 0;
});

const editor = () => document.querySelector<HTMLElement>('.ProseMirror')!;
const shell = () => document.querySelector<HTMLElement>('.tiptap-textarea-shell')!;
const button = () => page.getByRole('button', { name: 'Aspect ratio' }).element();
const belowTop = () => page.getByTestId('below').element().getBoundingClientRect().top;
const shellHeight = () => shell().getBoundingClientRect().height;

/** The centre of `el` in the top-level page's coordinates, which CDP input takes. */
function pagePoint(el: Element) {
  const r = el.getBoundingClientRect();
  // CDP takes top-level page coordinates. The test document is a frame in the runner's page, and the
  // runner scales that frame to fit its window (measured locally: a 390 px viewport drawn 333 px
  // wide), so map through the frame's offset and scale.
  const frame = window.frameElement?.getBoundingClientRect();
  const scale = frame ? frame.width / window.innerWidth : 1;
  const x = (frame?.left ?? 0) + (r.left + r.width / 2) * scale;
  const y = (frame?.top ?? 0) + (r.top + r.height / 2) * scale;
  return { x, y };
}

/** A finger tap at the centre of `el`: touchstart + touchend, which the browser turns into a click. */
async function touchTap(el: Element) {
  const { x, y } = pagePoint(el);
  await client().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y, id: 1 }],
  });
  await client().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** A mouse press on the centre of `el`, held for `holdMs` before it is let go. */
async function mouseClick(el: Element, holdMs: number) {
  const { x, y } = pagePoint(el);
  const event = { x, y, button: 'left', clickCount: 1 };
  await client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await client().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...event });
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  await client().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...event });
}

/** Renders the form and focuses the editor with a tap. */
async function focusEditor(touchHold: boolean) {
  await renderAtViewport(<Form touchHold={touchHold} />, PHONE_VIEWPORT);
  await expect.element(page.getByText('Prompt')).toBeVisible();
  await userEvent.click(editor());
  await expect.poll(() => editor().contains(document.activeElement)).toBe(true);
}

/**
 * Focuses the editor with a tap, waits out the tap's recent-input window, commits `text` the way an
 * on-screen keyboard does, and returns the layout-shift score that commit caused and how far the
 * form below moved.
 */
async function imeCommit(text: string, touchHold: boolean) {
  await focusEditor(touchHold);
  // A shift within 500 ms of a tap is not counted; wait past it so only the commit is measured.
  await new Promise((resolve) => setTimeout(resolve, 700));
  await nextLayout();

  const startTop = belowTop();
  let score = 0;
  const add = (entries: PerformanceEntryList) => {
    for (const entry of entries as LayoutShift[]) if (!entry.hadRecentInput) score += entry.value;
  };
  const observer = new PerformanceObserver((list) => add(list.getEntries()));
  observer.observe({ type: 'layout-shift' });

  await client().send('Input.insertText', { text });
  await nextLayout();
  await nextLayout();
  add(observer.takeRecords());
  observer.disconnect();

  // The commit really landed: without this, an editor that dropped the text would pass.
  expect(editor().textContent).toBe(text);
  return { score, moved: belowTop() - startTop };
}

describe('the prompt editor on a phone, typed into from the on-screen keyboard (flag on)', () => {
  test('a pasted prompt does not move the form below it', async () => {
    touchDevice(true);
    const { score, moved } = await imeCommit(PASTED_PROMPT, true);
    expect(moved).toBe(0);
    expect(score).toBe(0);
    // It scrolls inside instead: the text is taller than the held editor.
    expect(shell().scrollHeight).toBeGreaterThan(shell().clientHeight);
  });

  test('focusing an empty editor gives it at least 6 rows at once', async () => {
    touchDevice(true);
    await renderAtViewport(<Form touchHold />, PHONE_VIEWPORT);
    await expect.element(page.getByText('Prompt')).toBeVisible();
    // minRows 2: shorter than 6 rows before focus.
    expect(shellHeight()).toBeLessThan(SIX_ROWS_PX - 40);
    await userEvent.click(editor());
    await expect.poll(() => editor().contains(document.activeElement)).toBe(true);
    await nextLayout();
    expect(shellHeight()).toBeGreaterThanOrEqual(SIX_ROWS_PX);
  });

  test('leaving the editor lets it fit its text again', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const heldBottom = shell().getBoundingClientRect().bottom;

    await userEvent.click(page.getByTestId('below'));
    await expect.poll(() => editor().contains(document.activeElement)).toBe(false);
    // Taller than while held, and showing all of its text.
    await expect.poll(() => shell().getBoundingClientRect().bottom).toBeGreaterThan(heldBottom);
    expect(shell().scrollHeight).toBeLessThanOrEqual(shell().clientHeight);
  });

  test('a tap on the control just below a held editor reaches it', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const heldBottom = shell().getBoundingClientRect().bottom;
    // The button sits within a row of the held editor's bottom edge, so the release would move it.
    expect(button().getBoundingClientRect().top - heldBottom).toBeLessThan(30);

    await touchTap(button());
    await expect.poll(() => taps, { timeout: 2000 }).toBe(1);
    // And the editor did let go, after the click.
    await expect
      .poll(() => shell().getBoundingClientRect().bottom)
      .toBeGreaterThan(heldBottom + 100);
  });

  // A touch device with a mouse too: the press and the release are separate inputs, so the release
  // waits for the pointerup rather than running between them. Held 100 ms, as a hand does.
  test('a mouse click on the control just below a held editor reaches it', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const heldBottom = shell().getBoundingClientRect().bottom;

    await mouseClick(button(), 100);
    await expect.poll(() => taps, { timeout: 2000 }).toBe(1);
    await expect
      .poll(() => shell().getBoundingClientRect().bottom)
      .toBeGreaterThan(heldBottom + 100);
  });

  test('switching apps keeps the hold; leaving within the page releases it', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    // The blur an app switch sends: focus leaves for nowhere while the document has lost focus.
    // (The real app switch cannot be driven from inside this page; this is the event it delivers.)
    const blur = () =>
      editor().dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));

    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    blur();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await nextLayout();
    expect(shellHeight()).toBe(held);

    // The same event with the document focused is leaving the editor: it lets go.
    hasFocus.mockReturnValue(true);
    blur();
    await expect.poll(() => shellHeight()).toBeGreaterThan(held + 100);
  });
});

describe('the prompt editor with the flag off: as before', () => {
  test('on a phone it grows with the text', async () => {
    touchDevice(true);
    const { score, moved } = await imeCommit(PASTED_PROMPT, false);
    expect(moved).toBeGreaterThan(100);
    expect(score).toBeGreaterThan(0.05);
  });

  // Also the positive control for `touchTap`: the tap lands on the button when nothing moves.
  test('a tap on the control below the editor reaches it', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, false);
    await touchTap(button());
    await expect.poll(() => taps, { timeout: 2000 }).toBe(1);
  });
});

// CONTROL: with a mouse and a physical keyboard the editor still grows as text arrives (a key
// press is recent input, so that growth is not counted). It is also what shows this file can see
// a shift at all: the same commit, measured the same way, moves the form and scores.
test('control: flag on, without a touch screen the editor grows with the text', async () => {
  touchDevice(false);
  const { score, moved } = await imeCommit(PASTED_PROMPT, true);
  expect(moved).toBeGreaterThan(100);
  expect(score).toBeGreaterThan(0.05);
});
