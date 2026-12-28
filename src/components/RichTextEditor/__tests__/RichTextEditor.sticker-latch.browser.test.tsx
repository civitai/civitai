import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import '@mantine/tiptap/styles.layer.css';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import type { RichTextEditor as RichTextEditorType } from '~/components/RichTextEditor/RichTextEditorComponent';

/**
 * Every comment section mounts a rich-text editor with the sticker control. Owned stickers
 * (`user.getCosmetics`) and balances (`cosmetic.getStickerBalances`) feed only autocomplete and
 * the `:slug:` input rule, so they are fetched on first focus and stay on after it. The real editor, `useOwnedSticker` and tRPC hooks run; only the network is scripted.
 * The toolbar is shown, so its closed sticker picker is mounted too: "nothing before focus" covers
 * the editor's latch and the picker's together.
 *
 * "Stays on" is observable because the scripted client's `staleTime` is 0: a query that turned
 * off on blur and back on at the next focus would refetch, so a second request means the latch let go.
 */

const sent: string[] = [];
const answer = (path: string): unknown => {
  sent.push(path);
  if (path === 'user.getCosmetics') return { sticker: [] };
  if (path === 'cosmetic.getStickerBalances') return [];
  return undefined;
};
const reads = (path: string) => sent.filter((p) => p === path).length;

let RichTextEditor: typeof RichTextEditorType;
// The editor is a lazy chunk in the app; loaded up front so the waits below cover a render.
beforeAll(async () => {
  ({ RichTextEditor } = await import('~/components/RichTextEditor/RichTextEditorComponent'));
}, 30_000);

beforeEach(() => {
  sent.length = 0;
});

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function mountEditor(props: { autoFocus?: boolean } = {}) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <RichTextEditor includeControls={['sticker']} value="" {...props} />
    </ScriptedTrpcNetwork>,
    { user: { id: 1, username: 'tester' }, flags: { stickers: true } }
  );
  await expect.poll(() => document.querySelector('.ProseMirror')).not.toBeNull();
  // Long enough for the editor's mount effects to have run and re-rendered.
  await settle(300);
  return document.querySelector('.ProseMirror') as HTMLElement;
}

describe('comment editor sticker data', () => {
  test('is not requested while the editor has never been focused', async () => {
    await mountEditor();
    expect(reads('user.getCosmetics')).toBe(0);
    expect(reads('cosmetic.getStickerBalances')).toBe(0);
  });

  test('is requested on first focus, and once only across blur and refocus', async () => {
    const editor = await mountEditor();
    expect(reads('user.getCosmetics')).toBe(0);

    editor.focus();
    await expect.poll(() => reads('user.getCosmetics')).toBe(1);
    await expect.poll(() => reads('cosmetic.getStickerBalances')).toBe(1);

    editor.blur();
    await settle(200);
    editor.focus();
    await settle(300);
    expect(reads('user.getCosmetics')).toBe(1);
    expect(reads('cosmetic.getStickerBalances')).toBe(1);
  });

  test('is requested without a focus event when the editor opens focused', async () => {
    await mountEditor({ autoFocus: true });
    await expect.poll(() => reads('user.getCosmetics')).toBe(1);
    await expect.poll(() => reads('cosmetic.getStickerBalances')).toBe(1);
  });
});
