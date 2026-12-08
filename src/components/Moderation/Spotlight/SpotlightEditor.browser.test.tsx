import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { SpotlightEditor } from '~/components/Moderation/Spotlight/SpotlightEditor';
import type { SpotlightRow } from '~/components/Moderation/Spotlight/spotlight.api';
import { SPOTLIGHT_RESOLVE_DEBOUNCE_MS } from '~/components/Moderation/Spotlight/useSpotlightLink';
import type { ResolvedSpotlight } from '~/server/schema/landing-spotlight.schema';

const row = (id: number, extra: Partial<SpotlightRow> = {}): SpotlightRow => ({
  id,
  position: id,
  enabled: false,
  title: `Row ${id}`,
  hook: null,
  isLaunch: false,
  entityType: 'Model',
  entityId: 100 + id,
  modelVersionId: null,
  articleId: null,
  coverImageId: null,
  createdById: 1,
  updatedAt: '2026-12-08T10:00:00.000Z',
  skipReason: null,
  heroPosition: null,
  thumbnail: null,
  ...extra,
});

const image = (id: number) => ({
  id,
  url: `cover-${id}`,
  type: 'image' as const,
  width: 512,
  height: 512,
  hash: null,
});
const model = (id: number, extra: Partial<ResolvedSpotlight> = {}): ResolvedSpotlight =>
  ({
    kind: 'model',
    entityType: 'Model',
    entityId: id,
    modelVersionId: null,
    name: `Model ${id}`,
    type: 'Checkpoint',
    status: 'Published',
    owner: { id: 1, username: 'civitai' },
    eligible: true,
    reasons: [],
    coverCandidates: [image(id * 10), image(id * 10 + 1)],
    ...extra,
  } as ResolvedSpotlight);

let rows: SpotlightRow[] = [];
let releaseWrite: (() => void) | null = null;
/** Answers a resolve call by the model id in its link; a test may hold one. */
let resolveModel: (id: number) => Promise<ResolvedSpotlight> = async (id) => model(id);
const fetchMock = vi.fn(async (url: string) => {
  if (url.includes('/list?')) return new Response(JSON.stringify({ items: rows }));
  if (url.includes('/resolve?')) {
    const link = new URL(url, 'http://test').searchParams.get('url') ?? '';
    const id = Number(/models\/(\d+)/.exec(link)?.[1]);
    return new Response(JSON.stringify(await resolveModel(id)));
  }
  // A write stays in flight until the test releases it.
  await new Promise<void>((resolve) => (releaseWrite = resolve));
  return new Response(JSON.stringify({ id: 1 }));
});

beforeEach(() => {
  rows = [];
  releaseWrite = null;
  resolveModel = async (id) => model(id);
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  dialogStore.closeAll();
  releaseWrite?.();
  vi.unstubAllGlobals();
});

describe('SpotlightEditor', () => {
  test('marks the rows on the hero by place, and a live passing row that does not fit', async () => {
    rows = [
      row(1, { enabled: true, heroPosition: 1 }),
      row(2, { enabled: true }),
      row(3, { enabled: true, skipReason: 'model not found' }),
      row(4),
    ];
    await renderWithProviders(<SpotlightEditor />);

    await expect.element(page.getByText('On hero #1')).toBeVisible();
    expect(page.getByText(/^On hero #/).elements()).toHaveLength(1);
    // Only row 2: row 3 fails its checks and row 4 is off.
    expect(page.getByText('Live, past the 7th').elements()).toHaveLength(1);
    await expect.element(page.getByText('Would not show: model not found')).toBeVisible();
  });

  test("a write shows loading on that row's control only, and holds every other write", async () => {
    rows = [row(1), row(2)];
    await renderWithProviders(<SpotlightEditor />);
    const enable = page.getByRole('button', { name: 'Enable' });
    await expect.element(enable.nth(1)).toBeVisible();

    await enable.nth(1).click();

    await expect.element(enable.nth(1)).toHaveAttribute('data-loading', 'true');
    expect(enable.nth(0).element().hasAttribute('data-loading')).toBe(false);
    expect(enable.nth(0).element()).toBeDisabled();
    expect(page.getByRole('button', { name: 'Move down' }).nth(0).element()).toBeDisabled();
    const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(url).toBe('/api/mod/landing-spotlight/enable');
    expect(JSON.parse(String(init.body))).toEqual({ id: 2, updatedAt: row(2).updatedAt });

    releaseWrite?.();
    await expect.element(enable.nth(1)).not.toHaveAttribute('data-loading');
    await expect.element(enable.nth(0)).toBeEnabled();
  });

  const linkInput = () => page.getByRole('textbox', { name: 'Model link' });
  const addButton = () => page.getByRole('dialog').getByRole('button', { name: 'Add' });
  const renderWithDialogs = () =>
    renderWithProviders(
      <>
        <SpotlightEditor />
        <DialogProvider />
      </>
    );
  /** A paste: the event the editor resolves on at once, then the text it puts in the input. */
  const paste = async (text: string) => {
    const input = linkInput().element() as HTMLInputElement;
    const clipboardData = new DataTransfer();
    clipboardData.setData('text', text);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
    await linkInput().fill(text);
  };

  test('keeps Add off until the linked model can be featured and a cover is picked, then sends its ids', async () => {
    resolveModel = async (id) =>
      id === 5
        ? model(5, { eligible: false, reasons: ['model not owned by the official account'] })
        : model(id, { modelVersionId: 77 });
    await renderWithDialogs();
    await page.getByRole('button', { name: 'Add' }).click();

    await linkInput().fill('https://civitai.com/models/5');
    await expect.element(page.getByText('model not owned by the official account')).toBeVisible();
    await page.getByRole('button', { name: 'Cover 50' }).click();
    await expect
      .element(page.getByRole('button', { name: 'Cover 50' }))
      .toHaveAttribute('aria-pressed', 'true');
    expect(addButton().element()).toBeDisabled();

    await paste('https://civitai.green/models/6/slug?modelVersionId=77');
    await expect.element(page.getByText('Can be featured')).toBeVisible();
    // The title takes the model's name; with no cover picked, Add stays off.
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Model 6');
    expect(addButton().element()).toBeDisabled();

    await page.getByRole('button', { name: 'Cover 61' }).click();
    await expect.element(addButton()).toBeEnabled();
    await addButton().click();

    const create = () => fetchMock.mock.calls.find(([url]) => String(url).endsWith('/create'));
    await vi.waitFor(() => expect(create()).toBeDefined());
    const [, init] = create() as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      surface: 'Models',
      entityType: 'Model',
      title: 'Model 6',
      hook: null,
      entityId: 6,
      modelVersionId: 77,
      coverImageId: 61,
      articleId: null,
      isLaunch: false,
    });
  });

  test('filling the title from the link settles: no update loop', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      await renderWithDialogs();
      await page.getByRole('button', { name: 'Add' }).click();
      await linkInput().fill('https://civitai.com/models/6');
      await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Model 6');
      await new Promise((resolve) => setTimeout(resolve, 300));

      const loops = errors.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('Maximum update depth'))
      );
      expect(loops).toHaveLength(0);
    } finally {
      errors.mockRestore();
    }
  });

  test('an older link answering after a newer one does not replace it', async () => {
    let releaseOlder: (() => void) | null = null;
    resolveModel = async (id) => {
      if (id === 5) await new Promise<void>((resolve) => (releaseOlder = resolve));
      return model(id);
    };
    await renderWithDialogs();
    await page.getByRole('button', { name: 'Add' }).click();

    await linkInput().fill('https://civitai.com/models/5');
    await vi.waitFor(() => expect(releaseOlder).not.toBeNull());
    await paste('https://civitai.com/models/6');
    await expect.element(page.getByText('Model 6', { exact: true })).toBeVisible();

    releaseOlder!();
    // Let the older answer land before reading the preview again.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(page.getByText('Model 6', { exact: true }).elements()).toHaveLength(1);
    expect(page.getByText('Model 5', { exact: true }).elements()).toHaveLength(0);
  });

  test("edit opens on the row's own link and cover, and checks it again at once", async () => {
    rows = [row(1, { entityId: 6, modelVersionId: 77, coverImageId: 60 })];
    // Debounce timers never fire here, so a resolve can only come from the open link itself.
    const realSetTimeout = globalThis.setTimeout;
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((handler: TimerHandler, ms?: number, ...args: unknown[]) =>
        ms === SPOTLIGHT_RESOLVE_DEBOUNCE_MS
          ? 0
          : realSetTimeout(handler, ms, ...args)) as typeof setTimeout);
    try {
      await renderWithProviders(<SpotlightEditor />);
      await page.getByRole('button', { name: 'Edit' }).click();

      await expect
        .element(linkInput())
        .toHaveValue('https://civitai.com/models/6?modelVersionId=77');
      const resolved = () =>
        fetchMock.mock.calls.some(([url]) => String(url).includes('/resolve?'));
      await vi.waitFor(() => expect(resolved()).toBe(true));
    } finally {
      timers.mockRestore();
    }
    await expect
      .element(page.getByRole('button', { name: 'Cover 60' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect.element(page.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
