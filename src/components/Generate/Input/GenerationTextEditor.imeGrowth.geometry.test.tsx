import { useState } from 'react';
import { faro } from '@grafana/faro-web-sdk';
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
 * Stubbed in this file's window, not CDP Emulation.setTouchEmulationEnabled: that is page-wide and
 * leaves (hover: hover) false for the files that run after this one.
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sums the layout-shift score not exempted by recent input, from now until `stop()`. */
function watchShifts() {
  let score = 0;
  const add = (entries: PerformanceEntryList) => {
    for (const entry of entries as LayoutShift[]) if (!entry.hadRecentInput) score += entry.value;
  };
  const observer = new PerformanceObserver((list) => add(list.getEntries()));
  observer.observe({ type: 'layout-shift' });
  return {
    score: () => {
      add(observer.takeRecords());
      return score;
    },
    stop: () => observer.disconnect(),
  };
}

const editor = () => document.querySelector<HTMLElement>('.ProseMirror')!;
const shell = () => document.querySelector<HTMLElement>('.tiptap-textarea-shell')!;
const button = () => page.getByRole('button', { name: 'Aspect ratio' }).element();
const belowTop = () => page.getByTestId('below').element().getBoundingClientRect().top;
const shellHeight = () => shell().getBoundingClientRect().height;

/** The centre of `el` in the top-level page's coordinates, which CDP input takes. */
function pagePoint(el: Element) {
  const r = el.getBoundingClientRect();
  // CDP takes top-level page coordinates. The test document is a frame in the runner's page, and the
  // runner scales that frame to fit its window, so map through the frame's offset and scale.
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
  const { result } = await renderAtViewport(<Form touchHold={touchHold} />, PHONE_VIEWPORT);
  await expect.element(page.getByText('Prompt')).toBeVisible();
  await userEvent.click(editor());
  await expect.poll(() => editor().contains(document.activeElement)).toBe(true);
  return result;
}

/**
 * Focuses the editor with a tap, waits out the tap's recent-input window, commits `text` the way an
 * on-screen keyboard does, and returns the layout-shift score that commit caused and how far the
 * form below moved.
 */
async function imeCommit(text: string, touchHold: boolean) {
  const result = await focusEditor(touchHold);
  // A shift within 500 ms of a tap is not counted; wait past it so only the commit is measured.
  await sleep(700);
  await nextLayout();

  const startTop = belowTop();
  const shifts = watchShifts();
  await client().send('Input.insertText', { text });
  await nextLayout();
  await nextLayout();
  const score = shifts.score();
  shifts.stop();

  // The commit really landed: without this, an editor that dropped the text would pass.
  expect(editor().textContent).toBe(text);
  return { score, moved: belowTop() - startTop, result };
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

  test('switching apps keeps the hold, through the next key press too', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    // The blur an app switch sends: focus leaves for nowhere while the document has lost focus.
    // (The real app switch cannot be driven from inside this page; this is the event it delivers.)
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    editor().dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    await sleep(50);
    await nextLayout();
    expect(shellHeight()).toBe(held);
    // Not a blur that waits for the next input either: a key press (focus is back in the editor,
    // as on return to the app) leaves it held.
    await userEvent.keyboard('{ArrowLeft}');
    await sleep(50);
    await nextLayout();
    expect(shellHeight()).toBe(held);
  });

  // The keyboard's own hide button, or a programmatic blur: no tap or key press behind it, so a
  // release then would be a counted shift. The hold stays until the next input, which carries it.
  test('a blur with no input behind it keeps the hold until the next tap', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    const heldBottom = shell().getBoundingClientRect().bottom;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    // Past the editor's own input window, so this blur has nothing to ride.
    await sleep(200);
    const shifts = watchShifts();

    editor().blur();
    expect(editor().contains(document.activeElement)).toBe(false);
    await sleep(300);
    await nextLayout();
    expect(shellHeight()).toBe(held);
    expect(shifts.score()).toBe(0);

    // The next tap releases it, after its click: the control under the finger still gets it.
    await touchTap(button());
    await expect.poll(() => taps, { timeout: 2000 }).toBe(1);
    await expect
      .poll(() => shell().getBoundingClientRect().bottom)
      .toBeGreaterThan(heldBottom + 100);
    shifts.stop();
    // Not asserted: that the release itself scores 0. This harness never marks a shift as recent
    // input, so a release after a tap, click or key press scores above 0.
  });

  // An IME's keydowns are not recent input, so after such a blur they must not release the hold.
  // One event per part of the editor's IME filter, each matching that part alone.
  test('after a blur with no input behind it, IME keydowns keep the hold; a key press releases it', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    await sleep(200);
    editor().blur();
    expect(editor().contains(document.activeElement)).toBe(false);

    const imeKeydown = async (init: KeyboardEventInit) => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
      await sleep(50);
      await nextLayout();
      return shellHeight();
    };
    expect(await imeKeydown({ key: 'Process', isComposing: true })).toBe(held);
    expect(await imeKeydown({ key: 'a', isComposing: true })).toBe(held);
    expect(await imeKeydown({ key: 'Process', isComposing: false })).toBe(held);
    expect(await imeKeydown({ key: 'Unidentified', isComposing: false })).toBe(held);

    await userEvent.keyboard('{Shift}');
    await expect.poll(() => shellHeight()).toBeGreaterThan(held + 100);
  });

  test('a blur and a refocus in one task keep the hold', async () => {
    touchDevice(true);
    await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    editor().blur();
    editor().focus();
    await sleep(50);
    await nextLayout();
    expect(shellHeight()).toBe(held);
    // Nor does the next key press let go: the refocus ended the blur's wait.
    await userEvent.keyboard('{ArrowLeft}');
    await sleep(50);
    await nextLayout();
    expect(shellHeight()).toBe(held);
  });

  test('turning the flag off while held lets go', async () => {
    touchDevice(true);
    const { result } = await imeCommit(PASTED_PROMPT, true);
    const held = shellHeight();
    expect(editor().contains(document.activeElement)).toBe(true);

    await result.rerender(<Form touchHold={false} />);
    await expect.poll(() => shellHeight()).toBeGreaterThan(held + 100);
  });
});

// The blur starts `watchTapRetry` on touch devices only, in both arms; seen here as the event it
// sends for a second click on the spot of the click that left the editor.
describe('the tap-retry event after a blur', () => {
  async function retryAfterBlur() {
    const pushEvent = vi.spyOn(faro.api, 'pushEvent').mockImplementation(() => undefined);
    // One page point for both clicks: a release in between moves the elements, not the finger.
    const { x, y } = pagePoint(page.getByTestId('below').element());
    for (let click = 0; click < 2; click++) {
      await client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased'])
        await client().send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
    }
    await expect.poll(() => editor().contains(document.activeElement)).toBe(false);
    return pushEvent.mock.calls.filter(([name]) => name === 'generate_editor_tap_retry');
  }

  test('a touch device, held, with the flag on', async () => {
    touchDevice(true);
    await focusEditor(true);
    expect(await retryAfterBlur()).toEqual([
      ['generate_editor_tap_retry', { held: 'true', sampleRate: '1' }],
    ]);
  });

  test('a touch device, not held, with the flag off', async () => {
    touchDevice(true);
    await focusEditor(false);
    expect(await retryAfterBlur()).toEqual([
      ['generate_editor_tap_retry', { held: 'false', sampleRate: '1' }],
    ]);
  });

  test('none without a touch screen', async () => {
    touchDevice(false);
    await focusEditor(true);
    expect(await retryAfterBlur()).toEqual([]);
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
