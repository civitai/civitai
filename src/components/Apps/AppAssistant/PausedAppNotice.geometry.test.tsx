/**
 * THE PAUSED-APP BAR ABOVE THE CHAT'S MESSAGE BOX, AT A PHONE'S WIDTH AND A LAPTOP'S.
 *
 * The defect this pins: the notice was a bordered card (Mantine `Paper withBorder`, vertical
 * padding) with the state on one line and "Starting it pauses <app>." on a second, beside the Start
 * button. On a phone it took a large share of the space above the message box. It is now one slim
 * row: a status dot, the state (the app's name truncating first), and one compact button that stays
 * a 44px tap target. "Starting it pauses <app>." is the Start button's description: small dimmed
 * text inside the row on a phone, the tooltip (text visually hidden) on a laptop. Start always
 * starts on the first tap.
 *
 * Why `geometry`: "one row", "no taller than its button" and "the name truncates" are claims about
 * the rendered Tailwind and Mantine cascade, which only this project loads. Measured at 375 (an
 * iPhone mini or SE width, narrower than PHONE_VIEWPORT) and 1280 (a laptop). The height bound is 48px:
 * the row is `min-h-11` (44px), and the old card measured taller than that with its padding alone.
 */
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { nextLayout, renderAtViewport, type Viewport } from '../../../../test/geometry-setup';
import { PausedAppNotice } from '~/components/Apps/AppAssistant/PausedAppNotice';

const PHONE: Viewport = { width: 375, height: 700 };
const LAPTOP: Viewport = { width: 1280, height: 800 };
const ONE_ROW_MAX_PX = 48;
const TAP_TARGET_PX = 44;
const LONG_NAME = 'a-really-long-app-name-for-a-3d-avatar-maker-with-extras';

const noop = () => undefined;
const region = () => page.getByRole('region', { name: 'App status' });
const rect = (el: Element) => el.getBoundingClientRect();

function Notice(props: Partial<Parameters<typeof PausedAppNotice>[0]>) {
  return (
    // As in the chat's composer-top slot: a full-width block above the message box.
    <div style={{ width: '100%', padding: '0 16px', boxSizing: 'border-box' }}>
      <PausedAppNotice
        app="app-aaaa"
        starting={false}
        canStart
        pending={false}
        pauses={null}
        error={null}
        onStart={noop}
        {...props}
      />
    </div>
  );
}

describe.each([
  ['375px phone', PHONE],
  ['1280px laptop', LAPTOP],
] as const)('the paused bar at a %s', (_label, viewport) => {
  test('paused, with another app running: one row, a 44px Start, the pause told on the button', async () => {
    const { observed } = await renderAtViewport(<Notice pauses="app-bbbb" />, viewport);
    expect(observed).toEqual(viewport);
    const section = region().element();
    const start = region().getByRole('button', { name: 'Start app' }).element();
    const report = JSON.stringify({ section: rect(section), start: rect(start) });

    expect(rect(section).height, `not one row: ${report}`).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
    expect(rect(start).height, `Start under a 44px target: ${report}`).toBeGreaterThanOrEqual(
      TAP_TARGET_PX
    );
    // The state (with the hint under it on a phone) and Start share the row: same vertical band.
    const status = region().getByRole('status').element();
    const text = rect(status.parentElement!);
    expect(
      Math.abs(text.top + text.height / 2 - (rect(start).top + rect(start).height / 2))
    ).toBeLessThanOrEqual(2);
    expect(status.textContent).toBe('app-aaaa is paused.');
    // What starting it pauses is the button's description: shown inside the row on a phone (under
    // the state, within the row's band), visually hidden on a laptop (the tooltip carries it).
    const described = [...section.querySelectorAll('*')].filter(
      (el) => el.textContent === 'Starting it pauses app-bbbb.'
    );
    expect(described).toHaveLength(1);
    const hint = rect(described[0]);
    if (viewport === PHONE) {
      expect(hint.width, `the hint is not shown on a phone: ${report}`).toBeGreaterThan(40);
      expect(hint.top, report).toBeGreaterThanOrEqual(rect(status).bottom - 0.5);
      expect(hint.bottom, report).toBeLessThanOrEqual(rect(section).bottom + 0.5);
      expect(hint.right, report).toBeLessThanOrEqual(rect(start).left);
    } else {
      expect(hint.width * hint.height, `the hint shows on a laptop: ${report}`).toBeLessThanOrEqual(
        1
      );
    }
    await expect
      .element(region().getByRole('button', { name: 'Start app' }))
      .toHaveAccessibleDescription('Starting it pauses app-bbbb.');
  });

  test('a long app name truncates; "is paused." and Start stay whole, nothing overflows', async () => {
    await renderAtViewport(<Notice app={LONG_NAME} />, viewport);
    const section = region().element();
    const status = region().getByRole('status').element();
    const [name, rest] = [...status.children] as HTMLElement[];
    const start = region().getByRole('button', { name: 'Start app' }).element();
    const report = JSON.stringify({
      section: rect(section),
      name: [name.scrollWidth, name.clientWidth],
      rest: rect(rest),
      start: rect(start),
    });

    expect(rect(section).height, `not one row: ${report}`).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
    expect(status.textContent).toBe(`${LONG_NAME} is paused.`);
    expect(rest.textContent).toBe(' is paused.');
    expect(rect(rest).right, report).toBeLessThanOrEqual(rect(start).left);
    expect(rect(start).right, report).toBeLessThanOrEqual(rect(section).right + 0.5);
    expect(document.documentElement.scrollWidth, report).toBeLessThanOrEqual(viewport.width);
    if (viewport === PHONE)
      expect(name.scrollWidth, `the name is not truncated: ${report}`).toBeGreaterThan(
        name.clientWidth
      );
  });

  test('starting: "Starting…" takes the button\'s place in the same row', async () => {
    const screen = await renderAtViewport(<Notice pauses="app-bbbb" />, viewport);
    await expect.element(region().getByRole('button', { name: 'Start app' })).toBeVisible();
    // `render` is async: `result` is its promise.
    await (await screen.result).rerender(<Notice pauses="app-bbbb" starting canStart={false} />);
    await nextLayout();
    const section = region().element();
    expect(region().getByRole('status').element().textContent).toBe('Starting…');
    expect(region().getByRole('button').elements()).toHaveLength(0);
    expect(rect(section).height).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
  });

  test('slow to start: Check again, a 44px target in the same row, asks again', async () => {
    const onCheckAgain = vi.fn();
    await renderAtViewport(
      <Notice starting slow canStart={false} onCheckAgain={onCheckAgain} />,
      viewport
    );
    const section = region().element();
    const check = region().getByRole('button', { name: 'Check again' });
    expect(region().getByRole('status').element().textContent).toBe('app-aaaa is slow to start.');
    expect(rect(check.element()).height).toBeGreaterThanOrEqual(TAP_TARGET_PX);
    expect(rect(section).height).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
    await check.click();
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
  });

  test('a by-hand start: "Starting…" and the pending Start share the one row', async () => {
    // As the page has it right after the user presses Start: still paused, its start on the way.
    await renderAtViewport(<Notice pauses="app-bbbb" starting canStart pending />, viewport);
    const section = region().element();
    expect(region().getByRole('status').element().textContent).toBe('Starting…');
    const start = region().getByRole('button').element();
    expect(start.getAttribute('data-loading')).toBe('true');
    expect(rect(section).height).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
  });

  test('one tap on Start, with another app running, starts it at once', async () => {
    const onStart = vi.fn();
    await renderAtViewport(<Notice pauses="app-bbbb" onStart={onStart} />, viewport);
    const button = region()
      .getByRole('button', { name: 'Start app' })
      .element() as HTMLButtonElement;
    button.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true })
    );
    button.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', isPrimary: true })
    );
    button.click();
    expect(onStart).toHaveBeenCalledTimes(1);
    // Nothing was asked: the same button, the same state, and the row still one line.
    await expect.element(region().getByRole('button', { name: 'Start app' })).toBeVisible();
    expect(region().getByRole('status').element().textContent).toBe('app-aaaa is paused.');
    expect(rect(region().element()).height).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
  });

  test('long names on both sides: the name and the hint truncate, Start stays whole, one row', async () => {
    await renderAtViewport(<Notice app={LONG_NAME} pauses={LONG_NAME} />, viewport);
    const section = region().element();
    const start = region().getByRole('button', { name: 'Start app' }).element();
    const hint = [...section.querySelectorAll<HTMLElement>('*')].find(
      (el) => el.textContent === `Starting it pauses ${LONG_NAME}.`
    )!;
    const report = JSON.stringify({ section: rect(section), hint: rect(hint), start: rect(start) });
    expect(rect(section).height, `not one row: ${report}`).toBeLessThanOrEqual(ONE_ROW_MAX_PX);
    expect(rect(start).right, report).toBeLessThanOrEqual(rect(section).right + 0.5);
    expect(document.documentElement.scrollWidth, report).toBeLessThanOrEqual(viewport.width);
    if (viewport === PHONE) {
      expect(rect(hint).right, report).toBeLessThanOrEqual(rect(start).left);
      expect(hint.scrollWidth, `the hint is not truncated: ${report}`).toBeGreaterThan(
        hint.clientWidth
      );
    }
  });

  test('a failed start still says why, below the row', async () => {
    await renderAtViewport(<Notice error={new Error('boom')} />, viewport);
    const status = region().getByRole('status').element();
    const alert = region().getByRole('alert').element();
    expect(rect(alert).top).toBeGreaterThanOrEqual(rect(status).bottom);
  });
});
