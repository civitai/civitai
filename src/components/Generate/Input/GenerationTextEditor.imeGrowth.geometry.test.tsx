import { useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { nextLayout, PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { GenerationTextEditor } from '~/components/Generate/Input/GenerationTextEditor';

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

function Form() {
  const [value, setValue] = useState('');
  return (
    <div className="flex flex-col gap-3 p-2">
      <GenerationTextEditor value={value} onChange={setValue} label="Prompt" minRows={2} />
      <div data-testid="below" style={{ height: 400 }}>
        the rest of the form
      </div>
    </div>
  );
}

async function touchDevice(enabled: boolean) {
  await client().send('Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: 5 });
  // The fix keys on this query; an emulation the browser ignored would test the wrong device.
  expect(matchMedia('(pointer: coarse)').matches, 'touch emulation did not take effect').toBe(
    enabled
  );
}

afterEach(async () => {
  await client().send('Emulation.setTouchEmulationEnabled', { enabled: false });
});

const editor = () => document.querySelector<HTMLElement>('.ProseMirror')!;
const shell = () => document.querySelector<HTMLElement>('.tiptap-textarea-shell')!;
const belowTop = () => page.getByTestId('below').element().getBoundingClientRect().top;

/**
 * Focuses the editor with a tap, waits out the tap's recent-input window, commits `text` the way an
 * on-screen keyboard does, and returns the layout-shift score that commit caused and how far the
 * form below moved.
 */
async function imeCommit(text: string) {
  await renderAtViewport(<Form />, PHONE_VIEWPORT);
  await expect.element(page.getByText('Prompt')).toBeVisible();
  await userEvent.click(editor());
  await expect.poll(() => editor().contains(document.activeElement)).toBe(true);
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

describe('the prompt editor on a phone, typed into from the on-screen keyboard', () => {
  test('a pasted prompt does not move the form below it', async () => {
    await touchDevice(true);
    const { score, moved } = await imeCommit(PASTED_PROMPT);
    expect(moved).toBe(0);
    expect(score).toBe(0);
    // It scrolls inside instead: the text is taller than the held editor.
    expect(shell().scrollHeight).toBeGreaterThan(shell().clientHeight);
  });

  test('leaving the editor lets it fit its text again', async () => {
    await touchDevice(true);
    await imeCommit(PASTED_PROMPT);
    const heldBottom = shell().getBoundingClientRect().bottom;

    await userEvent.click(page.getByTestId('below'));
    await nextLayout();
    expect(editor().contains(document.activeElement)).toBe(false);
    // Taller than while held, and showing all of its text.
    expect(shell().getBoundingClientRect().bottom).toBeGreaterThan(heldBottom);
    expect(shell().scrollHeight).toBeLessThanOrEqual(shell().clientHeight);
  });

  // CONTROL: with a mouse and a physical keyboard the editor still grows as text arrives (a key
  // press is recent input, so that growth is not counted). It is also what shows this file can see
  // a shift at all: the same commit, measured the same way, moves the form and scores.
  test('control: without a touch screen the editor grows with the text', async () => {
    await touchDevice(false);
    const { score, moved } = await imeCommit(PASTED_PROMPT);
    expect(moved).toBeGreaterThan(100);
    expect(score).toBeGreaterThan(0.05);
  });
});
