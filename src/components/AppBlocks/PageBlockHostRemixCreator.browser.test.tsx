import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { PageBlockHost } from '~/components/AppBlocks/PageBlockHost';
import { REMIX_APP_CREATOR_APP_ID } from '~/components/AppBlocks/remixCreatorGate';
import { DEFAULT_ENGINE } from '~/shared/constants/remix-apps.constants';
import type { RemixDeclarativeSpec } from '~/shared/remix-apps/row.schema';
import { remixSpecToSource } from '~/shared/remix-apps/spec-source';
import { expectReplyKeys } from '../../../test/expectReplyKeys';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

/**
 * The Remix App Creator's three host messages on the real PageBlockHost, under the app's real
 * tRPC client with only the network faked. What a submit sends is read off the wire.
 */

const VIEWER = { id: 42, username: 'tester' };
const b64url = (value: object) =>
  btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tokenFor = (sub: string) => `${b64url({ alg: 'none' })}.${b64url({ sub })}.sig`;

const SPEC: RemixDeclarativeSpec = {
  icon: 'pencil',
  engine: DEFAULT_ENGINE,
  asks: [
    {
      id: 'mood',
      kind: 'choice',
      prompt: 'Which mood?',
      options: [
        { value: 'calm', label: 'Calm', fragments: { tone: 'soft light' } },
        { value: 'bold', label: 'Bold', fragments: { tone: 'hard light' } },
      ],
    },
  ],
  steps: [
    {
      kind: 'image',
      prompt: 'Redraw it in {{tone}}',
      aspectRatio: 'source',
      quantity: 1,
      input: 'source',
    },
  ],
};
const LISTING = { name: 'moody', title: 'Moody', icon: 'pencil' };
const SUBMITTED = { slug: 'u42-moody', version: 1, sha256: 'a'.repeat(64) };

const props = {
  appBlockId: 'apb_creator',
  blockId: 'remix-app-creator',
  appId: REMIX_APP_CREATOR_APP_ID,
  blockInstanceId: 'page_apb_creator',
  appName: 'Remix App Creator',
  iframeSrc: `${window.location.origin}/`,
  surface: 'page-run' as const,
  bootSkeleton: false,
  sandbox: 'allow-scripts',
  trustTier: 'internal' as const,
  slug: 'remix-app-creator',
  token: tokenFor(`user:${VIEWER.id}`) as string | null,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  declaredScopes: [] as string[],
  missingScopes: [] as string[],
  needsConsent: false,
  tokenError: false,
  viewer: VIEWER,
  theme: 'light' as const,
};

let wire: ReturnType<typeof installTrpcWire> | undefined;
afterEach(() => {
  wire?.restore();
  wire = undefined;
});

function iframe() {
  return page.getByTestId('app-page-iframe').element() as HTMLIFrameElement;
}

function postFromBlock(type: string, payload?: unknown) {
  const cw = iframe().contentWindow;
  if (!cw) throw new Error('iframe contentWindow missing');
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type, payload },
      origin: window.location.origin,
      source: cw,
    })
  );
}

async function mountReady({
  flagOn = true,
  existing = [] as { slug: string; name: string }[],
  ...overrides
}: Partial<typeof props> & { flagOn?: boolean; existing?: { slug: string; name: string }[] } = {}) {
  wire = installTrpcWire({
    'event.getNavBanners': () => [],
    'remixApp.list': () => existing,
    'remixApp.submit': () => SUBMITTED,
    'image.get': () => ({ id: 7, url: 'source-image', width: 800, height: 1200 }),
  });
  await renderWithTrpcWire(<PageBlockHost {...props} {...overrides} />, {
    viewer: VIEWER,
    flags: { remixAppCreator: flagOn },
  });
  await vi.waitFor(() => {
    if (!iframe().contentWindow) throw new Error('not mounted yet');
  });
  received.length = 0;
  iframe().contentWindow!.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; payload?: Record<string, unknown> } | null;
    if (d && typeof d.type === 'string') received.push({ type: d.type, payload: d.payload ?? {} });
  });
  await vi.waitFor(() => {
    postFromBlock('BLOCK_READY', {});
    if (iframe().getAttribute('data-block-ready') !== 'true') throw new Error('not ready yet');
  });
  return async (type: string, requestId: string) => {
    let reply: Record<string, unknown> | undefined;
    const found = () =>
      received.filter((m) => m.type === type && m.payload.requestId === requestId);
    await vi.waitFor(() => {
      if (found().length === 0) throw new Error(`no ${type} for ${requestId}`);
      reply = found()[0].payload;
    });
    // A second reply would land after the first; give it the time a handler takes.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(found(), 'exactly one reply').toHaveLength(1);
    return reply!;
  };
}

/** Every message the host posted to the frame since the last mount. */
const received: { type: string; payload: Record<string, unknown> }[] = [];
const errorsFor = (requestId: string) =>
  received
    .filter((m) => m.type === 'REMIX_SUBMIT_RESULT' && m.payload.requestId === requestId)
    .map((m) => m.payload.error);

const remixCalls = () => wire!.calls.filter((c) => c.path.startsWith('remixApp.'));

describe('VALIDATE_REMIX_SPEC', () => {
  test('answers "on" with the validation, and calls nothing on the server', async () => {
    const reply = await mountReady();
    postFromBlock('VALIDATE_REMIX_SPEC', { requestId: 'rq_ok', spec: SPEC });
    const payload = await reply('REMIX_SPEC_RESULT', 'rq_ok');
    expectReplyKeys('VALIDATE_REMIX_SPEC', 'success', ['on', 'validation'], payload);
    expect(payload).toMatchObject({ on: true, validation: { ok: true, issues: [] } });
    expect(remixCalls()).toEqual([]);
  });

  test('reports a broken spec as invalid, still "on"', async () => {
    const reply = await mountReady();
    postFromBlock('VALIDATE_REMIX_SPEC', {
      requestId: 'rq_bad',
      spec: { ...SPEC, steps: [{ ...SPEC.steps[0], prompt: 'Redraw {{nope}}' }] },
    });
    const payload = await reply('REMIX_SPEC_RESULT', 'rq_bad');
    expect(payload).toMatchObject({ on: true, validation: { ok: false } });
  });

  test('refuses any app but the creator', async () => {
    const reply = await mountReady({ appId: 'app_other' });
    postFromBlock('VALIDATE_REMIX_SPEC', { requestId: 'rq_other', spec: SPEC });
    const payload = await reply('REMIX_SPEC_RESULT', 'rq_other');
    expectReplyKeys('VALIDATE_REMIX_SPEC', 'error', ['error'], payload);
    expect(payload.error).toBe('not the remix app creator');
  });

  test('refuses the creator with the flag off, so the creator hides its chat', async () => {
    const reply = await mountReady({ flagOn: false });
    postFromBlock('VALIDATE_REMIX_SPEC', { requestId: 'rq_off', spec: SPEC });
    expect(await reply('REMIX_SPEC_RESULT', 'rq_off')).toEqual({
      requestId: 'rq_off',
      error: 'remix app creator is off',
    });
  });
});

describe('OPEN_REMIX_PREVIEW', () => {
  test('opens the draft modal on the spec, with no remix call to the server', async () => {
    const reply = await mountReady();
    postFromBlock('OPEN_REMIX_PREVIEW', { requestId: 'rq_prev', spec: SPEC, imageId: 7 });
    const payload = await reply('REMIX_PREVIEW_RESULT', 'rq_prev');
    expectReplyKeys('OPEN_REMIX_PREVIEW', 'success', ['opened'], payload);
    await expect
      .element(page.getByRole('button', { name: 'Preview', exact: true }))
      .toBeInTheDocument();
    expect(remixCalls()).toEqual([]);
  });

  test("refuses a slug that is not the viewer's own", async () => {
    const reply = await mountReady({ existing: [{ slug: 'u7-other', name: 'Other' }] });
    postFromBlock('OPEN_REMIX_PREVIEW', { requestId: 'rq_slug', slug: 'u7-other', imageId: 7 });
    const payload = await reply('REMIX_PREVIEW_RESULT', 'rq_slug');
    expectReplyKeys('OPEN_REMIX_PREVIEW', 'error', ['error'], payload);
  });

  test('refuses an own-prefixed slug the viewer has no app at', async () => {
    const reply = await mountReady({ existing: [] });
    postFromBlock('OPEN_REMIX_PREVIEW', { requestId: 'rq_gone', slug: 'u42-gone', imageId: 7 });
    expect((await reply('REMIX_PREVIEW_RESULT', 'rq_gone')).error).toBe('invalid request');
    expect(wire!.callsTo('remixApp.list')).toHaveLength(1);
  });

  test('refuses any app but the creator', async () => {
    const reply = await mountReady({ appId: 'app_other' });
    postFromBlock('OPEN_REMIX_PREVIEW', { requestId: 'rq_po', spec: SPEC, imageId: 7 });
    expect((await reply('REMIX_PREVIEW_RESULT', 'rq_po')).error).toBe('not the remix app creator');
  });
});

describe('SUBMIT_REMIX_APP', () => {
  test('submits the module the host built, after the viewer confirms the card', async () => {
    const reply = await mountReady({ existing: [{ slug: 'u42-moody', name: 'Moody' }] });
    postFromBlock('SUBMIT_REMIX_APP', {
      requestId: 'rq_sub',
      spec: SPEC,
      listing: LISTING,
      // Never sent on: the host builds the module itself.
      source: 'export default defineRemixApp({ run() { return []; } });',
    });
    await expect.element(page.getByText('Which mood?')).toBeInTheDocument();
    // The fragments are prompt text, so the card shows them, not just the labels.
    await expect.element(page.getByText('· {{tone}} = soft light')).toBeInTheDocument();
    await expect.element(page.getByText('· {{tone}} = hard light')).toBeInTheDocument();
    await expect.element(page.getByText('Redraw it in {{tone}}')).toBeInTheDocument();
    await expect.element(page.getByText(/This replaces your app u42-moody/)).toBeInTheDocument();
    expect(wire!.callsTo('remixApp.submit')).toEqual([]);

    await page.getByRole('button', { name: 'Submit for review' }).click();
    const payload = await reply('REMIX_SUBMIT_RESULT', 'rq_sub');
    expectReplyKeys('SUBMIT_REMIX_APP', 'success', ['result'], payload);
    expect(payload.result).toEqual(SUBMITTED);
    const inputs = wire!.callsTo('remixApp.submit').map((c) => c.input as Record<string, unknown>);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject(LISTING);
    expect(inputs[0].source).toBe(remixSpecToSource(SPEC));
  });

  test('replies "declined" and submits nothing when the viewer cancels', async () => {
    const reply = await mountReady();
    postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_no', spec: SPEC, listing: LISTING });
    await page.getByRole('button', { name: 'Cancel' }).click();
    const payload = await reply('REMIX_SUBMIT_RESULT', 'rq_no');
    expectReplyKeys('SUBMIT_REMIX_APP', 'error', ['error'], payload);
    expect(payload.error).toBe('declined');
    expect(wire!.callsTo('remixApp.submit')).toEqual([]);
  });

  test("refuses, with no card, a token that is not the session viewer's", async () => {
    const reply = await mountReady({ token: tokenFor('user:7') });
    postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_tok', spec: SPEC, listing: LISTING });
    expect((await reply('REMIX_SUBMIT_RESULT', 'rq_tok')).error).toBe('no block token');
    expect(page.getByRole('button', { name: 'Submit for review' }).query()).toBeNull();
    expect(wire!.callsTo('remixApp.submit')).toEqual([]);
  });

  test('refuses any app but the creator, with no card', async () => {
    const reply = await mountReady({ appId: 'app_other' });
    postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_so', spec: SPEC, listing: LISTING });
    expect((await reply('REMIX_SUBMIT_RESULT', 'rq_so')).error).toBe('not the remix app creator');
    expect(page.getByRole('button', { name: 'Submit for review' }).query()).toBeNull();
  });

  test(
    'answers a second submit with the same request id at once, and the first on its own',
    {
      timeout: 20_000,
    },
    async () => {
      const reply = await mountReady();
      postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_dup', spec: SPEC, listing: LISTING });
      await expect.element(page.getByRole('button', { name: 'Submit for review' })).toBeVisible();
      // Past the bridge's 5 s window, which drops a repeated request id silently.
      await new Promise((resolve) => setTimeout(resolve, 5_200));
      postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_dup', spec: SPEC, listing: LISTING });
      await vi.waitFor(() => expect(errorsFor('rq_dup')).toEqual(['duplicate request']));
      await vi.waitFor(() =>
        expect(page.getByRole('button', { name: 'Submit for review' }).elements()).toHaveLength(1)
      );
      await page.getByRole('button', { name: 'Cancel' }).click();
      // Two requests share the id, so two replies: the duplicate's refusal, then the decline.
      await vi.waitFor(() =>
        expect(errorsFor('rq_dup')).toEqual(['duplicate request', 'declined'])
      );
    }
  );

  test('refuses in mod review', async () => {
    const reply = await mountReady({ reviewMode: true } as never);
    postFromBlock('SUBMIT_REMIX_APP', { requestId: 'rq_rev', spec: SPEC, listing: LISTING });
    expect((await reply('REMIX_SUBMIT_RESULT', 'rq_rev')).error).toBe('review-mode');
  });
});
