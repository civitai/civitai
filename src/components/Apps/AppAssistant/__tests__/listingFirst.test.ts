import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GENERATE_APP_COVER,
  REPORT_READY,
  SET_CHECKLIST,
  SHOW_LISTING,
  SUBMIT_FOR_REVIEW,
  createGateCore,
  createShowListingTool,
  LISTING_READ_TIMEOUT_MS,
  listingManifestTextOf,
  readOpenAppListing,
  listingPieces,
  type AssistantListing,
  type AssistantListingAnswer,
  type AssistantListingDeps,
  type ListingManifestText,
  type ListingProblemCode,
} from '@civitai/app-assistant';

/**
 * Listing first, then submit (operator decision, 2026-12-14): App Assistant completes the app's
 * store listing BEFORE it offers Submit for review, and judges each piece of it only from civitai's
 * own read of the listing, made at the moment it is asked, never from what the assistant said or
 * which tools it called. Driven through the shared gate (`createGateCore`), which the page and the
 * server runner both run.
 */

const APP = 'trending-ecosystems';
const ctx = { conversationId: 'conv-1', reply: 1 };

/** A listing with every piece: the shape civitai's read answers. */
const complete = (over: Partial<AssistantListing> = {}): AssistantListing => ({
  app: APP,
  listingId: 'apl_complete',
  name: 'Trending Ecosystems',
  tagline: 'What is rising this week',
  status: 'draft',
  iconImage: 'icon-key',
  coverImage: 'cover-key',
  problems: [],
  approvedBefore: false,
  ...over,
});

/** The listing civitai reads now; a test changes it between calls, as a user's press would. */
function server(initial: AssistantListingAnswer) {
  const state: { listing: AssistantListingAnswer; manifest: ListingManifestText | null } = {
    listing: initial,
    manifest: { name: 'Trending Ecosystems', description: 'x' },
  };
  const read = vi.fn<AssistantListingDeps['read']>(async () => state.listing);
  const deps: AssistantListingDeps = {
    currentApp: () => APP,
    read,
    manifest: async () => state.manifest,
  };
  return { state, read, deps };
}

/** A gate whose app passed every check report_ready asks for, and report_ready itself. */
async function readyGate(deps: AssistantListingDeps) {
  const gate = createGateCore({ listing: deps });
  const allow = (name: string, input: unknown = {}) => gate.beforeToolCall(name, input, ctx);
  const items = [{ label: 'Trending list', done: true }];
  await allow(SET_CHECKLIST, { items });
  const shown = await gate.tools[SET_CHECKLIST].execute({ items });
  gate.onToolResult({ name: SET_CHECKLIST, input: { items }, output: shown, isError: false });
  for (const [name, input, output] of [
    ['sandbox__preview_check', {}, 'render: ok'],
    ['sandbox__run_command', { command: `cd ${APP} && npm test` }, 'exit_code: 0'],
    ['sandbox__run_command', { command: `cd ${APP} && npx tsc --noEmit` }, 'exit_code: 0'],
  ] as const) {
    await allow(name, input);
    gate.onToolResult({ name, input, output, isError: false });
  }
  const input = { data: 'civitai' };
  expect(await allow(REPORT_READY, input)).toEqual({ allow: true });
  const ready = (await gate.tools[REPORT_READY].execute(input)) as Record<string, unknown>;
  gate.onToolResult({ name: REPORT_READY, input, output: ready, isError: false });
  return { gate, ready };
}

/** submit_for_review as a reply calls it: the gate, then the tool. Its refusal, or its offer. */
async function submit(gate: Awaited<ReturnType<typeof readyGate>>['gate']) {
  const decision = await gate.beforeToolCall(SUBMIT_FOR_REVIEW, {}, ctx);
  if (decision && 'refuse' in decision) return { refused: decision.refuse };
  try {
    return { offer: (await gate.tools[SUBMIT_FOR_REVIEW].execute({})) as Record<string, unknown> };
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

describe('report_ready makes the listing draft, before any submit', () => {
  it('reads the listing with ensure (the draft is made), and carries it to the card', async () => {
    const { read, deps } = server(
      complete({ problems: [{ code: 'missing-icon', blocking: true }] })
    );
    const { ready } = await readyGate(deps);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(
      APP,
      { ensure: true, manifest: { name: 'Trending Ecosystems', description: 'x' } },
      // The read's own signal: aborted by the caller's, or by the read's bound.
      expect.any(AbortSignal)
    );
    expect(ready).toMatchObject({ ready: true, listing: { listingId: 'apl_complete' } });
    expect(ready.listingNote).toBe(
      [
        "The user sees a card with each piece of the app's store listing, as Civitai has it now. Still needed, in this order (each with its fix):",
        '- an icon (required) [set_app_icon]',
        'The card offers the user the first missing piece with its Next button, then each next one in this order: do not offer these pieces with ask_choice yourself. You may explain what is missing, and when the user asks for a piece, do it with its fix. Offer submit_for_review only once no required piece is missing. Tell the user what the card shows, never from memory.',
      ].join('\n')
    );
  });

  it('a listing that cannot be read never refuses report_ready: it only says so', async () => {
    const { read, deps } = server(null);
    read.mockRejectedValueOnce(new Error('Civitai did not answer.'));
    const { ready } = await readyGate(deps);
    expect(ready).toMatchObject({
      ready: true,
      listingNote: "The app's store listing could not be read: Civitai did not answer.",
    });
  });
});

describe('submit_for_review is refused while a required listing piece is missing', () => {
  // One fixture per code that refuses a submit, each with its own id and name, so a mutant that
  // answers one case's refusal for every case is caught.
  const cases: [ListingProblemCode, string, string][] = [
    ['missing-icon', 'apl_no_icon', 'an icon [set_app_icon]'],
    ['missing-cover', 'apl_no_cover', 'a cover image [generate_app_cover]'],
    ['empty-description', 'apl_no_description', 'a description [update_listing_text]'],
    [
      'blocked-media',
      'apl_blocked',
      'a replacement for the image a scan blocked [set_app_icon, generate_app_cover or capture_app_screenshots]',
    ],
  ];

  it.each(cases)('%s: refused, naming exactly that piece', async (code, listingId, named) => {
    const listing = complete({
      listingId,
      name: `Listing ${listingId}`,
      problems: [{ code, blocking: true }],
    });
    const { deps } = server(listing);
    const { gate } = await readyGate(deps);
    const { refused } = await submit(gate);
    expect(refused).toBe(
      `Not ready yet: the app's store listing still needs ${named}. Call show_listing: its card offers the user each missing piece in turn with its Next button, so do not offer them with ask_choice yourself. Once none is missing, call submit_for_review again.`
    );
    for (const [other, , otherNamed] of cases)
      if (other !== code) expect(refused).not.toContain(otherNamed);
  });

  it('names every missing required piece, in order, and never an optional one', async () => {
    const { deps } = server(
      complete({
        problems: [
          { code: 'no-screenshots', blocking: false },
          { code: 'empty-description', blocking: false },
          { code: 'empty-tagline', blocking: false },
          { code: 'missing-cover', blocking: true },
          { code: 'missing-icon', blocking: true },
        ],
      })
    );
    const { gate } = await readyGate(deps);
    expect((await submit(gate)).refused).toBe(
      "Not ready yet: the app's store listing still needs an icon [set_app_icon], a cover image [generate_app_cover], a description [update_listing_text]. Call show_listing: its card offers the user each missing piece in turn with its Next button, so do not offer them with ask_choice yourself. Once none is missing, call submit_for_review again."
    );
  });

  it('optional pieces (screenshots, tagline, category, issue tracker) never refuse it', async () => {
    const optional: ListingProblemCode[] = [
      'no-screenshots',
      'empty-tagline',
      'empty-category',
      'no-issue-tracker',
      'no-source-repo',
      'scanning-media',
    ];
    const listing = complete({ problems: optional.map((code) => ({ code, blocking: false })) });
    const { deps } = server(listing);
    const { gate } = await readyGate(deps);
    const { offer, refused } = await submit(gate);
    expect(refused).toBeUndefined();
    // The offer carries the listing the gate read, for the Submit for review card's checklist.
    expect(offer).toMatchObject({ awaitsUser: true, listing });
  });

  it('is offered once every required piece is present, with the listing it read', async () => {
    const listing = complete({ listingId: 'apl_ready_to_send', name: 'Ready to send' });
    const { deps } = server(listing);
    const { gate } = await readyGate(deps);
    const { offer } = await submit(gate);
    expect(offer?.listing).toEqual(listing);
    expect(offer?.note).toBe(
      'The user now sees the app’s name and version, the store listing that goes with it (each piece ticked, as Civitai has it now) and a Submit for review button. Tell them in one short sentence to press it to send the app and its listing to moderator review; nothing is sent until they do, and it goes live only once a moderator approves it. Your reply ends here.'
    );
  });

  it('judges the server read at submit time, not what the model claimed or the calls it made', async () => {
    // The model offered a cover, a card showed earlier that a cover was there, and the reply said
    // the cover was made: the listing civitai reads NOW has none, so the submit is refused.
    const { state, read, deps } = server(complete());
    const { gate } = await readyGate(deps);
    gate.onToolResult({
      name: GENERATE_APP_COVER,
      input: { prompt: 'a forest of charts' },
      output: { awaitsUser: true, coverOffer: 'c1', app: APP, listingId: 'apl_complete' },
      isError: false,
    });
    gate.onToolResult({
      name: SHOW_LISTING,
      input: {},
      output: { listing: complete(), note: 'every piece' },
      isError: false,
    });
    state.listing = complete({
      listingId: 'apl_cover_gone',
      problems: [{ code: 'missing-cover', blocking: true }],
    });
    const before = read.mock.calls.length;
    const { refused } = await submit(gate);
    expect(read.mock.calls.length).toBe(before + 1);
    expect(refused).toContain('a cover image [generate_app_cover]');

    // ...and once the server has the cover, the same chat is offered the button.
    state.listing = complete({ listingId: 'apl_cover_back' });
    expect((await submit(gate)).offer).toMatchObject({ listing: { listingId: 'apl_cover_back' } });
  });

  it('an app with an approved version is offered the submit, missing pieces and all (#12500 Q2)', async () => {
    // An update: the listing's missing pieces are shown and offered, but never hold it back.
    const listing = complete({
      listingId: 'apl_live_update',
      name: 'Live and missing art',
      approvedBefore: true,
      problems: [
        { code: 'missing-icon', blocking: true },
        { code: 'empty-description', blocking: false },
      ],
    });
    const { deps } = server(listing);
    const { gate, ready } = await readyGate(deps);
    const { offer, refused } = await submit(gate);
    expect(refused).toBeUndefined();
    expect(offer).toMatchObject({ awaitsUser: true, listing: { listingId: 'apl_live_update' } });
    // Still shown and offered, as recommended rather than required.
    expect(ready.listingNote).toBe(
      [
        "The user sees a card with each piece of the app's store listing, as Civitai has it now. Still needed, in this order (each with its fix):",
        '- an icon (optional) [set_app_icon]',
        '- a description (optional) [update_listing_text]',
        'The card offers the user the first missing piece with its Next button, then each next one in this order: do not offer these pieces with ask_choice yourself. You may explain what is missing, and when the user asks for a piece, do it with its fix. This app already has an approved version: these pieces are recommended, and they do not hold a submit back. Tell the user what the card shows, never from memory.',
      ].join('\n')
    );
    expect(listingPieces(listing).filter((p) => p.required)).toEqual([]);
  });

  it('the same missing piece holds back a FIRST submission (#12500 Q2)', async () => {
    const { deps } = server(
      complete({
        listingId: 'apl_first_no_icon',
        approvedBefore: false,
        problems: [{ code: 'missing-icon', blocking: true }],
      })
    );
    const { gate } = await readyGate(deps);
    expect((await submit(gate)).refused).toContain('an icon [set_app_icon]');
  });

  it('a listing that cannot be read offers nothing', async () => {
    const { read, deps } = server(complete());
    const { gate } = await readyGate(deps);
    read.mockRejectedValueOnce(new Error('Your app’s store listing could not be read right now.'));
    expect((await submit(gate)).refused).toBe(
      'Not offered: Your app’s store listing could not be read right now. The store listing is checked before every submit, so call submit_for_review again in a moment.'
    );
  });
});

describe('when civitai makes the app no listing (#12500 R1, G1, G4)', () => {
  const NAME_TAKEN_TEXT =
    'The name "trending-ecosystems" is already used by another developer\'s app in the store, so this app cannot be listed under it. Tell the user, and offer with ask_choice to make the app again under a different name: on their pick, call create_app with that name, rebuild the app there with the new key as the blockId in its block.manifest.json, then complete its listing.';

  it('a name another user holds: report_ready says so, and submit is refused with the way out', async () => {
    const { deps } = server({ refused: 'name_taken' });
    const { gate, ready } = await readyGate(deps);
    expect(ready.listingNote).toBe(NAME_TAKEN_TEXT);
    // Not "could not be read, try again": the rename is the refusal, as it is.
    expect((await submit(gate)).refused).toBe(NAME_TAKEN_TEXT);
    await expect(createShowListingTool(deps)[SHOW_LISTING]!.execute({})).rejects.toThrow(
      NAME_TAKEN_TEXT
    );
  });

  it('the draft limit refuses a FIRST submission: its listing could not be made or checked', async () => {
    const LIMIT_TEXT =
      'You already have the most store listing drafts you may keep for apps you have not submitted, so this app’s store listing cannot be made or checked, and it cannot be submitted, until one of those other apps is submitted or finished.';
    const { deps } = server({ refused: 'draft_limit' });
    const { gate, ready } = await readyGate(deps);
    expect(ready.listingNote).toBe(LIMIT_TEXT);
    // The refusal as it is: no "try again in a moment".
    expect((await submit(gate)).refused).toBe(LIMIT_TEXT);
    await expect(createShowListingTool(deps)[SHOW_LISTING]!.execute({})).rejects.toThrow(
      LIMIT_TEXT
    );
  });

  it.each([
    [
      'name_reserved',
      'The name "trending-ecosystems" cannot be used for an app in the store: it is reserved, or not a valid app id.',
    ],
    [
      'own_listing',
      'The name "trending-ecosystems" is already used by another store listing of the user\'s own (an external app\'s listing, for example), so this app cannot be listed under it.',
    ],
  ] as const)(
    '%s: refused with its own reason, never "another developer\'s" (🟢)',
    async (code, reason) => {
      const { deps } = server({ refused: code });
      const { gate } = await readyGate(deps);
      const { refused } = await submit(gate);
      expect(refused).toBe(
        `${reason} Tell the user, and offer with ask_choice to make the app again under a different name: on their pick, call create_app with that name, rebuild the app there with the new key as the blockId in its block.manifest.json, then complete its listing.`
      );
      expect(refused).not.toContain('another developer');
    }
  );

  it('a moderator acting as the user is told listings are not made then, with no retry advice', async () => {
    const TEXT =
      'Store listings are not made while acting as another user, so this app has no listing draft to show.';
    const { deps } = server({ refused: 'impersonating' });
    const { gate, ready } = await readyGate(deps);
    expect(ready.listingNote).toBe(TEXT);
    expect((await submit(gate)).refused).toBe(TEXT);
    await expect(createShowListingTool(deps)[SHOW_LISTING]!.execute({})).rejects.toThrow(TEXT);
  });

  it('an approved app with no listing row is an update: offered, with no listing (G1)', async () => {
    const { deps } = server({ unlisted: 'approved' });
    const { gate, ready } = await readyGate(deps);
    expect(ready.listingNote).toBe(
      'This app is live, but it has no store listing to show yet, so its pieces cannot be checked here. An update to it can still be submitted.'
    );
    const { offer, refused } = await submit(gate);
    expect(refused).toBeUndefined();
    expect(offer).toMatchObject({ awaitsUser: true });
    expect(offer).not.toHaveProperty('listing');
  });

  it('a manifest that cannot be read: refused as unreadable, never judged on the row (G4)', async () => {
    const { state, read, deps } = server(complete());
    const { gate } = await readyGate(deps);
    state.manifest = null;
    const before = read.mock.calls.length;
    expect((await submit(gate)).refused).toBe(
      'Not offered: Your app’s block.manifest.json could not be read, so its listing text could not be checked. The store listing is checked before every submit, so call submit_for_review again in a moment.'
    );
    expect(read.mock.calls.length).toBe(before);
  });
});

describe('show_listing', () => {
  it('reads the listing now (making its draft when there is none) and returns it for the card', async () => {
    const { state, read, deps } = server(complete({ status: 'in_review' }));
    const tool = createShowListingTool(deps)[SHOW_LISTING]!;
    const first = (await tool.execute({})) as { listing: AssistantListing };
    expect(first.listing.status).toBe('in_review');
    // The user asks "is it done?": a new read, the new status.
    state.listing = complete({ status: 'approved' });
    const second = (await tool.execute({})) as { listing: AssistantListing; note: string };
    expect(second.listing.status).toBe('approved');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.every(([, opts]) => opts.ensure === true)).toBe(true);
    expect(second.note).toBe(
      "The app's store listing has every piece: the user sees each one ticked on the card. If they want it in the App Store, offer submit_for_review."
    );
  });

  it('says so when the app has no listing and none could be made', async () => {
    const { deps } = server(null);
    await expect(createShowListingTool(deps)[SHOW_LISTING]!.execute({})).rejects.toThrow(
      'This app has no store listing, and one could not be made for it: its name may be taken by another app.'
    );
  });
});

describe('the listing pieces', () => {
  it('a piece is present exactly when civitai reports no problem for it', () => {
    const pieces = listingPieces(
      complete({
        problems: [
          { code: 'missing-cover', blocking: true },
          { code: 'empty-category', blocking: false },
        ],
      })
    );
    expect(pieces.map((p) => [p.key, p.present, p.required])).toEqual([
      ['icon', true, true],
      ['cover', false, true],
      ['description', true, true],
      ['tagline', true, false],
      ['category', false, false],
      ['screenshots', true, false],
      ['issueTracker', true, false],
    ]);
  });

  it('the listing text is read from block.manifest.json, as the submission carries it', () => {
    expect(
      listingManifestTextOf(
        JSON.stringify({
          blockId: APP,
          name: 'Trending',
          description: 'Rising ecosystems',
          tagline: 7,
          bugs: 'https://example.com/issues',
          scopes: ['ai:write:budgeted'],
        })
      )
    ).toEqual({
      name: 'Trending',
      description: 'Rising ecosystems',
      bugs: 'https://example.com/issues',
    });
    expect(listingManifestTextOf('not json')).toBeNull();
  });
});

describe('a listing read that hangs', () => {
  afterEach(() => vi.useRealTimers());

  /** A read that never answers, and the signal it was handed. */
  function hangingRead() {
    const signals: AbortSignal[] = [];
    const read = vi.fn<AssistantListingDeps['read']>(
      (_app, _opts, signal) =>
        new Promise(() => {
          if (signal) signals.push(signal);
        })
    );
    return { read, signals };
  }

  it('is abandoned at the bound and answers unreadable, its signal aborted', async () => {
    vi.useFakeTimers();
    const { read, signals } = hangingRead();
    const deps: AssistantListingDeps = {
      currentApp: () => APP,
      read,
      manifest: async () => ({ description: 'x' }),
    };
    let outcome: unknown = 'pending';
    readOpenAppListing(deps).then(
      () => (outcome = 'resolved'),
      (error: Error) => (outcome = error.message)
    );
    await vi.advanceTimersByTimeAsync(LISTING_READ_TIMEOUT_MS - 1);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('Your app’s store listing could not be read right now.');
    expect(signals[0]?.aborted).toBe(true);
  });

  it('a caller’s abort stays an abort', async () => {
    const { read } = hangingRead();
    const stop = new AbortController();
    const reading = readOpenAppListing(
      { currentApp: () => APP, read, manifest: async () => null },
      stop.signal
    );
    stop.abort(new Error('stopped by the user'));
    await expect(reading).rejects.toThrow('stopped by the user');
  });

  it('submit_for_review is refused, not hung, when the read hangs', async () => {
    const { read, deps } = server(complete());
    const { gate } = await readyGate(deps);
    read.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers();
    let outcome: unknown = 'pending';
    submit(gate).then((r) => (outcome = r));
    await vi.advanceTimersByTimeAsync(LISTING_READ_TIMEOUT_MS + 10);
    expect(outcome).toEqual({
      refused:
        'Not offered: Your app’s store listing could not be read right now. The store listing is checked before every submit, so call submit_for_review again in a moment.',
    });
  });
});
