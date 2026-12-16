import {
  CAPTURE_APP_SCREENSHOTS,
  LISTING_SCREENSHOT_CAP,
  MEDIA_LISTING_UNREADABLE,
  SCREENSHOTS_CAP_REACHED,
  SCREENSHOTS_NO_PREVIEW,
  SET_APP_ICON,
  type CoverListing,
} from '@civitai/app-assistant';
import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CivitaiCovers } from '../app-assistant/cover';
import { LISTING_MEDIA_NOT_SET_UP, devServerRunning } from '../app-assistant/listing-media';
import { AppAssistantTools, type AppAssistantToolsOptions } from '../app-assistant/provider';
import type { OpenTools } from '../core/interfaces';
import { chosenApp } from '../test-support/chosen-app';
import { FakeSandboxService } from '../test-support/fake-sandbox';

/**
 * `capture_app_screenshots` and `set_app_icon` on the server runner: the page's own tools, offered
 * beside the other page tools. They only read (the listing through civitai, the dev server's status
 * from the sandbox, a generated icon's price) and OFFER: the runner never captures, uploads,
 * generates or attaches; the page's card does, on the user's press.
 */

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const PRICE = 43;
const COVER_URL = 'https://image.example/cover-77.webp';

let fake: FakeSandboxService;
let opened: OpenTools[];

beforeEach(async () => {
  fake = new FakeSandboxService();
  await fake.start();
  opened = [];
});

afterEach(async () => {
  await Promise.all(opened.map((tools) => tools.close()));
  await fake.stop();
});

const listing = (over: Partial<NonNullable<CoverListing['media']>> | null = {}): CoverListing => ({
  listingId: 'apl_run_5',
  blockedReason: null,
  status: 'approved',
  ...(over === null
    ? {}
    : {
        media: {
          icon: false,
          coverImageId: 77,
          coverUrl: COVER_URL,
          screenshots: 1,
          ...over,
        },
      }),
});

function fakes(read: CoverListing | null) {
  return {
    listings: { listing: vi.fn(async () => read) },
    // Everything an orchestration client could be asked: only the what-if may be.
    estimator: {
      estimateWorkflow: vi.fn(async () => ({ cost: { total: PRICE } })),
      submitWorkflow: vi.fn(async () => ({ id: 'wf_never', status: 'submitted' })),
      waitForWorkflow: vi.fn(),
      cancelWorkflow: vi.fn(),
    },
  };
}

async function open(covers?: AppAssistantToolsOptions['covers']) {
  fake.add('my-app');
  const tools = await new AppAssistantTools({
    sandboxUrl: fake.url,
    tokens: () => async (purpose) => `test-token-${purpose}`,
    log: quiet,
    ...(covers ? { covers } : {}),
    wakePollMs: 5,
    wakeTimeoutMs: 5_000,
  }).open({
    userId: 'u-1',
    runId: 'run-media',
    conversationId: 'conv-media',
    page: { app: 'my-app' },
    history: chosenApp('my-app'),
    signal: new AbortController().signal,
  });
  opened.push(tools);
  return tools;
}

let callId = 0;
function call(tools: ToolSet, name: string, input: Record<string, unknown> = {}) {
  const tool = tools[name];
  if (!tool?.execute) throw new Error(`no tool ${name}`);
  return Promise.resolve(
    tool.execute(input as never, { toolCallId: `c-${++callId}`, messages: [] } as never)
  );
}

/** The error a call answered (the gated tool set turns a throw into `{ error }`). */
async function errorOf(tools: ToolSet, name: string, input: Record<string, unknown>) {
  return ((await call(tools, name, input)) as { error?: string }).error;
}

const views = [{ path: '/', label: 'Home' }];
const devServer = (running: boolean) =>
  fake.tools.set('dev_server_status', () => JSON.stringify({ running }));

describe('the listing media tools on the runner', () => {
  it('are host tools the page shows', async () => {
    const f = fakes(listing());
    const tools = await open(() => f);
    expect(tools.hostTools).toEqual(
      expect.arrayContaining([CAPTURE_APP_SCREENSHOTS, SET_APP_ICON])
    );
  });

  it('offer screenshots with the listing’s room when the dev server runs, and submit nothing', async () => {
    devServer(true);
    const f = fakes(listing({ screenshots: 3 }));
    const tools = await open(() => f);
    const offer = (await call(tools.tools, CAPTURE_APP_SCREENSHOTS, { views })) as Record<
      string,
      unknown
    >;
    expect(offer).toMatchObject({
      awaitsUser: true,
      app: 'my-app',
      listingId: 'apl_run_5',
      views,
      room: LISTING_SCREENSHOT_CAP - 3,
    });
    expect(String(offer.screenshotOffer)).toMatch(/^run-media-media-/);
    // It asked the open app's sandbox whether its dev server runs, and captured nothing itself.
    const asked = fake.calls.map((c) => c.tool);
    expect(asked).toContain('dev_server_status');
    expect(asked).not.toContain('preview_check');
    expect(f.estimator.submitWorkflow).not.toHaveBeenCalled();
  });

  it('with the dev server stopped, answer the next step instead of an offer', async () => {
    devServer(false);
    const f = fakes(listing());
    const tools = await open(() => f);
    expect(await call(tools.tools, CAPTURE_APP_SCREENSHOTS, { views })).toEqual(
      SCREENSHOTS_NO_PREVIEW
    );
  });

  it('at the cap, refuse', async () => {
    devServer(true);
    const f = fakes(listing({ screenshots: LISTING_SCREENSHOT_CAP }));
    const tools = await open(() => f);
    // A throw reaches the assistant as the gated tool set's `{ error }`, as the cover's does.
    expect(await errorOf(tools.tools, CAPTURE_APP_SCREENSHOTS, { views })).toBe(
      SCREENSHOTS_CAP_REACHED
    );
  });

  it('offer a free crop of the cover; a generated icon is only priced, never run', async () => {
    const f = fakes(listing());
    const tools = await open(() => f);
    expect(await call(tools.tools, SET_APP_ICON, {})).toMatchObject({
      source: 'cover',
      coverImageId: 77,
      coverUrl: COVER_URL,
      buzz: 0,
    });
    expect(f.estimator.estimateWorkflow).not.toHaveBeenCalled();
    expect(
      await call(tools.tools, SET_APP_ICON, { source: 'generate', prompt: 'a jar of coins' })
    ).toMatchObject({ source: 'generate', buzz: PRICE });
    expect(f.estimator.estimateWorkflow).toHaveBeenCalledTimes(1);
    expect(f.estimator.submitWorkflow).not.toHaveBeenCalled();
  });

  it('a listing read with no media (an older civitai) offers nothing', async () => {
    const f = fakes(listing(null));
    const tools = await open(() => f);
    expect(await errorOf(tools.tools, SET_APP_ICON, {})).toBe(MEDIA_LISTING_UNREADABLE);
  });

  it('where listings are not set up, both say so', async () => {
    const tools = await open();
    for (const name of [CAPTURE_APP_SCREENSHOTS, SET_APP_ICON])
      expect(await errorOf(tools.tools, name, { views })).toBe(LISTING_MEDIA_NOT_SET_UP);
  });
});

describe('devServerRunning', () => {
  const sandbox = (text: string, isError = false) => ({
    call: vi.fn(async () => ({ text, isError })),
  });
  it('reads running, and is null (never "stopped") without a clear answer', async () => {
    expect(await devServerRunning(sandbox('{"running":true}'))).toBe(true);
    expect(await devServerRunning(sandbox('{"running":false}'))).toBe(false);
    expect(await devServerRunning(sandbox('not json'))).toBeNull();
    expect(await devServerRunning(sandbox('{"running":false}', true))).toBeNull();
    expect(
      await devServerRunning({
        call: async () => {
          throw new Error('gone');
        },
      })
    ).toBeNull();
  });
});

describe('CivitaiCovers passes the listing’s media through', () => {
  const covers = (body: unknown) =>
    new CivitaiCovers({
      civitaiUrl: 'https://civitai.example',
      secret: 'test-only-secret',
      log: quiet,
      fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
    }).forRun(async () => 'test-only-grant');

  it('checked field by field, and left out when civitai sends none', async () => {
    const media = { icon: true, coverImageId: 8, coverUrl: COVER_URL, screenshots: 4 };
    const base = { listingId: 'apl_1', status: 'draft', blockedReason: null };
    expect(await covers({ listing: { ...base, media } }).listing('my-app')).toEqual({
      ...base,
      media,
    });
    expect(await covers({ listing: base }).listing('my-app')).toEqual(base);
    expect(
      await covers({ listing: { ...base, media: { ...media, screenshots: 'many' } } }).listing(
        'my-app'
      )
    ).toEqual(base);
  });
});
