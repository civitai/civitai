import JSZip from 'jszip';
import { describe, expect, test, vi } from 'vitest';
import type { AssistantListing } from '@civitai/app-assistant';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import {
  NEXT_PIECE_MESSAGE,
  createListingCards,
} from '~/components/Apps/AppAssistant/assistantListing';
import {
  NAME_TAKEN,
  sendForReview,
  submitBundleFromExport,
} from '~/components/Apps/AppAssistant/assistantSubmit';

/**
 * The store listing card in App Assistant's chat, drawn by the page from civitai's read of the
 * listing: never from what the assistant wrote (a user was told a cover was "offered, not made"
 * after it had been put on the listing). Read again once as a chat loads, so an old card never shows
 * a stale status; redrawn by every later read of the same app.
 */

const APP = 'trending-ecosystems';

const listing = (over: Partial<AssistantListing> = {}): AssistantListing => ({
  app: APP,
  listingId: 'apl_card',
  name: 'Trending Ecosystems',
  tagline: 'Rising this week',
  status: 'draft',
  iconImage: null,
  coverImage: null,
  problems: [],
  approvedBefore: false,
  ...over,
});

const showCall = (read: AssistantListing, note = 'The cover was offered, but not made.') => ({
  name: 'show_listing',
  input: {},
  state: 'done' as const,
  output: { listing: read, note },
});

const piece = (card: HTMLElement, key: string) =>
  card.querySelector(`[data-piece="${key}"]`)?.getAttribute('data-present');
const status = (card: HTMLElement) =>
  card.querySelector('[data-testid="app-assistant-listing-status"]')?.textContent;
const href = (card: HTMLElement) =>
  card
    .querySelector<HTMLAnchorElement>('[data-testid="app-assistant-listing-link"]')
    ?.getAttribute('href');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function cards(
  refreshed: AssistantListing | null = null,
  extra: { tell?: (t: string) => void } = {}
) {
  const refresh = vi.fn(async (_app: string) => refreshed);
  return { refresh, cards: createListingCards({ refresh, openApp: () => APP, ...extra }) };
}

describe('the listing card shows each piece as civitai read it', () => {
  test('a cover civitai has is shown present, whatever the reply said', async () => {
    const { cards: c } = cards();
    const card = c.render(
      showCall(listing({ problems: [{ code: 'missing-icon', blocking: true }] }))
    )!;
    // The note the model was given says the cover was not made: the card does not read it.
    expect(piece(card, 'cover')).toBe('true');
    expect(piece(card, 'icon')).toBe('false');
    expect(card.textContent).toContain('✗ Icon (required)');
    expect(card.textContent).not.toContain('offered');
  });

  test('a card from an earlier visit is read again once, and shows what civitai has now', async () => {
    // Saved with no cover and "In review"; the listing has since got a cover and been approved.
    const now = listing({ status: 'approved' });
    const { refresh, cards: c } = cards(now);
    const old = listing({
      status: 'in_review',
      problems: [{ code: 'missing-cover', blocking: true }],
    });
    const first = c.render(showCall(old))!;
    const second = c.render(showCall({ ...old }, 'another saved card'))!;
    expect(status(first)).toBe('In review');
    expect(piece(first, 'cover')).toBe('false');
    await flush();
    // One read for the app, shared by both of its cards: nothing polls.
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(APP);
    for (const card of [first, second]) {
      expect(status(card)).toBe('Approved');
      expect(piece(card, 'cover')).toBe('true');
    }
  });

  test('a new show_listing read redraws every card of the app (the user asked "is it done?")', async () => {
    const { cards: c } = cards();
    const card = c.render(showCall(listing({ status: 'in_review' })))!;
    await flush();
    c.onToolResult({
      name: 'show_listing',
      input: {},
      output: { listing: listing({ status: 'rejected' }), note: '' },
      isError: false,
    });
    expect(status(card)).toBe('Rejected');
  });
});

describe('status and click target', () => {
  // The card is the preview until approval: it links only to the public store page, once approved
  // (operator decision on #12500 Q1). A draft's edit page has no Media tab to send anyone to.
  test.each([
    ['draft', 'Draft', null],
    ['in_review', 'In review', null],
    ['rejected', 'Rejected', null],
    ['removed', 'Unpublished', null],
    ['approved', 'Approved', `/apps/store-preview/${APP}`],
  ] as const)('%s reads %s and links to %s', (state, label, target) => {
    const { cards: c } = cards();
    const card = c.render(showCall(listing({ status: state })))!;
    expect(status(card)).toBe(label);
    expect(href(card) ?? null).toBe(target);
    expect(card.querySelectorAll('a').length).toBe(target ? 1 : 0);
  });

  test('a blocked image is replaced through App Assistant, not a page to visit', () => {
    const { cards: c } = cards();
    const card = c.render(
      showCall(listing({ problems: [{ code: 'blocked-media', blocking: true }] }))
    )!;
    expect(card.querySelector('[role="alert"]')?.textContent).toBe(
      '✗ An image on your listing was blocked by the scan: ask App Assistant for a new icon, cover or screenshots to replace it.'
    );
  });
});

describe('the next piece, in order', () => {
  test('one press asks App Assistant for the first missing piece, required ones first', () => {
    const tell = vi.fn();
    const { cards: c } = cards(null, { tell });
    const card = c.render(
      showCall(
        listing({
          problems: [
            { code: 'no-screenshots', blocking: false },
            { code: 'missing-cover', blocking: true },
            { code: 'missing-icon', blocking: true },
          ],
        })
      )
    )!;
    const next = card.querySelector<HTMLButtonElement>(
      '[data-testid="app-assistant-listing-next"]'
    )!;
    expect(next.textContent).toBe('Next: Icon');
    next.click();
    next.click();
    expect(tell.mock.calls).toEqual([[NEXT_PIECE_MESSAGE.icon]]);
  });

  test('nothing to press while the listing waits for a moderator', () => {
    const { cards: c } = cards(null, { tell: vi.fn() });
    const card = c.render(
      showCall(
        listing({ status: 'in_review', problems: [{ code: 'no-screenshots', blocking: false }] })
      )
    )!;
    expect(card.querySelector('[data-testid="app-assistant-listing-next"]')).toBeNull();
  });
});

describe('the Submit for review card shows the listing that goes in', () => {
  const SANDBOX = 'sbx-0123456789ab';
  const MANIFEST = { blockId: APP, name: 'Trending Ecosystems', version: '0.1.0' };
  const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
  const conv = { conversationId: 'c', reply: 1 };

  async function exported(): Promise<Blob> {
    const zip = new JSZip();
    zip.file(`${APP}/block.manifest.json`, JSON.stringify(MANIFEST));
    zip.file(`${APP}/src/main.ts`, 'export {};');
    return zip.generateAsync({ type: 'blob' });
  }

  test('its checklist before the press, and the listing In review after it', async () => {
    let current = listing({ listingId: 'apl_submit' });
    const read = vi.fn(async () => current);
    const refresh = vi.fn(async () => current);
    // The route also answers what the listing lacks, as it always has.
    const send = vi.fn(async () => ({
      publishRequestId: 'pubreq_1',
      slug: APP,
      version: '0.1.0',
      listing: {
        approvalBlocked: false,
        nextStep: null,
        required: [],
        recommended: ['No screenshots (recommended, optional)'],
        problems: [{ code: 'no-screenshots' as const, blocking: false }],
      },
    }));
    const followUp = vi.fn(async () => true);
    const gate = createAssistantGate({
      currentApp: () => SANDBOX,
      openApp: () => null,
      submit: {
        prepare: async () => submitBundleFromExport(await exported(), APP),
        send,
        followUp,
      },
      listing: {
        deps: {
          currentApp: () => APP,
          read,
          manifest: async () => ({ description: 'Trending this week' }),
        },
        refresh,
      },
    });
    const allow = (name: string, input: unknown = {}) => gate.beforeToolCall(name, input, conv);
    const items = [{ label: 'Trending list', done: true }];
    await allow('set_checklist', { items });
    gate.onToolResult({
      name: 'set_checklist',
      input: { items },
      output: await gate.tools.set_checklist.execute({ items }, ctx),
      isError: false,
    });
    for (const [name, input, output] of [
      ['sandbox__preview_check', {}, 'render: ok'],
      ['sandbox__run_command', { command: `cd ${APP} && npm test` }, 'exit_code: 0'],
      ['sandbox__run_command', { command: `cd ${APP} && npx tsc --noEmit` }, 'exit_code: 0'],
    ] as const) {
      await allow(name, input);
      gate.onToolResult({ name, input, output, isError: false });
    }
    await allow('report_ready', { data: 'civitai' });
    const ready = await gate.tools.report_ready.execute({ data: 'civitai' }, ctx);
    gate.onToolResult({
      name: 'report_ready',
      input: { data: 'civitai' },
      output: ready,
      isError: false,
    });
    // report_ready's card carries the listing draft it made.
    const readyCard = gate.tools.report_ready.render?.({
      name: 'report_ready',
      input: {},
      state: 'done',
      output: ready,
    }) as HTMLElement;
    expect(
      readyCard.querySelector('[data-testid="app-assistant-listing-checklist"]')
    ).not.toBeNull();

    await allow('submit_for_review');
    const offer = await gate.tools.submit_for_review.execute({}, ctx);
    gate.onToolResult({ name: 'submit_for_review', input: {}, output: offer, isError: false });
    const card = gate.tools.submit_for_review.render?.({
      name: 'submit_for_review',
      input: {},
      state: 'done',
      output: offer,
    }) as HTMLElement;
    await vi.waitFor(() =>
      expect(
        [...card.querySelectorAll('button')].some((b) => b.textContent === 'Submit for review')
      ).toBe(true)
    );
    const listed = card.querySelector('[data-testid="app-assistant-listing-card"]') as HTMLElement;
    expect(listed).not.toBeNull();
    for (const key of ['icon', 'cover', 'description']) expect(piece(listed, key)).toBe('true');

    current = listing({ listingId: 'apl_submit', status: 'in_review' });
    [...card.querySelectorAll('button')]
      .find((b) => b.textContent === 'Submit for review')!
      .click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const sent = card.querySelector('[data-testid="app-assistant-listing-card"]') as HTMLElement;
      expect(status(sent)).toBe('In review');
    });
    // The listing card replaces the old post-submit follow-up, which said the same thing
    // differently while the listing waits for review (#12500 D1).
    expect(card.querySelector('[data-testid="app-assistant-submit-listing-follow-up"]')).toBeNull();
    expect(
      card.querySelector('[data-testid="app-assistant-submit-listing-recommended"]')
    ).toBeNull();
    expect(card.textContent).not.toContain('Help me finish the listing');
  });
});

describe('a submit refused for a name another user’s listing holds (#12500 R1)', () => {
  test('reads as the same way out as an app owned by another account: a new name', async () => {
    const zip = new JSZip();
    zip.file(
      `${APP}/block.manifest.json`,
      JSON.stringify({ blockId: APP, name: 'T', version: '0.1.0' })
    );
    const prepared = await submitBundleFromExport(await zip.generateAsync({ type: 'blob' }), APP);
    const refused = await sendForReview(prepared, async () =>
      Response.json(
        {
          message: `store slug "${APP}" is already taken by another store listing; choose a different blockId`,
        },
        { status: 400 }
      )
    ).catch((error: Error) => error.message);
    expect(refused).toBe(NAME_TAKEN);
  });
});
