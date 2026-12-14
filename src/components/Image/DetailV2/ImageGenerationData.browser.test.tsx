import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ReactElement } from 'react';
import type * as Trpc from '~/utils/trpc';

// Every measurement here is of padding and gaps, so both sheets have to be
// loaded or the geometry under test does not exist: Tailwind supplies the
// control's `px-2 py-1.5` and the header's `gap-3`, Mantine the Card padding.
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';

const generationData = {
  meta: { prompt: 'a cat' },
  resources: [],
  onSite: false,
};

// Both reads honour `enabled`, as React Query does, so a test can see which one a viewer sends.
const { fullQuery, publicQuery } = vi.hoisted(() => ({
  fullQuery: vi.fn(),
  publicQuery: vi.fn(),
}));
const answer = (data: unknown) => (_input: unknown, opts?: { enabled?: boolean }) =>
  opts?.enabled === false ? { data: undefined, isLoading: false } : { data, isLoading: false };

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof Trpc>()),
    trpc: makeTrpcProxy(
      {
        'image.getGenerationData': { useQuery: fullQuery },
        'image.getPublicProcessData': { useQuery: publicQuery },
        'image.removeResource': { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      { useUtils: () => ({ image: { getGenerationData: { setData: vi.fn() } } }) }
    ),
  };
});

import { ImageGenerationData } from './ImageGenerationData';
import { ImageProcess } from './ImageProcess';
import { ImageExternalMeta } from './ImageExternalMeta';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { renderWithProviders } from '../../../../test/component-setup';

beforeEach(() => {
  localStorage.removeItem('image-detail-section:generation-data');
  fullQuery.mockReset().mockImplementation(answer(generationData));
  publicQuery.mockReset().mockImplementation(answer(undefined));
});

async function renderPanel() {
  renderWithProviders(
    <div style={{ width: 400 }}>
      <ImageGenerationData imageId={1} collapsible />
    </div>,
    { user: { id: 1, isModerator: false } }
  );
  await vi.waitFor(() => {
    expect(copyControl()).toBeTruthy();
  });
}

function header() {
  return document.body.querySelector('[role="button"][aria-expanded]') as HTMLElement;
}

function copyControl() {
  return document.body.querySelector('[data-activity="copy:image-meta"]') as HTMLElement;
}

function isOpen() {
  return header().getAttribute('aria-expanded') === 'true';
}

// What a stray tap hits, rather than what the JSX suggests it hits — the
// control's own padding is half the fix, so dispatching at the element instead
// of at a coordinate would test nothing. Dispatched rather than `.click()`
// because the chevron is an SVGElement, which has no such method.
function clickAt(x: number, y: number, where: string) {
  const hit = document.elementFromPoint(x, y);
  expect(hit, `nothing at all ${where} (${x}, ${y})`).toBeTruthy();
  hit!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

// The fold is stored through Mantine's useLocalStorage, which lands the new
// value a frame or two after the click rather than in it — measured, the
// attribute still reads the old value on the line after `dispatchEvent`. The
// last test spends this same wait on a click that MUST collapse, so a settle
// grown too short fails there instead of quietly passing the probes below.
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// Reported 2026-09-22 (Freshdesk 73048, ClickUp 868m9eb7m): "You have to be
// precisely spot on to copy the gen data and not accidentally hide the
// section." COPY ALL is a text link inside the row that toggles the fold, so a
// near miss collapsed the panel — and the fold is stored per section, not per
// image, so one slip follows the reader onto every image they open next.
describe('COPY ALL in the collapsible Generation data header', () => {
  test('a click that misses it by a few pixels does not collapse the section', async () => {
    await renderPanel();

    // Read once, up front: a probe that collapsed the section would unmount the
    // control, and every rect taken after that is zero.
    const { left, right, top, bottom } = copyControl().getBoundingClientRect();
    const midX = (left + right) / 2;
    const midY = (top + bottom) / 2;
    const miss = 3;
    const probes: [string, number, number][] = [
      ['left of it', left - miss, midY],
      ['right of it', right + miss, midY],
      ['above it', midX, top - miss],
      ['below it', midX, bottom + miss],
      ['above and left of it', left - miss, top - miss],
      ['below and right of it', right + miss, bottom + miss],
    ];

    for (const [where, x, y] of probes) {
      clickAt(x, y, where);
      await settle();
      expect(isOpen(), `a click ${where} collapsed the section`).toBe(true);
    }
  });

  test('the control covers the full height of the header row', async () => {
    await renderPanel();

    // 16px of label in a 28px row before the fix, with the 6px above and below
    // it belonging to the toggle.
    expect(copyControl().getBoundingClientRect().height).toBeGreaterThanOrEqual(
      header().getBoundingClientRect().height
    );
  });

  // The control for the probes above: without it they pass against a header
  // that cannot collapse at all, or a settle that ends before the fold lands —
  // which is every way this file could be wired up wrong. The chevron end of
  // the row is deliberately still a toggle.
  test('the row still collapses when clicked away from the control', async () => {
    await renderPanel();

    const { right, top, bottom } = header().getBoundingClientRect();
    clickAt(right - 4, (top + bottom) / 2, 'on the chevron');
    await settle();

    expect(isOpen()).toBe(false);
  });
});

// `generationDataRequiresLogin`, given to the real provider as `_app` does. While it is on, the
// full read refuses a signed-out caller, so the panel sends no request for one and shows a
// sign-in prompt in its place; the tools/techniques and external-source cards render from the
// public read instead. Off, or signed in, nothing changes and no second request is sent.
const PROCESS = {
  tools: [{ id: 1, name: 'Upscaler', priority: 1, notes: null }],
  techniques: [{ id: 2, name: 'Inpainting', notes: null }],
  external: { source: { name: 'Studio' } },
  remixOfIds: [],
};
const LOGIN_ON = { generationDataRequiresLogin: true } as unknown as FeatureAccess;
const LOGIN_OFF = {} as FeatureAccess;
const enabledOf = (query: typeof fullQuery) => query.mock.calls.map(([, opts]) => opts?.enabled);

async function renderGated(
  ui: ReactElement,
  flags: FeatureAccess,
  user?: { id: number; isModerator: boolean }
) {
  return renderWithProviders(
    <FeatureFlagsProvider flags={flags}>{ui}</FeatureFlagsProvider>,
    user ? { user } : {}
  );
}

// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('Generation data with generationDataRequiresLogin', () => {
  beforeEach(() => {
    fullQuery.mockImplementation(
      answer({ ...PROCESS, meta: { prompt: 'a lighthouse at dusk' }, resources: [] })
    );
    publicQuery.mockImplementation(answer(PROCESS));
  });

  test('ON, signed out: no full request, a sign-in prompt instead of the prompt text', async () => {
    const { container } = await renderGated(<ImageGenerationData imageId={1} />, LOGIN_ON);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="generation-data-sign-in"]')).toBeTruthy();
    });
    expect(container.textContent).toContain('Sign in to see generation data');
    expect(container.textContent).not.toContain('a lighthouse at dusk');
    expect(enabledOf(fullQuery).length).toBeGreaterThan(0);
    expect(enabledOf(fullQuery).every((enabled) => enabled === false)).toBe(true);
  });

  test.each([
    ['OFF, signed out', LOGIN_OFF, undefined],
    ['ON, signed in', LOGIN_ON, { id: 1, isModerator: false }],
  ])('%s: the full request is sent and the prompt shows', async (_l, flags, user) => {
    const { container } = await renderGated(<ImageGenerationData imageId={1} />, flags, user);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('a lighthouse at dusk');
    });
    expect(container.querySelector('[data-testid="generation-data-sign-in"]')).toBeNull();
    expect(enabledOf(fullQuery).length).toBeGreaterThan(0);
    expect(enabledOf(fullQuery).every((enabled) => enabled === true)).toBe(true);
  });

  const cards = (
    <div>
      <ImageProcess imageId={1} />
      <ImageExternalMeta imageId={1} />
    </div>
  );

  test('ON, signed out: process and external cards render from the public read', async () => {
    const { container } = await renderGated(cards, LOGIN_ON);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Upscaler');
    });
    expect(container.textContent).toContain('Inpainting');
    expect(container.textContent).toContain('Studio');
    expect(enabledOf(fullQuery).length).toBeGreaterThan(0);
    expect(enabledOf(fullQuery).every((enabled) => enabled === false)).toBe(true);
    expect(enabledOf(publicQuery).length).toBeGreaterThan(0);
    expect(enabledOf(publicQuery).every((enabled) => enabled === true)).toBe(true);
  });

  test.each([
    ['OFF, signed out', LOGIN_OFF, undefined],
    ['ON, signed in', LOGIN_ON, { id: 7, isModerator: false }],
  ])('%s: process cards render from the full read; no public request', async (_l, flags, user) => {
    const { container } = await renderGated(cards, flags, user);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Upscaler');
    });
    expect(container.textContent).toContain('Studio');
    expect(enabledOf(fullQuery).length).toBeGreaterThan(0);
    expect(enabledOf(fullQuery).every((enabled) => enabled === true)).toBe(true);
    expect(enabledOf(publicQuery).length).toBeGreaterThan(0);
    expect(enabledOf(publicQuery).every((enabled) => enabled === false)).toBe(true);
  });
});
