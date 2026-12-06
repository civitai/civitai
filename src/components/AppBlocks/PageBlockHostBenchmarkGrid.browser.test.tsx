import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page } from 'vitest/browser';
import { useDialogStore } from '~/components/Dialog/dialogStore';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { expectReplyKeys } from '../../../test/expectReplyKeys';

/**
 * App Blocks Model-Benchmarking shared-grid host bridges — the host-handler tests
 * for the two new page-only affordances:
 *   • PUBLISH_GENERATION_OUTPUTS → HOST-CHROME CONSENT confirm → (on confirm)
 *     blocks.publishGenerationOutputs → PUBLISH_RESULT. The explicit confirm click
 *     is the consent boundary; a dismiss settles the block with an error.
 *   • GET_IMAGES_BY_IDS → blocks.getImagesByIds → IMAGES_RESULT (per-viewer gated;
 *     an empty id list short-circuits to an empty result without a server call).
 *
 * Mounts the REAL PageBlockHost and drives the actual postMessage bridge.
 */

const { publishMutate, getImagesMutate, previewPostMutate, createPostMutate } = vi.hoisted(() => ({
  publishMutate: vi.fn(),
  getImagesMutate: vi.fn(),
  previewPostMutate: vi.fn(),
  createPostMutate: vi.fn(),
}));

vi.mock('~/utils/trpc', () => ({
  setTrpcBatchingEnabled: vi.fn(),
  trpc: {
    // Collection follow/unfollow host bridge (SET_COLLECTION_FOLLOW). Both
    // hosts register the handler, so every host-rendering suite needs these
    // two session-authed mutations present on the mocked client.
    collection: {
      follow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      unfollow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    generation: {
      resolveWildcardPack: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      resolveResourceFile: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    blocks: {
      submitWorkflow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getMyBuzzBalance: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getMyViewer: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getMyBuzzTransactions: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getMyBuzzAccounts: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getMyDailyCompensation: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      estimateWorkflow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      pollWorkflow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      cancelWorkflow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      queryAppWorkflows: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      cancelAppWorkflow: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      publishGenerationOutputs: { useMutation: () => ({ mutateAsync: publishMutate }) },
      getImagesByIds: { useMutation: () => ({ mutateAsync: getImagesMutate }) },
      getWorkflowMedia: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      // CREATE_POST_FROM_APP is TWO block-token mutations — the read-only preview
      // that resolves the consent payload, and the write. PageBlockHost reads both
      // at render, so a mock missing either makes the WHOLE component throw.
      previewPostFromApp: { useMutation: () => ({ mutateAsync: previewPostMutate }) },
      createPostFromApp: { useMutation: () => ({ mutateAsync: createPostMutate }) },
    },
    apps: {
      shared: {
        append: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        update: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        vote: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        unvote: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        withdraw: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        report: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
      storage: {
        set: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        delete: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
    },
    useUtils: () => ({
      apps: {
        shared: {
          list: { fetch: vi.fn() },
          getCount: { fetch: vi.fn() },
          getCounts: { fetch: vi.fn() },
          get: { fetch: vi.fn() },
        },
        storage: {
          get: { fetch: vi.fn() },
          list: { fetch: vi.fn() },
          getQuota: { fetch: vi.fn() },
        },
      },
    }),
  },
}));

// eslint-disable-next-line import/first
import { PageBlockHost } from '~/components/AppBlocks/PageBlockHost';

function postFromBlock(type: string, payload?: unknown) {
  const iframeEl = page.getByTestId('app-page-iframe').element() as HTMLIFrameElement;
  const cw = iframeEl.contentWindow;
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
  const iframeEl = page.getByTestId('app-page-iframe').element() as HTMLIFrameElement;
  const cw = iframeEl.contentWindow;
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

function lastDialog() {
  const dialogs = useDialogStore.getState().dialogs;
  if (dialogs.length === 0) throw new Error('no modal opened');
  return dialogs[dialogs.length - 1];
}

const SAME_ORIGIN_SRC = `${window.location.origin}/`;
const baseProps = {
  appBlockId: 'apb_test',
  blockId: 'benchmark-app',
  appId: 'app_test',
  blockInstanceId: 'page_apb_test',
  appName: 'Benchmark App',
  iframeSrc: SAME_ORIGIN_SRC,
  // The public run surface. Required since the init-fragment gate keys on it.
  surface: 'page-run' as const,
  // Required. These suites cover the DEFAULT (host-veil) presentation;
  // the bootSkeleton path is covered in PageBlockHostLaunchReveal.
  bootSkeleton: false,
  sandbox: 'allow-scripts',
  trustTier: 'internal' as const,
  slug: 'benchmark-app',
  token: 'tok_abc',
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  declaredScopes: ['ai:write:budgeted'],
  missingScopes: [] as string[],
  needsConsent: false,
  tokenError: false,
  viewer: { id: 42, username: 'tester' },
  theme: 'light' as const,
};

async function driveToReady() {
  await vi.waitFor(() => {
    const el = page.getByTestId('app-page-iframe').element() as HTMLIFrameElement;
    if (!el.contentWindow) throw new Error('not mounted yet');
  });
  await vi.waitFor(() => {
    postFromBlock('BLOCK_READY', {});
    const el = page.getByTestId('app-page-iframe').element() as HTMLIFrameElement;
    if (el.getAttribute('data-block-ready') !== 'true') throw new Error('not ready yet');
  });
}

type ConfirmProps = { onConfirm: () => Promise<void> | void; onCancel: () => void };

describe('PageBlockHost PUBLISH_GENERATION_OUTPUTS (consent-gated publish)', () => {
  beforeEach(() => {
    useDialogStore.getState().closeAll();
    publishMutate.mockReset();
  });

  test('opens a host-chrome consent confirm; on CONFIRM calls the mutation (token bound) and replies imageIds', async () => {
    publishMutate.mockResolvedValue({ imageIds: [101, 102] });
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', {
      requestId: 'rq_pub',
      workflowId: 'wf_1',
      imageIndexes: [0, 1],
    });

    // A confirm dialog (consent) opens BEFORE any mutation.
    await vi.waitFor(() => expect(useDialogStore.getState().dialogs).toHaveLength(1));
    expect(publishMutate).not.toHaveBeenCalled();

    // Simulate the user clicking "Publish".
    await (lastDialog().props as ConfirmProps).onConfirm();

    expect(publishMutate).toHaveBeenCalledWith({
      blockToken: 'tok_abc',
      workflowId: 'wf_1',
      imageIndexes: [0, 1],
    });
    await vi.waitFor(() => {
      const r = replies.last('PUBLISH_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_pub', result: { imageIds: [101, 102] } });
      expectReplyKeys('PUBLISH_GENERATION_OUTPUTS', 'success', ['result'], r.payload);
    });
    replies.stop();
  });

  test('on DISMISS (consent declined) replies an error and NEVER calls the mutation', async () => {
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_no', workflowId: 'wf_2' });
    await vi.waitFor(() => expect(useDialogStore.getState().dialogs).toHaveLength(1));

    (lastDialog().props as ConfirmProps).onCancel();

    await vi.waitFor(() => {
      const r = replies.last('PUBLISH_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_no', error: 'publish canceled' });
      expectReplyKeys('PUBLISH_GENERATION_OUTPUTS', 'error', ['error'], r.payload);
    });
    expect(publishMutate).not.toHaveBeenCalled();
    replies.stop();
  });

  test('an empty imageIndexes means "publish all" — the mutation is called WITHOUT imageIndexes', async () => {
    publishMutate.mockResolvedValue({ imageIds: [7] });
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', {
      requestId: 'rq_all',
      workflowId: 'wf_all',
      imageIndexes: [],
    });
    await vi.waitFor(() => expect(useDialogStore.getState().dialogs).toHaveLength(1));
    await (lastDialog().props as ConfirmProps).onConfirm();

    // Empty selection normalizes to "publish all" — no imageIndexes on the wire
    // (so the server never sees `[]` → BAD_REQUEST).
    expect(publishMutate).toHaveBeenCalledWith({ blockToken: 'tok_abc', workflowId: 'wf_all' });
    await vi.waitFor(() => {
      const r = replies.last('PUBLISH_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_all', result: { imageIds: [7] } });
    });
    replies.stop();
  });

  test('a request with no workflowId is dropped (no consent dialog, no reply)', async () => {
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', { requestId: 'rq_bad' });

    await new Promise((r) => setTimeout(r, 150));
    expect(useDialogStore.getState().dialogs).toHaveLength(0);
    expect(replies.last('PUBLISH_RESULT')).toBeUndefined();
    expect(publishMutate).not.toHaveBeenCalled();
    replies.stop();
  });

  test('items: ONE confirm for every workflow, stating the count, then one mutation call', async () => {
    const result = {
      imageIds: [11, 21],
      items: [
        { workflowId: 'wf_a', published: [{ index: 0, imageId: 11 }], failedIndexes: [] },
        { workflowId: 'wf_b', published: [{ index: 1, imageId: 21 }], failedIndexes: [] },
      ],
    };
    publishMutate.mockResolvedValue(result);
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', {
      requestId: 'rq_batch',
      items: [
        { workflowId: 'wf_a', imageIndexes: [0] },
        { workflowId: 'wf_b', imageIndexes: [1] },
      ],
    });

    await vi.waitFor(() => expect(useDialogStore.getState().dialogs).toHaveLength(1));
    expect(String((lastDialog().props as { message?: unknown }).message)).toContain(
      'Publish 2 results from 2 generations'
    );
    expect(publishMutate).not.toHaveBeenCalled();
    await (lastDialog().props as ConfirmProps).onConfirm();

    expect(publishMutate).toHaveBeenCalledTimes(1);
    expect(publishMutate).toHaveBeenCalledWith({
      blockToken: 'tok_abc',
      items: [
        { workflowId: 'wf_a', imageIndexes: [0] },
        { workflowId: 'wf_b', imageIndexes: [1] },
      ],
    });
    await vi.waitFor(() => {
      const r = replies.last('PUBLISH_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_batch', result });
    });
    replies.stop();
  });

  test('a malformed batch is answered with an error, with no confirm and no mutation', async () => {
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('PUBLISH_GENERATION_OUTPUTS', {
      requestId: 'rq_both',
      workflowId: 'wf_a',
      items: [{ workflowId: 'wf_b' }],
    });

    await vi.waitFor(() => {
      const r = replies.last('PUBLISH_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_both', error: 'send either workflowId or items' });
    });
    expect(useDialogStore.getState().dialogs).toHaveLength(0);
    expect(publishMutate).not.toHaveBeenCalled();
    replies.stop();
  });
});

describe('PageBlockHost GET_IMAGES_BY_IDS (per-viewer gated read)', () => {
  beforeEach(() => {
    useDialogStore.getState().closeAll();
    getImagesMutate.mockReset();
  });

  test('forwards the ids + token and replies the gated projection VERBATIM', async () => {
    // The host is a pass-through by design: the moderation decision is the
    // server's and the host must not re-derive, summarise or drop any part of it
    // (`PageBlockHost.tsx` sends the mutation's `result` straight back). So the
    // fixture carries EVERY wire shape at once, and the `toEqual` below is what
    // pins all of them — `ratingPending` in particular is the only signal telling
    // a grid "show this, but claim no rating", and it would go missing silently
    // if someone ever added a projection here.
    const images = [
      // A rated, within-ceiling image: the full projection.
      {
        imageId: 1,
        status: 'visible',
        nsfwLevel: 1,
        contentRating: 'g',
        url: 'edge:1',
        width: 512,
        height: 512,
      },
      // Withheld — above the ceiling, flagged, OR (for a non-author) not yet
      // rated. All three collapse to this one token on purpose.
      { imageId: 2, status: 'hidden' },
      // The viewer's OWN not-yet-rated image: url, and NO rating fields.
      {
        imageId: 3,
        status: 'visible',
        ratingPending: true,
        url: 'edge:3',
        width: 512,
        height: 512,
      },
    ];
    getImagesMutate.mockResolvedValue({ images });
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('GET_IMAGES_BY_IDS', { requestId: 'rq_get', imageIds: [1, 2, 3] });

    expect(getImagesMutate).toHaveBeenCalledWith({ blockToken: 'tok_abc', imageIds: [1, 2, 3] });
    await vi.waitFor(() => {
      const r = replies.last('IMAGES_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_get', result: { images } });
    });
    const payload = replies.last('IMAGES_RESULT')!.payload as {
      result: { images: Array<Record<string, unknown>> };
    };
    // The hidden entry carries NO url on the wire…
    expect(payload.result.images[1]).not.toHaveProperty('url');
    // …and the owner's unrated entry asserts NO rating. (`toEqual` already
    // forbids extra keys; named so a "helpful default" has to delete a line.)
    expect(payload.result.images[2]).toHaveProperty('ratingPending', true);
    expect(payload.result.images[2]).not.toHaveProperty('nsfwLevel');
    expect(payload.result.images[2]).not.toHaveProperty('contentRating');
    replies.stop();
  });

  test('an empty id list short-circuits to an empty result WITHOUT a server call', async () => {
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('GET_IMAGES_BY_IDS', { requestId: 'rq_empty', imageIds: [] });

    await vi.waitFor(() => {
      const r = replies.last('IMAGES_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_empty', result: { images: [] } });
    });
    expect(getImagesMutate).not.toHaveBeenCalled();
    replies.stop();
  });

  test('a server error is surfaced as the IMAGES_RESULT error variant', async () => {
    getImagesMutate.mockRejectedValue(new Error('boom'));
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('GET_IMAGES_BY_IDS', { requestId: 'rq_err', imageIds: [5] });

    await vi.waitFor(() => {
      const r = replies.last('IMAGES_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_err', error: 'boom' });
    });
    replies.stop();
  });
});

/** CREATE_POST_FROM_APP: preview → consent → `createPostFromApp` → `CREATE_POST_RESULT`. */
describe('PageBlockHost CREATE_POST_FROM_APP (consent-gated post)', () => {
  const PREVIEW = {
    title: null,
    detail: null,
    tags: [],
    droppedTags: [],
    // Three images from two sources, so a count taken from `sources` cannot pass.
    images: [1, 2, 3].map((n) => ({
      url: `https://image.civitai.com/x/post-preview-${n}.jpeg`,
      width: 512,
      height: 512,
    })),
    gallery: null,
  };

  beforeEach(() => {
    useDialogStore.getState().closeAll();
    previewPostMutate.mockReset();
    createPostMutate.mockReset();
  });

  test('on CONFIRM writes with the previewed image count and replies { result }', async () => {
    previewPostMutate.mockResolvedValue(PREVIEW);
    createPostMutate.mockResolvedValue({ postId: 901 });
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('CREATE_POST_FROM_APP', {
      requestId: 'rq_post',
      sources: [{ workflowId: 'wf_1' }, { workflowId: 'wf_2' }],
    });

    await vi.waitFor(() => expect(useDialogStore.getState().dialogs).toHaveLength(1));
    expect(createPostMutate).not.toHaveBeenCalled();
    await (lastDialog().props as ConfirmProps).onConfirm();

    expect(createPostMutate).toHaveBeenCalledWith({
      blockToken: 'tok_abc',
      sources: [{ workflowId: 'wf_1' }, { workflowId: 'wf_2' }],
      confirmedImageCount: 3,
    });
    expect(createPostMutate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      const r = replies.last('CREATE_POST_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_post', result: { postId: 901 } });
      expectReplyKeys('CREATE_POST_FROM_APP', 'success', ['result'], r.payload);
    });
    replies.stop();
  });

  test('no sources is refused with { error } before any server call', async () => {
    renderWithProviders(<PageBlockHost {...baseProps} />);
    await driveToReady();
    const replies = listenForReply();

    postFromBlock('CREATE_POST_FROM_APP', { requestId: 'rq_empty', sources: [] });

    await vi.waitFor(() => {
      const r = replies.last('CREATE_POST_RESULT');
      if (!r) throw new Error('no reply yet');
      expect(r.payload).toEqual({ requestId: 'rq_empty', error: 'no images to post' });
      expectReplyKeys('CREATE_POST_FROM_APP', 'error', ['error'], r.payload);
    });
    expect(previewPostMutate).not.toHaveBeenCalled();
    expect(useDialogStore.getState().dialogs).toHaveLength(0);
    replies.stop();
  });
});
