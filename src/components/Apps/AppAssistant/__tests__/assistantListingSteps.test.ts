// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '@civitai/components-chat/civitai-chat';
import {
  CAPTURE_APP_SCREENSHOTS,
  GET_REVIEW_FEEDBACK,
  PUBLISH_APP_SOURCE,
  SET_APP_ICON,
  UPDATE_LISTING_TEXT,
  createAppFeedbackSource,
  createListingTextTools,
  type CoverListing,
  type MyListingRow,
  type PreviewCapture,
} from '@civitai/app-assistant';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import { listingTextProblems } from '~/components/Apps/AppAssistant/assistantListingText';

/**
 * Three listing steps App Assistant got stuck on: a category the store refuses, publishing the source
 * of an app that is not approved yet, and saying nothing after the user added screenshots or an icon.
 * Each through the page's gate, as the chat runs it.
 */

const APP = 'tip-calc';
const LISTING_ID = 'apl_own_64';
const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
const conv = { conversationId: 'c', reply: 1 };
const IMG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQ==';

// ── The category ────────────────────────────────────────────────────────────────────────────

const listingText = (input: Record<string, unknown>) =>
  createListingTextTools({ current: () => APP, nextId: () => 'offer-5' })[
    UPDATE_LISTING_TEXT
  ]!.execute(input) as { changes: Record<string, string> };

const CATEGORY_REFUSED =
  'category must be one of generation, games, utility, discovery, moderation, analytics, other. Call update_listing_text again with one of them.';

describe('update_listing_text: the category', () => {
  it('offers the model exactly the store’s categories', () => {
    const tool = createListingTextTools({ current: () => APP, nextId: () => 'offer-5' })[
      UPDATE_LISTING_TEXT
    ]!;
    const schema = tool.inputSchema as { properties: { category: { enum: string[] } } };
    expect(schema.properties.category.enum).toEqual([
      'generation',
      'games',
      'utility',
      'discovery',
      'moderation',
      'analytics',
      'other',
    ]);
  });

  it.each([
    ['Utility', 'utility'],
    ['  GAMES ', 'games'],
    ['analytics', 'analytics'],
  ])('takes %j as %j, the way the store spells it', (given, taken) => {
    expect(listingText({ category: given }).changes).toEqual({ category: taken });
  });

  it.each(['Tools', 'utilities', 'Productivity'])(
    'refuses %j itself, naming the categories, so the model retries',
    (given) => {
      expect(() => listingText({ category: given, tagline: 'Split a bill' })).toThrow(
        CATEGORY_REFUSED
      );
    }
  );

  it('🔴 the card takes every category the tool offers, so an offer is never refused there', () => {
    for (const given of ['Generation', 'games', 'UTILITY', 'Discovery', 'moderation', 'Other'])
      expect(listingTextProblems(listingText({ category: given }).changes)).toEqual({});
    // And the card still refuses what the tool refuses, had it got that far.
    expect(listingTextProblems({ category: 'Tools' }).category).toBeDefined();
  });
});

// ── Publishing the source ───────────────────────────────────────────────────────────────────

function sourceGate(status: string | null, failRead = false) {
  const rows: MyListingRow[] =
    status === null
      ? []
      : [
          {
            appListingId: LISTING_ID,
            slug: APP,
            status,
            role: 'owner',
            problems: [
              {
                code: 'no-source-repo',
                label: 'No source repository link',
                severity: 'advisory',
              },
            ],
          },
        ];
  const setPublic = vi.fn(async () => ({ public: true, url: null }));
  const gate = createAssistantGate({
    openApp: () => APP,
    sourcePublish: { setPublic },
    feedback: {
      source: createAppFeedbackSource({
        listMine: async () => {
          if (failRead) throw new Error('unreachable');
          return rows;
        },
        listingHistory: async () => [],
        listFeedback: async () => ({ items: [] }),
      }),
      setStatus: async () => 'ok',
    },
  });
  const run = async (name: string, input: Record<string, unknown>) =>
    gate.tools[name]!.execute(input, ctx);
  return { run, setPublic };
}

const AFTER_APPROVAL =
  'Making the source public becomes available once the app is approved. Do not offer it until then.';

describe('publish_app_source before the app is approved', () => {
  it.each([['draft'], ['pending'], ['rejected'], [null]] as const)(
    'a listing that is %s refuses to offer it, and says when it becomes available',
    async (status) => {
      const { run, setPublic } = sourceGate(status);
      await expect(run(PUBLISH_APP_SOURCE, { public: true })).rejects.toThrow(AFTER_APPROVAL);
      expect(setPublic).not.toHaveBeenCalled();
    }
  );

  it('an approved listing gets the offer', async () => {
    const { run } = sourceGate('approved');
    await expect(run(PUBLISH_APP_SOURCE, { public: true })).resolves.toMatchObject({
      awaitsUser: true,
      app: APP,
      public: true,
    });
  });

  it('a failed status read still offers: civitai’s own check decides on the press', async () => {
    const { run } = sourceGate(null, true);
    await expect(run(PUBLISH_APP_SOURCE, { public: true })).resolves.toMatchObject({
      public: true,
    });
  });

  it('get_review_feedback names no publish fix for a listing that is not approved', async () => {
    const pending = await sourceGate('pending').run(GET_REVIEW_FEEDBACK, {});
    expect(pending).toMatchObject({
      recommended: [
        {
          code: 'no-source-repo',
          fix: {
            by: 'wait',
            how: 'Publishing its source becomes available once the app is approved; do not offer it before.',
          },
        },
      ],
    });
    const live = await sourceGate('approved').run(GET_REVIEW_FEEDBACK, {});
    expect(live).toMatchObject({
      recommended: [{ code: 'no-source-repo', fix: { by: 'tool', tool: PUBLISH_APP_SOURCE } }],
    });
  });
});

// ── Telling the assistant after a press ─────────────────────────────────────────────────────

const LISTING: CoverListing = {
  listingId: LISTING_ID,
  blockedReason: null,
  status: 'draft',
  media: {
    icon: false,
    coverImageId: 3307,
    // eslint-disable-next-line local-rules/no-unloadable-image-fixture -- never rendered or fetched
    coverUrl: 'https://image.example/c.webp',
    screenshots: 0,
  },
};

function mediaGate(opts: { failAdd?: boolean } = {}) {
  const tell = vi.fn();
  const check = vi.fn(
    async (): Promise<PreviewCapture> => ({
      render: 'ok',
      image: { data: IMG, mimeType: 'image/jpeg', width: 1280, height: 800 },
      why: null,
    })
  );
  const addScreenshot = vi.fn(async () => {
    if (opts.failAdd) throw new Error('The screenshot could not be added.');
    return { status: 'attached' };
  });
  const setIcon = vi.fn(async () => ({ scanPending: false }));
  const manifest = { text: '{"blockId":"tip-calc","tagline":"Old"}\n' };
  const gate = createAssistantGate({
    openApp: () => APP,
    tell,
    listingText: {
      openApp: () => APP,
      files: {
        read: async () => manifest.text,
        write: async (_app, text) => {
          manifest.text = text;
        },
      },
      versionInReview: async () => false,
    },
    listingMedia: {
      offer: {
        currentApp: () => APP,
        listing: async () => LISTING,
        price: async () => 31,
        devServerRunning: async () => true,
      },
      capture: { check, responsive: async () => false },
      screenshots: {
        listing: async () => LISTING,
        upload: async (_s, i) => 500 + i,
        addScreenshot,
      },
      icon: {
        listing: async () => LISTING,
        upload: async () => 610,
        setIcon,
        price: async () => 31,
        generate: async () => 'https://orchestration.example/i.jpeg',
        attachGenerated: async () => ({ scanPending: false }),
      },
      cropCover: async () => new File(['png'], 'icon.png', { type: 'image/png' }),
    },
  });
  const run = async (name: string, input: Record<string, unknown>) => {
    await gate.beforeToolCall(name, input, conv);
    const output = await gate.tools[name]!.execute(input, ctx);
    gate.onToolResult({ name, input, output, isError: false });
    const card = gate.tools[name]!.render!({
      id: `call-${name}`,
      name,
      input,
      output,
      state: 'done',
    } as ChatToolCall) as HTMLElement;
    document.body.append(card);
    return card;
  };
  return { run, tell, addScreenshot, setIcon, manifest };
}

const press = (card: HTMLElement, testid: string) =>
  (card.querySelector(`[data-testid=${testid}]`) as HTMLElement).click();

describe('after a press, the page tells App Assistant so it takes the next step', () => {
  it('adding screenshots says how many, once', async () => {
    const s = mediaGate();
    const card = await s.run(CAPTURE_APP_SCREENSHOTS, {
      views: [
        { path: '/', label: 'Home' },
        { path: '/#/history', label: 'History' },
      ],
    });
    await vi.waitFor(() => expect(card.querySelectorAll('img')).toHaveLength(2));
    expect(s.tell).not.toHaveBeenCalled();
    press(card, 'app-assistant-screenshots-add');
    await vi.waitFor(() => expect(s.tell).toHaveBeenCalled());
    expect(s.addScreenshot).toHaveBeenCalledTimes(2);
    expect(s.tell).toHaveBeenCalledExactlyOnceWith('I added 2 screenshots to the store listing.');
    card.remove();
  });

  it('a failed add says nothing in the chat: the card shows why', async () => {
    const s = mediaGate({ failAdd: true });
    const card = await s.run(CAPTURE_APP_SCREENSHOTS, { views: [{ path: '/', label: 'Home' }] });
    await vi.waitFor(() => expect(card.querySelectorAll('img')).toHaveLength(1));
    press(card, 'app-assistant-screenshots-add');
    await vi.waitFor(() =>
      expect(card.textContent).toContain('The screenshot could not be added.')
    );
    expect(s.tell).not.toHaveBeenCalled();
    card.remove();
  });

  it('setting the icon from the cover says so', async () => {
    const s = mediaGate();
    const card = await s.run(SET_APP_ICON, {});
    await vi.waitFor(() =>
      expect(card.querySelector('[data-testid=app-assistant-icon-use]')).not.toBeNull()
    );
    press(card, 'app-assistant-icon-use');
    await vi.waitFor(() => expect(s.setIcon).toHaveBeenCalledWith(LISTING_ID, 610));
    await vi.waitFor(() =>
      expect(s.tell).toHaveBeenCalledExactlyOnceWith('I set the new icon on the store listing.')
    );
    card.remove();
  });

  it('saving the listing text says so, as it did before the cards shared this', async () => {
    const s = mediaGate();
    const card = await s.run(UPDATE_LISTING_TEXT, { tagline: 'Split a bill fairly' });
    await vi.waitFor(() => expect(card.querySelector('button')).not.toBeNull());
    (card.querySelector('button') as HTMLElement).click();
    await vi.waitFor(() =>
      expect(s.tell).toHaveBeenCalledExactlyOnceWith(
        'I saved the new listing text to block.manifest.json.'
      )
    );
    expect(JSON.parse(s.manifest.text).tagline).toBe('Split a bill fairly');
    card.remove();
  });
});
