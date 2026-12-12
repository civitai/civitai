import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { useDialogStore } from '~/components/Dialog/dialogStore';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import type * as TrpcMod from '~/utils/trpc';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import { makeInertSubRouter, makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * PUBLISH_GENERATION_OUTPUTS without the host's confirm, on the viewer's standing opt-in.
 *
 * The host may TRY the standing procedure only on a real gesture in this app's frame; the server
 * decides whether each workflow was submitted on this page load. Anything else, and any refusal
 * of the standing step, draws the confirm for the same request. The 🔴 case is the Moderation Lead's red control: consent
 * remembered + no gesture = no publish without a click.
 *
 * A driven MessageEvent carries no activation, so `navigator.userActivation` is stubbed and focus
 * is put on the iframe; these prove the host's DECISION. That a real click inside a sandboxed
 * cross-origin frame does produce activation + frame focus is a separate check (see the PR).
 */

const { publishMutate, standingMutate, optOutMutate, submitMutate, pollMutate, flags, notify } =
  vi.hoisted(() => ({
    notify: vi.fn(),
    pollMutate: vi.fn(),
    publishMutate: vi.fn(),
    standingMutate: vi.fn(),
    optOutMutate: vi.fn(),
    submitMutate: vi.fn(),
    flags: { standingOn: true },
  }));

// The notice is a Mantine notification; capture it and render its body below.
vi.mock('@mantine/notifications', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  showNotification: (...a: unknown[]) => notify(...a),
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => {
  const real = await importOriginal<typeof FeatureFlagsMod>();
  return {
    ...real,
    useOptionalFeatureFlags: () => ({
      ...(real.useOptionalFeatureFlags() ?? {}),
      appPublishStandingConsent: flags.standingOn,
    }),
  };
});

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  setTrpcBatchingEnabled: vi.fn(),
  trpc: makeTrpcProxy(
    {
      'blocks.submitWorkflow': { useMutation: () => ({ mutateAsync: submitMutate }) },
      'blocks.publishGenerationOutputs': { useMutation: () => ({ mutateAsync: publishMutate }) },
      'blocks.pollWorkflow': { useMutation: () => ({ mutateAsync: pollMutate }) },
      'apps.shared': makeInertSubRouter(),
      'apps.storage': makeInertSubRouter(),
    },
    {
      useUtils: () => ({
        client: {
          blocks: {
            publishGenerationOutputsStanding: { mutate: standingMutate },
            optOutPublishStanding: { mutate: optOutMutate },
          },
        },
      }),
    }
  ),
}));

// eslint-disable-next-line import/first
import { PageBlockHost } from '~/components/AppBlocks/PageBlockHost';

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

function listenForReply() {
  const received: Array<{ type: string; payload: unknown }> = [];
  const cw = iframe().contentWindow;
  if (!cw) throw new Error('iframe contentWindow missing');
  const handler = (e: MessageEvent) => {
    const d = e.data as { type?: string; payload?: unknown } | null;
    if (d && typeof d.type === 'string') received.push({ type: d.type, payload: d.payload });
  };
  cw.addEventListener('message', handler);
  return {
    last: (type: string) => [...received].reverse().find((m) => m.type === type),
    stop: () => cw.removeEventListener('message', handler),
  };
}

const SAME_ORIGIN_SRC = `${window.location.origin}/`;
const baseProps = {
  appBlockId: 'apb_test',
  blockId: 'grid-app',
  appId: 'app_test',
  blockInstanceId: 'page_apb_test',
  appName: 'Grid App',
  iframeSrc: SAME_ORIGIN_SRC,
  surface: 'page-run' as const,
  bootSkeleton: false,
  sandbox: 'allow-scripts',
  trustTier: 'internal' as const,
  slug: 'grid-app',
  versionSha: 'sha_running',
  token: 'tok_abc',
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  declaredScopes: ['ai:write:budgeted'],
  missingScopes: [] as string[],
  needsConsent: false,
  tokenError: false,
  viewer: { id: 42, username: 'tester' },
  theme: 'light' as const,
};

async function mountReady(overrides: Partial<typeof baseProps> = {}) {
  renderWithProviders(
    <>
      <PageBlockHost {...baseProps} {...overrides} />
      <DialogProvider />
    </>
  );
  await vi.waitFor(() => {
    if (!iframe().contentWindow) throw new Error('not mounted yet');
  });
  await vi.waitFor(() => {
    postFromBlock('BLOCK_READY', {});
    if (iframe().getAttribute('data-block-ready') !== 'true') throw new Error('not ready yet');
  });
}

/** The app submits a workflow through the host, as LC's generate does. */
async function submitThisMount(workflowId: string) {
  submitMutate.mockResolvedValueOnce({ snapshot: { workflowId, status: 'pending' } });
  const replies = listenForReply();
  postFromBlock('SUBMIT_WORKFLOW', { requestId: `rq_submit_${workflowId}`, body: {} });
  await vi.waitFor(() => {
    if (!replies.last('WORKFLOW_SUBMITTED')) throw new Error('no submit reply yet');
  });
  replies.stop();
}

function setActivation(isActive: boolean | undefined) {
  if (isActive === undefined) {
    delete (navigator as unknown as Record<string, unknown>).userActivation;
    return;
  }
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true,
    value: { isActive, hasBeenActive: isActive },
  });
}

/** A click inside the app: activation on, focus on the app's frame. */
function clickInApp() {
  setActivation(true);
  iframe().focus();
}

async function lastReply(replies: ReturnType<typeof listenForReply>) {
  let payload: unknown;
  await vi.waitFor(() => {
    const r = replies.last('PUBLISH_RESULT');
    if (!r) throw new Error('no reply yet');
    payload = r.payload;
  });
  return payload;
}

const dialogCount = () => useDialogStore.getState().dialogs.length;

beforeEach(() => {
  useDialogStore.getState().closeAll();
  for (const fn of [
    publishMutate,
    standingMutate,
    optOutMutate,
    submitMutate,
    pollMutate,
    notify,
  ]) {
    fn.mockReset();
  }
  flags.standingOn = true;
  optOutMutate.mockResolvedValue({ ok: true });
});

afterEach(() => {
  setActivation(undefined);
  (document.activeElement as HTMLElement | null)?.blur?.();
});

describe('PageBlockHost — publishing without asking', () => {
  test('a click in the app, on a workflow this page submitted: publishes with no confirm and shows the notice', async () => {
    standingMutate.mockResolvedValue({ imageIds: [501, 502] });
    await mountReady();
    await submitThisMount('wf_1');
    const replies = listenForReply();

    clickInApp();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_1', workflowId: 'wf_1' });

    expect(await lastReply(replies)).toEqual({
      requestId: 'rq_1',
      result: { imageIds: [501, 502] },
    });
    expect(standingMutate).toHaveBeenCalledTimes(1);
    expect(standingMutate).toHaveBeenCalledWith({ blockToken: 'tok_abc', workflowId: 'wf_1' });
    expect(dialogCount()).toBe(0);
    expect(publishMutate).not.toHaveBeenCalled();
    // The notice names each published image with a link, and can turn the opt-in off.
    const notice = notify.mock.calls
      .map(([n]) => n as { id?: string; message?: ReactNode })
      .find((n) => n.id === 'block-publish-standing-rq_1');
    expect(notice).toBeDefined();
    renderWithProviders(<>{notice?.message}</>);
    await expect.element(page.getByTestId('block-publish-standing-notice')).toBeVisible();
    const links = page.getByTestId('block-publish-standing-notice-link').elements();
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/images/501', '/images/502']);
    await userEvent.click(page.getByTestId('block-publish-standing-turn-off'));
    expect(optOutMutate).toHaveBeenCalledWith({ appBlockId: 'apb_test' });
    replies.stop();
  });

  test('🔴 RED CONTROL: consent remembered, NO gesture: never tries the standing path, draws the confirm, publishes nothing without a click', async () => {
    // The server would say yes: only the host's gesture check stands between this and a publish.
    standingMutate.mockResolvedValue({ imageIds: [999] });
    await mountReady();
    await submitThisMount('wf_1');
    const replies = listenForReply();

    setActivation(false);
    iframe().focus();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_timer', workflowId: 'wf_1' });

    await vi.waitFor(() => expect(dialogCount()).toBe(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(standingMutate).not.toHaveBeenCalled();
    expect(publishMutate).not.toHaveBeenCalled();
    expect(replies.last('PUBLISH_RESULT')).toBeUndefined();
    replies.stop();
  });

  test('activation from a click on HOST chrome (focus not on the app frame): confirm', async () => {
    await mountReady();
    await submitThisMount('wf_1');
    setActivation(true);
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_chrome', workflowId: 'wf_1' });
    await vi.waitFor(() => expect(dialogCount()).toBe(1));
    expect(standingMutate).not.toHaveBeenCalled();
  });

  test('a workflow the host never saw submitted (the app posted it to the REST submit itself): tries the standing path', async () => {
    // Apps such as Custom Generators submit with a direct fetch to /api/v1/blocks/workflows/submit,
    // so no submit reply passes through the host; the server's per-mount record decides.
    standingMutate.mockResolvedValue({ imageIds: [701] });
    await mountReady();
    const replies = listenForReply();

    clickInApp();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_rest', workflowId: 'wf_rest' });

    expect(await lastReply(replies)).toEqual({ requestId: 'rq_rest', result: { imageIds: [701] } });
    expect(standingMutate).toHaveBeenCalledWith({ blockToken: 'tok_abc', workflowId: 'wf_rest' });
    expect(dialogCount()).toBe(0);
    expect(publishMutate).not.toHaveBeenCalled();
    replies.stop();
  });

  test('flag off: confirm, with no opt-in offered', async () => {
    flags.standingOn = false;
    await mountReady();
    await submitThisMount('wf_1');
    clickInApp();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_off', workflowId: 'wf_1' });
    await vi.waitFor(() => expect(dialogCount()).toBe(1));
    expect(standingMutate).not.toHaveBeenCalled();
    expect(
      typeof (useDialogStore.getState().dialogs[0].props as { message?: unknown }).message
    ).toBe('string');
  });

  test('a refusal of the standing step (not opted in, burst, older server) asks for the SAME request', async () => {
    standingMutate.mockRejectedValue(
      Object.assign(new Error('nope'), { data: { code: 'FORBIDDEN' } })
    );
    publishMutate.mockResolvedValue({ imageIds: [77] });
    await mountReady();
    await submitThisMount('wf_1');
    const replies = listenForReply();
    clickInApp();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_ask', workflowId: 'wf_1' });

    await vi.waitFor(() => expect(dialogCount()).toBe(1));
    expect(replies.last('PUBLISH_RESULT')).toBeUndefined();
    await userEvent.click(page.getByRole('button', { name: 'Publish' }));
    expect(await lastReply(replies)).toEqual({ requestId: 'rq_ask', result: { imageIds: [77] } });
    replies.stop();
  });

  test('a refusal of the publish itself is the block’s answer, with no confirm', async () => {
    standingMutate.mockRejectedValue(
      Object.assign(new Error('workflow has no available outputs to publish'), {
        data: { code: 'BAD_REQUEST' },
      })
    );
    await mountReady();
    await submitThisMount('wf_1');
    const replies = listenForReply();
    clickInApp();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_bad', workflowId: 'wf_1' });
    expect(await lastReply(replies)).toMatchObject({
      requestId: 'rq_bad',
      error: 'workflow has no available outputs to publish',
    });
    expect(dialogCount()).toBe(0);
    replies.stop();
  });
});

describe('PageBlockHost — the opt-in on the confirm', () => {
  test('unchecked by default: Publish sends no opt-in; ticked: Publish sends rememberConsent once', async () => {
    publishMutate.mockResolvedValue({ imageIds: [1] });
    await mountReady();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_a', workflowId: 'wf_a' });
    await expect.element(page.getByTestId('block-publish-standing-checkbox')).not.toBeChecked();
    await userEvent.click(page.getByRole('button', { name: 'Publish' }));
    await vi.waitFor(() => expect(publishMutate).toHaveBeenCalledTimes(1));
    expect(publishMutate).toHaveBeenLastCalledWith({ blockToken: 'tok_abc', workflowId: 'wf_a' });
    await vi.waitFor(() => expect(dialogCount()).toBe(0));
    await vi.waitFor(() =>
      expect(page.getByTestId('block-publish-standing-checkbox').elements()).toHaveLength(0)
    );

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_b', workflowId: 'wf_b' });
    await userEvent.click(page.getByTestId('block-publish-standing-checkbox'));
    await userEvent.click(page.getByRole('button', { name: 'Publish' }));
    await vi.waitFor(() => expect(publishMutate).toHaveBeenCalledTimes(2));
    expect(publishMutate).toHaveBeenLastCalledWith({
      blockToken: 'tok_abc',
      workflowId: 'wf_b',
      rememberConsent: true,
      runningVersionSha: 'sha_running',
    });
  });

  test('not offered where the viewer has not granted this app spending, since it could never save', async () => {
    publishMutate.mockResolvedValue({ imageIds: [1] });
    await mountReady({ declaredScopes: ['images:read'] });

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_d', workflowId: 'wf_d' });
    await expect.element(page.getByRole('button', { name: 'Publish' })).toBeVisible();
    expect(page.getByTestId('block-publish-standing-checkbox').elements()).toHaveLength(0);
  });

  test('not offered where the tab runs no known version, since it could never save', async () => {
    publishMutate.mockResolvedValue({ imageIds: [1] });
    await mountReady({ versionSha: null as unknown as string });

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_c', workflowId: 'wf_c' });
    await expect.element(page.getByRole('button', { name: 'Publish' })).toBeVisible();
    expect(page.getByTestId('block-publish-standing-checkbox').elements()).toHaveLength(0);
    await userEvent.click(page.getByRole('button', { name: 'Publish' }));
    await vi.waitFor(() => expect(publishMutate).toHaveBeenCalledTimes(1));
    expect(publishMutate).toHaveBeenLastCalledWith({ blockToken: 'tok_abc', workflowId: 'wf_c' });
  });
});

describe('PageBlockHost — the confirm names a workflow the app never listed', () => {
  test('polls it once before the confirm and says "1 image"', async () => {
    pollMutate.mockResolvedValue({
      snapshot: {
        workflowId: 'wf_stored',
        status: 'succeeded',
        outputs: [{ url: 'https://cdn/p.png', kind: 'image' }],
      },
    });
    await mountReady();
    postFromBlock('PUBLISH_GENERATION_OUTPUTS', {
      requestId: 'rq_kind',
      workflowId: 'wf_stored',
      imageIndexes: [0],
    });
    await vi.waitFor(() => expect(dialogCount()).toBe(1));
    expect(pollMutate).toHaveBeenCalledExactlyOnceWith({
      blockToken: 'tok_abc',
      workflowId: 'wf_stored',
      waitSeconds: 0,
    });
    await expect.element(page.getByText(/Publish 1 image/)).toBeVisible();
  });
});
