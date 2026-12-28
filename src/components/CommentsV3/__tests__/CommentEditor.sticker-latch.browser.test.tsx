import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import '@mantine/tiptap/styles.layer.css';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

/**
 * Every comment section mounts an editor, and the editor used to fetch the viewer's owned stickers
 * (`user.getCosmetics`) and their balances (`cosmetic.getStickerBalances`) on mount — two calls per
 * page view for every signed-in reader, almost none of whom write a comment. Both feed only
 * autocomplete and the `:slug:` input rule, which need the author in the editor, so the fetch now
 * waits for the first focus. This pins both halves: nothing enabled before focus, both enabled
 * after it. The real editor and the real `useOwnedSticker` run; only the network layer is a spy.
 */

const calls = vi.hoisted(() => ({
  cosmetics: [] as boolean[],
  balances: [] as boolean[],
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => ({ stickers: true }),
  useOptionalFeatureFlags: () => ({ stickers: true }),
}));
// The picker latches on its own open; this file measures the editor's latch alone.
vi.mock('~/components/Sticker/StickerPicker', () => ({ StickerPicker: () => null }));
vi.mock('../CommentSectionContext', () => ({
  useCommentSection: () => ({ byId: new Map(), borderless: false }),
}));
vi.mock('../useCommentMutations', () => ({
  useCommentMutations: () => ({ create: vi.fn(), edit: vi.fn(), saving: false }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const query = (sink: boolean[]) => ({
    useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
      sink.push(opts?.enabled ?? true);
      return { data: undefined, isLoading: false, isFetching: false };
    },
  });
  return {
    ...(await importOriginal<object>()),
    trpc: makeTrpcProxy({
      'user.getCosmetics': query(calls.cosmetics),
      'cosmetic.getStickerBalances': query(calls.balances),
    }),
  };
});

const { CommentEditor } = await import('../CommentComposer');

// The editor is a lazy chunk (next/dynamic); load it up front so the waits below cover a render.
beforeAll(async () => {
  await import('~/components/RichTextEditor/RichTextEditorComponent');
}, 30_000);

beforeEach(() => {
  calls.cosmetics.length = 0;
  calls.balances.length = 0;
});

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const last = (xs: boolean[]) => xs[xs.length - 1];

async function mountEditor(props: { autoFocus?: boolean } = {}) {
  renderWithProviders(<CommentEditor {...props} />, { user: { id: 1, username: 'tester' } });
  await vi.waitFor(() => expect(document.querySelector('.ProseMirror')).not.toBeNull());
  // Long enough for the editor's mount effects to have run and re-rendered.
  await settle(300);
  return document.querySelector('.ProseMirror') as HTMLElement;
}

describe('CommentEditor sticker data', () => {
  test('is not fetched while the editor has never been focused', async () => {
    await mountEditor();
    // Positive control: the hooks ran (the spy is reached), they were just held back.
    expect(calls.cosmetics.length).toBeGreaterThan(0);
    expect(calls.balances.length).toBeGreaterThan(0);
    expect(calls.cosmetics).not.toContain(true);
    expect(calls.balances).not.toContain(true);
  });

  test('is fetched once the editor is focused, and stays on after blur', async () => {
    const editor = await mountEditor();
    expect(calls.cosmetics).not.toContain(true);

    editor.focus();
    await vi.waitFor(() => {
      expect(last(calls.cosmetics)).toBe(true);
      expect(last(calls.balances)).toBe(true);
    });

    editor.blur();
    await settle(200);
    expect(last(calls.cosmetics)).toBe(true);
    expect(last(calls.balances)).toBe(true);
  });

  test('is fetched without a focus event when the editor opens focused', async () => {
    await mountEditor({ autoFocus: true });
    await vi.waitFor(() => {
      expect(last(calls.cosmetics)).toBe(true);
      expect(last(calls.balances)).toBe(true);
    });
  });
});
