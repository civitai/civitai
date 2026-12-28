import { describe, expect, test, vi } from 'vitest';
import { UPDATE_LISTING_TEXT, createListingTextTools } from '@civitai/app-assistant';
import type { ChatToolCall } from '@civitai/components-chat/civitai-chat';
import {
  LISTING_TEXT_CATEGORY_NOTE,
  LISTING_TEXT_CHANGED,
  LISTING_TEXT_DONE,
  LISTING_TEXT_DONE_IN_REVIEW,
  LISTING_TEXT_IN_REVIEW_NOTE,
  LISTING_TEXT_FAILED,
  LISTING_TEXT_NOT_LIVE,
  LISTING_TEXT_REFUSED,
  LISTING_TEXT_REPOSITORY_NOTE,
  LISTING_TEXT_REVIEW_NOTE,
  LISTING_TEXT_UNKNOWN_REVIEW_NOTE,
  createListingTextCards,
  type ManifestFiles,
} from '~/components/Apps/AppAssistant/assistantListingText';

/**
 * The "listing text" card: the assistant's `update_listing_text` call only offers; the card reads
 * the open app's block.manifest.json, shows each old and new value, and only the user's press writes
 * the file. A value a submit would refuse is refused on the card and never written.
 */

const APP = 'pixel-garden';
const MANIFEST = {
  blockId: APP,
  name: 'Pixel Garden',
  version: '1.2.0',
  description: 'Old description',
  tagline: 'Old line',
  scopes: ['models:read'],
};

/** The app's block.manifest.json, in memory: what the sandbox's read_file and write_file reach. */
function sandboxFiles(initial: Record<string, unknown> = MANIFEST) {
  const state = { text: JSON.stringify(initial, null, 2) };
  const files = {
    read: vi.fn(async (app: string) => {
      expect(app).toBe(APP);
      return state.text;
    }),
    write: vi.fn(async (app: string, text: string) => {
      expect(app).toBe(APP);
      state.text = text;
    }),
  } satisfies ManifestFiles;
  return { files, state, manifest: () => JSON.parse(state.text) as Record<string, unknown> };
}

let offers = 0;
/**
 * The offer for `changes`: from the tool, or with `unchecked` as an older runner's tool made it,
 * before the tool refused a category itself, so only the card stands between it and the file.
 */
function offerCall(changes: Record<string, string>, unchecked = false) {
  const id = `offer-${++offers}`;
  const tool = createListingTextTools({ current: () => APP, nextId: () => id })[
    UPDATE_LISTING_TEXT
  ]!;
  const output = unchecked
    ? { awaitsUser: true, listingText: id, app: APP, changes, note: '' }
    : tool.execute(changes);
  const call = {
    id: `call-${id}`,
    name: UPDATE_LISTING_TEXT,
    input: changes,
    output,
    state: 'done',
  } as unknown as ChatToolCall;
  return { call, result: { name: UPDATE_LISTING_TEXT, input: changes, output, isError: false } };
}

function liveCard(
  changes: Record<string, string>,
  sandbox = sandboxFiles(),
  opts: {
    unchecked?: boolean;
    openApp?: string | null;
    onSaved?: (app: string, saved: { versionInReview: boolean | null }) => void;
    versionInReview?: (app: string) => Promise<boolean>;
  } = {}
) {
  const cards = createListingTextCards({
    openApp: () => (opts.openApp === undefined ? APP : opts.openApp),
    files: sandbox.files,
    onSaved: opts.onSaved,
    versionInReview: opts.versionInReview,
  });
  const { call, result } = offerCall(changes, opts.unchecked);
  cards.onToolResult(result);
  const el = cards.render(call);
  expect(el).toBeDefined();
  document.body.replaceChildren(el!);
  return el!;
}

const button = (el: HTMLElement) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent === 'Save to block.manifest.json');
const field = (el: HTMLElement, name: string, which: 'old' | 'new') =>
  el.querySelector(`[data-testid="app-assistant-listing-text-${name}-${which}"]`)?.textContent;

const ALL_FIVE = {
  description: 'Grow and trade pixel plants with friends.',
  tagline: 'Grow pixel plants',
  category: 'games',
  repository: 'https://github.com/someone/pixel-garden',
  bugs: 'https://example.com/pixel-garden/help',
};

describe('update_listing_text card', () => {
  test('shows each old and new value, and writes nothing until the press', async () => {
    const sandbox = sandboxFiles();
    const onSaved = vi.fn();
    const el = liveCard(ALL_FIVE, sandbox, { onSaved });
    await expect.poll(() => button(el)).toBeDefined();
    expect(field(el, 'description', 'old')).toBe('Now: Old description');
    expect(field(el, 'description', 'new')).toBe(`New: ${ALL_FIVE.description}`);
    expect(field(el, 'tagline', 'old')).toBe('Now: Old line');
    expect(field(el, 'tagline', 'new')).toBe('New: Grow pixel plants');
    expect(field(el, 'category', 'old')).toBe('Now: (not set)');
    expect(field(el, 'repository', 'new')).toBe(`New: ${ALL_FIVE.repository}`);
    expect(field(el, 'bugs', 'old')).toBe('Now: (not set)');
    expect(el.textContent).toContain(LISTING_TEXT_REVIEW_NOTE);
    expect(el.textContent).toContain(LISTING_TEXT_CATEGORY_NOTE);
    expect(el.textContent).toContain(LISTING_TEXT_REPOSITORY_NOTE);
    // Shown, read, and nothing written: the press is the only write.
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE);
    expect(sandbox.files.write).toHaveBeenCalledOnce();
    expect(sandbox.manifest()).toEqual({ ...MANIFEST, ...ALL_FIVE });
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(APP, { versionInReview: null });
    expect(button(el)).toBeUndefined();
  });

  test('each key alone goes through the same press, and only that key changes', async () => {
    for (const [key, value] of Object.entries(ALL_FIVE)) {
      const sandbox = sandboxFiles();
      const el = liveCard({ [key]: value }, sandbox);
      await expect.poll(() => button(el)).toBeDefined();
      button(el)!.click();
      await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE);
      expect(sandbox.manifest()).toEqual({ ...MANIFEST, [key]: value });
    }
  });

  test('with a version waiting for review, the card says the text goes in with the next submit, which replaces it', async () => {
    const onSaved = vi.fn();
    const el = liveCard({ tagline: 'Grow pixel plants' }, sandboxFiles(), {
      onSaved,
      versionInReview: async () => true,
    });
    await expect.poll(() => button(el)).toBeDefined();
    expect(el.textContent).toContain(LISTING_TEXT_IN_REVIEW_NOTE);
    expect(el.textContent).not.toContain(LISTING_TEXT_REVIEW_NOTE);
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE_IN_REVIEW);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(APP, { versionInReview: true });
  });

  test('a submit sent after the card loaded is heard at the press', async () => {
    const onSaved = vi.fn();
    let inReview = false;
    const el = liveCard({ tagline: 'Grow pixel plants' }, sandboxFiles(), {
      onSaved,
      versionInReview: async () => inReview,
    });
    await expect.poll(() => button(el)).toBeDefined();
    expect(el.textContent).toContain(LISTING_TEXT_REVIEW_NOTE);
    inReview = true;
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE_IN_REVIEW);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(APP, { versionInReview: true });
  });

  test('with no version waiting, or when that cannot be read, the card says so', async () => {
    const none = liveCard({ tagline: 'Grow pixel plants' }, sandboxFiles(), {
      versionInReview: async () => false,
    });
    await expect.poll(() => button(none)).toBeDefined();
    expect(none.textContent).toContain(LISTING_TEXT_REVIEW_NOTE);
    expect(none.textContent).not.toContain(LISTING_TEXT_UNKNOWN_REVIEW_NOTE);
    const unread = liveCard({ tagline: 'Grow pixel plants' }, sandboxFiles(), {
      versionInReview: async () => {
        throw new Error('unreachable');
      },
    });
    await expect.poll(() => button(unread)).toBeDefined();
    expect(unread.textContent).toContain(LISTING_TEXT_UNKNOWN_REVIEW_NOTE);
  });

  test('the category and repository notes show only when those keys change', async () => {
    const el = liveCard({ tagline: 'Grow pixel plants' });
    await expect.poll(() => button(el)).toBeDefined();
    expect(el.textContent).toContain(LISTING_TEXT_REVIEW_NOTE);
    expect(el.textContent).not.toContain(LISTING_TEXT_CATEGORY_NOTE);
    expect(el.textContent).not.toContain(LISTING_TEXT_REPOSITORY_NOTE);
  });

  test('a value a submit would refuse is refused on the card, with the reason, and never written', async () => {
    const sandbox = sandboxFiles();
    const el = liveCard(
      {
        tagline: 'x'.repeat(141),
        category: 'not-a-category',
        repository: 'https://example.com/someone/pixel-garden',
      },
      sandbox,
      // The tool now refuses this category itself; an older runner's offer still reaches the card.
      { unchecked: true }
    );
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_REFUSED);
    expect(el.textContent).toContain('Tagline: tagline must be ≤140 chars');
    expect(el.textContent).toContain('Category: category must be one of ');
    expect(el.textContent).toContain(
      'Source repository: repository host "example.com" is not an accepted source host'
    );
    expect(button(el)).toBeUndefined();
    expect(sandbox.files.write).not.toHaveBeenCalled();
  });

  test('a failed write is reported, nothing is said to the assistant, and the button comes back', async () => {
    const sandbox = sandboxFiles();
    sandbox.files.write.mockRejectedValueOnce(new Error('write_file failed'));
    const onSaved = vi.fn();
    const el = liveCard({ tagline: 'Grow pixel plants' }, sandbox, { onSaved });
    await expect.poll(() => button(el)).toBeDefined();
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_FAILED);
    expect(sandbox.manifest()).toEqual(MANIFEST);
    expect(onSaved).not.toHaveBeenCalled();
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE);
    expect(sandbox.manifest()).toEqual({ ...MANIFEST, tagline: 'Grow pixel plants' });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  test('a file changed since the card was shown is not overwritten until pressed again', async () => {
    const sandbox = sandboxFiles();
    const el = liveCard({ tagline: 'Grow pixel plants' }, sandbox);
    await expect.poll(() => button(el)).toBeDefined();
    sandbox.state.text = JSON.stringify({ ...MANIFEST, tagline: 'Edited meanwhile' });
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_CHANGED);
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expect(field(el, 'tagline', 'old')).toBe('Now: Edited meanwhile');
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(LISTING_TEXT_DONE);
    expect(sandbox.manifest()).toEqual({ ...MANIFEST, tagline: 'Grow pixel plants' });
  });

  test('an offer from a saved chat, or for an app that is not open, has no button', async () => {
    const sandbox = sandboxFiles();
    const cards = createListingTextCards({ openApp: () => APP, files: sandbox.files });
    const saved = cards.render(offerCall({ tagline: 'Grow pixel plants' }).call)!;
    expect(saved.textContent).toContain(LISTING_TEXT_NOT_LIVE);
    expect(button(saved)).toBeUndefined();

    const other = liveCard({ tagline: 'Grow pixel plants' }, sandbox, { openApp: 'other-app' });
    await expect.poll(() => other.textContent).toContain('which is not the app open now');
    expect(button(other)).toBeUndefined();
    expect(sandbox.files.read).not.toHaveBeenCalled();
    expect(sandbox.files.write).not.toHaveBeenCalled();
  });
});
