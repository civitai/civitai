import { StrictMode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';
import type * as TrpcModule from '~/utils/trpc';
import type * as BrowsingLevelModule from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as DialogStoreModule from '~/components/Dialog/dialogStore';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type { MediaUploadOnCompleteProps, UseMediaUploadProps } from '~/hooks/useMediaUpload';
import { formatDate } from '~/utils/date-helpers';

const POST_COUNT = 12;

const mocks = vi.hoisted(() => ({
  validateResult: {
    ok: true,
    issues: [] as { code: string; message: string; index?: number; day?: string }[],
    dailyLimit: 100,
    perDay: [] as { day: string; existing: number; incoming: number }[],
  },
  scheduleCalls: [] as {
    resourceIds?: number[];
    hideMeta?: boolean;
    posts: { clientKey?: string; publishedAt: Date; images?: { url: string }[] }[];
  }[],
  /** Throws on these call numbers (1-based), as a call the client stopped waiting for would. */
  throwOnCalls: [] as number[],
  throwMessage: '',
  /** Answer every post as made by an earlier attempt, at this time. */
  alreadyCreatedAt: null as Date | null,
  drafts: new Map<string, unknown>(),
  features: { batchPostScheduling: true, postPlanner: false } as Record<string, boolean>,
  folderCalls: [] as { collectionId: number; postIds?: number[] }[],
  /** Refuse every folder add with this message. */
  folderError: '',
  /** Every post id the scheduleBatch fake has handed out, unique across calls. */
  createdPostIds: [] as number[],
  /** While set, a folder add waits on it, so a test can look at the screen mid-request. */
  holdFolder: null as Promise<void> | null,
}));

vi.mock('idb-keyval', () => ({
  get: async (key: string) => mocks.drafts.get(key),
  set: async (key: string, value: unknown) => {
    mocks.drafts.set(key, value);
  },
  del: async (key: string) => {
    mocks.drafts.delete(key);
  },
}));
// The pick is a registry dialog too; answer it with a fixed version.
vi.mock('~/components/Dialog/triggers/resource-select', () => ({
  openResourceSelectModal: ({
    onSelect,
  }: {
    onSelect: (resource: { id: number; name: string; model: { name: string } }) => void;
  }) => onSelect({ id: 42, name: 'v2.0', model: { name: 'Neon Noir' } }),
}));

// A picked resource's card reads app context this harness does not mount.
vi.mock('~/components/ImageGeneration/GenerationForm/ResourceSelectCard', () => ({
  ResourceSelectCard: () => <div data-testid="batch-resource-card" />,
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => mocks.features,
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelModule>()),
  useBrowsingLevelDebounced: () => 1,
}));
// The confirm step is a registry dialog; the harness mounts no DialogProvider, so confirm inline.
vi.mock('~/components/Dialog/dialogStore', async (importOriginal) => ({
  ...(await importOriginal<typeof DialogStoreModule>()),
  dialogStore: {
    trigger: (args: { props?: { onConfirm?: () => void } }) => args.props?.onConfirm?.(),
    closeById: () => undefined,
  },
}));
// S3 never sees these tests: every dropped file completes as an uploaded image at once.
vi.mock('~/hooks/useMediaUpload', () => ({
  useMediaUpload: ({ onComplete }: UseMediaUploadProps<Record<string, unknown>>) => ({
    canAdd: true,
    error: undefined,
    loading: false,
    files: [],
    progress: 0,
    reset: () => undefined,
    removeFile: () => undefined,
    upload: async (data: { file: File }[]) => {
      data.forEach(({ file }, index) =>
        onComplete({
          status: 'added',
          url: `key-${file.name}`,
          index,
          name: file.name,
          mimeType: file.type,
          type: 'image',
          objectUrl: LOADABLE_IMAGE_DATA_URI,
          metadata: { width: 1, height: 1, hash: 'h', size: 1 },
          meta: {},
        } as MediaUploadOnCompleteProps)
      );
    },
  }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'profileFolders.getAll': {
      useQuery: () => ({
        data: { rows: [{ id: null, name: '', folders: [{ id: 31, name: 'Neon set' }] }] },
        isLoading: false,
      }),
    },
    'collection.bulkSaveItems': {
      useMutation: () => ({
        isPending: false,
        mutateAsync: async (input: { collectionId: number; postIds?: number[] }) => {
          mocks.folderCalls.push(input);
          if (mocks.holdFolder) await mocks.holdFolder;
          if (mocks.folderError) throw new Error(mocks.folderError);
          return {};
        },
      }),
    },
    'post.validateBatchSchedule': {
      useQuery: () => ({ data: mocks.validateResult, isFetching: false, isLoading: false }),
    },
    'post.scheduleBatch': {
      useMutation: () => ({
        isPending: false,
        mutateAsync: async (input: { posts: { clientKey?: string; publishedAt: Date }[] }) => {
          mocks.scheduleCalls.push(input);
          if (mocks.throwOnCalls.includes(mocks.scheduleCalls.length))
            throw new Error(
              mocks.throwMessage || `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`
            );
          const earlier = mocks.alreadyCreatedAt;
          return {
            created: input.posts.map((post) => {
              const postId = 1000 + mocks.createdPostIds.length;
              mocks.createdPostIds.push(postId);
              return {
                postId,
                publishedAt: (earlier ?? post.publishedAt).toISOString(),
                ...(earlier ? { alreadyCreated: true as const } : {}),
              };
            }),
          };
        },
      }),
    },
  }),
}));

const { BatchComposer } = await import('./BatchComposer');

function fileInput(): Promise<HTMLInputElement> {
  return vi.waitFor(() => {
    const el = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!el) throw new Error('dropzone file input not found');
    return el;
  });
}

async function uploadPosts(count: number, opts: { strict?: boolean } = {}) {
  const rendered = await renderWithProviders(
    opts.strict ? (
      <StrictMode>
        <BatchComposer />
      </StrictMode>
    ) : (
      <BatchComposer />
    ),
    { user: { id: 7, username: 'tester', muted: false, isModerator: false } }
  );
  const files = Array.from(
    { length: count },
    (_, i) => new File(['x'], `render-${i + 1}.png`, { type: 'image/png' })
  );
  await userEvent.upload(await fileInput(), files);
  await expect
    .element(page.getByTestId('batch-grouping-summary'))
    .toHaveTextContent(`${count} posts`);
  return rendered;
}

describe('BatchComposer', () => {
  beforeEach(() => {
    mocks.validateResult = { ok: true, issues: [], dailyLimit: 100, perDay: [] };
    mocks.scheduleCalls = [];
    mocks.throwOnCalls = [];
    mocks.throwMessage = '';
    mocks.alreadyCreatedAt = null;
    mocks.drafts.clear();
    mocks.features = { batchPostScheduling: true, postPlanner: false };
    mocks.folderCalls = [];
    mocks.folderError = '';
    mocks.createdPostIds = [];
    mocks.holdFolder = null;
  });

  test('a reload brings every uploaded image back from the draft', async () => {
    const rendered = await uploadPosts(3);
    expect(page.getByTestId('batch-media-thumb').elements()).toHaveLength(3);
    await vi.waitFor(() => {
      const [draft] = [...mocks.drafts.values()] as { media: unknown[] }[];
      expect(draft?.media).toHaveLength(3);
    });

    rendered.rerender(<div data-testid="between-reloads" />);
    await expect.element(page.getByTestId('between-reloads')).toBeInTheDocument();
    expect(page.getByTestId('batch-media-thumb').elements()).toHaveLength(0);
    rendered.rerender(<BatchComposer />);

    await expect.element(page.getByTestId('batch-grouping-summary')).toHaveTextContent('3 posts');
    await expect.poll(() => page.getByTestId('batch-media-thumb').elements().length).toBe(3);
    const thumbs = page.getByTestId('batch-media-thumb').elements();
    expect(thumbs.map((thumb) => thumb.getAttribute('data-status'))).toEqual([
      'added',
      'added',
      'added',
    ]);
    expect(thumbs.map((thumb) => thumb.querySelector('img')?.getAttribute('src'))).toEqual(
      expect.arrayContaining([expect.stringContaining('key-render-1.png')])
    );
  });

  test('a model picked in the composer fills {model} and {version} in the titles', async () => {
    await uploadPosts(2);
    await userEvent.click(page.getByTestId('batch-pick-promoted'));
    await expect.element(page.getByTestId('batch-promoted')).toHaveTextContent('Neon Noir v2.0');
    const template = page.getByTestId('batch-title-template');
    await expect.element(template).toHaveValue('{model} — {n}');
    await userEvent.fill(template, '{model} {version} #{n}');
    await userEvent.click(page.getByRole('radio', { name: 'List' }));
    await vi.waitFor(() => {
      const rows = page.getByTestId('batch-preview-list').element().querySelectorAll('tr');
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('Neon Noir v2.0 #1');
      expect(rows[1].textContent).toContain('Neon Noir v2.0 #2');
    });
  });

  test('preview times never land on the hour', async () => {
    await uploadPosts(POST_COUNT);
    await userEvent.click(page.getByRole('radio', { name: 'List' }));
    await vi.waitFor(() => {
      const cells = page.getByTestId('batch-preview-time').elements();
      expect(cells).toHaveLength(POST_COUNT);
      for (const cell of cells) expect(cell.textContent).not.toMatch(/:00 [AP]M$/);
    });
  });

  test('Review stays disabled with the reason while the validator reports issues', async () => {
    mocks.validateResult = {
      ok: false,
      issues: [{ code: 'cap', day: '2026-10-08', message: '2026-10-08 would have 7 posts' }],
      dailyLimit: 6,
      perDay: [],
    };
    await uploadPosts(POST_COUNT);
    const review = page.getByTestId('batch-review-button');
    await expect.element(review).toBeDisabled();
    await expect
      .element(page.getByTestId('batch-summary-rail'))
      .toHaveTextContent('Fix 1 conflict to continue');
    await expect
      .element(page.getByTestId('batch-issues'))
      .toHaveTextContent('2026-10-08 would have 7 posts');
  });

  test('schedules in chunks and reports the created count', async () => {
    await uploadPosts(POST_COUNT);
    const review = page.getByTestId('batch-review-button');
    await expect.element(review).toBeEnabled();
    await userEvent.click(review);

    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    await expect
      .element(page.getByTestId('batch-success-summary'))
      .toHaveTextContent(`${POST_COUNT} posts scheduled`);
    expect(mocks.scheduleCalls.map((call) => call.posts.length)).toEqual([2, 2, 2, 2, 2, 2]);
  });

  test('sends the shared resources once per call, not inside each image’s meta', async () => {
    await uploadPosts(2);
    await userEvent.click(page.getByRole('button', { name: 'Add resource' }));
    await expect.element(page.getByTestId('batch-resource-card')).toBeInTheDocument();
    await userEvent.click(page.getByTestId('batch-review-button'));
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    await expect.element(page.getByTestId('batch-success-summary')).toBeInTheDocument();
    const [call] = mocks.scheduleCalls;
    expect(call.resourceIds).toEqual([42]);
    // Prompts stay shown unless the creator asks.
    expect(call.hideMeta).toBe(false);
    expect(JSON.stringify(call.posts)).not.toContain('civitaiResources');
  });

  test('Hide prompts reaches every call of the batch', async () => {
    await uploadPosts(POST_COUNT);
    await userEvent.click(page.getByRole('switch', { name: 'Hide prompts' }));
    // Flipping only the switch is a draft change of its own.
    await expect
      .poll(() =>
        [...mocks.drafts.values()].some(
          (draft) => (draft as { hidePrompts?: boolean }).hidePrompts === true
        )
      )
      .toBe(true);
    await userEvent.click(page.getByTestId('batch-review-button'));
    await expect.element(page.getByText(/Shared: prompts hidden/)).toBeInTheDocument();
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    await expect.element(page.getByTestId('batch-success-summary')).toBeInTheDocument();
    expect(mocks.scheduleCalls.length).toBeGreaterThan(1);
    expect(mocks.scheduleCalls.every((call) => call.hideMeta === true)).toBe(true);
  });

  test('the success screen closes on Escape and leaves a fresh composer', async () => {
    await uploadPosts(POST_COUNT);
    await userEvent.click(page.getByTestId('batch-review-button'));
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);
    await expect
      .element(page.getByTestId('batch-success-summary'))
      .toHaveTextContent(`${POST_COUNT} posts scheduled`);

    await userEvent.keyboard('{Escape}');

    await expect.element(page.getByTestId('batch-progress-modal')).not.toBeInTheDocument();
    await expect.element(page.getByTestId('batch-review-button')).toBeInTheDocument();
  });

  test('submits each chunk once under StrictMode, with a key per post', async () => {
    await uploadPosts(POST_COUNT, { strict: true });
    await userEvent.click(page.getByTestId('batch-review-button'));
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    await expect
      .element(page.getByTestId('batch-success-summary'))
      .toHaveTextContent(`${POST_COUNT} posts scheduled`);
    expect(mocks.scheduleCalls.map((call) => call.posts.length)).toEqual([2, 2, 2, 2, 2, 2]);
    const keys = mocks.scheduleCalls.flatMap((call) => call.posts.map((post) => post.clientKey));
    expect(new Set(keys).size).toBe(POST_COUNT);
    expect(keys.every((key) => typeof key === 'string' && key.length > 0)).toBe(true);
  });

  test('an earlier attempt still holding the schedule reads as "still working", not a failure', async () => {
    mocks.throwOnCalls = [1];
    mocks.throwMessage = 'Another scheduling request is still running. Try again in a moment.';
    await uploadPosts(POST_COUNT);
    await userEvent.click(page.getByTestId('batch-review-button'));
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    const modal = page.getByTestId('batch-progress-modal');
    await expect.element(modal).toHaveTextContent('Still finishing an earlier attempt');
    await expect.element(modal).not.toHaveTextContent('failed');

    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect
      .element(page.getByTestId('batch-success-summary'))
      .toHaveTextContent(`${POST_COUNT} posts scheduled`);
  });

  test('a retry resends the same post keys and shows the time an earlier attempt set', async () => {
    mocks.throwOnCalls = [2];
    await uploadPosts(POST_COUNT);
    await userEvent.click(page.getByTestId('batch-review-button'));
    const schedule = page.getByTestId('batch-schedule-button');
    await expect.element(schedule).toBeEnabled();
    await userEvent.click(schedule);

    const modal = page.getByTestId('batch-progress-modal');
    await expect.element(modal).toHaveTextContent('2 scheduled, 10 failed');
    await expect.element(modal).not.toHaveTextContent('Nothing was created');

    // The server finished the call the client gave up on; it answers the retry with those posts.
    const original = new Date('2030-01-02T03:04:00.000Z');
    mocks.alreadyCreatedAt = original;
    await userEvent.click(page.getByRole('button', { name: 'Retry 10' }));

    const keysOf = (call: number) => mocks.scheduleCalls[call].posts.map((post) => post.clientKey);
    expect(keysOf(2)).toEqual(keysOf(1));
    await expect
      .element(page.getByTestId('batch-recognised'))
      .toHaveTextContent(formatDate(original, 'MMM D, h:mm A'));
  });

  test('several per post splits the images evenly and says so', async () => {
    await uploadPosts(7);
    await userEvent.click(page.getByRole('radio', { name: 'Several images per post' }));
    await userEvent.fill(page.getByTestId('batch-images-per-post'), '5');
    await expect
      .element(page.getByTestId('batch-grouping-summary'))
      .toHaveTextContent('2 posts of 3–4');
    await userEvent.fill(page.getByTestId('batch-images-per-post'), '7');
    await expect
      .element(page.getByTestId('batch-grouping-summary'))
      .toHaveTextContent('1 post of 7');
  });

  describe('review: image order', () => {
    async function openReviewOfOnePost() {
      await uploadPosts(4);
      await userEvent.click(page.getByRole('radio', { name: 'Several images per post' }));
      await userEvent.fill(page.getByTestId('batch-images-per-post'), '4');
      await expect.element(page.getByTestId('batch-grouping-summary')).toHaveTextContent('1 post');
      await userEvent.click(page.getByTestId('batch-review-button'));
      await expect.poll(() => thumbUrls()).toHaveLength(4);
    }
    const thumbUrls = () =>
      page
        .getByTestId('batch-review-thumb')
        .elements()
        .map((el) => el.getAttribute('data-url'));
    const sentUrls = () =>
      mocks.scheduleCalls.flatMap((c) => c.posts.flatMap((p) => p.images!.map((i) => i.url)));
    const names = (n: number[]) => n.map((i) => `key-render-${i}.png`);

    async function schedule() {
      const button = page.getByTestId('batch-schedule-button');
      await expect.element(button).toBeEnabled();
      await userEvent.click(button);
      await expect.element(page.getByTestId('batch-success-summary')).toBeInTheDocument();
    }

    test('without a drag the images are scheduled in upload order (control)', async () => {
      await openReviewOfOnePost();
      expect(thumbUrls()).toEqual(names([1, 2, 3, 4]));
      await schedule();
      expect(sentUrls()).toEqual(names([1, 2, 3, 4]));
    });

    test('dragging an image to a new place changes the order that is scheduled', async () => {
      await openReviewOfOnePost();
      // Keyboard drag: lift image 3, move it two places earlier, drop. The browser test renders
      // without Tailwind, so the thumbs stack in a column and "earlier" is up, not left.
      page.getByTestId('batch-review-thumb').nth(2).element().focus();
      const lifted = page.getByTestId('batch-review-thumb').nth(2).element();
      await userEvent.keyboard('{Space}');
      await vi.waitFor(() => expect(lifted.getAttribute('aria-pressed')).toBe('true'));
      // dnd-kit announces each move in its live region; wait for it before the next key.
      const announced = () => document.querySelector('[aria-live]')?.textContent ?? '';
      for (const target of [2, 1]) {
        await userEvent.keyboard('{ArrowUp}');
        await vi.waitFor(() => expect(announced()).toContain(`key-render-${target}.png.`));
      }
      await userEvent.keyboard('{Space}');
      await expect.poll(() => thumbUrls()).toEqual(names([3, 1, 2, 4]));
      await schedule();
      expect(sentUrls()).toEqual(names([3, 1, 2, 4]));
    });
  });
  test('with folders off there is no folder picker', async () => {
    mocks.features = { ...mocks.features, profileRedesign: true, profileFolders: false };
    await uploadPosts(2);
    await expect.element(page.getByRole('switch', { name: 'Hide prompts' })).toBeInTheDocument();
    expect(page.getByTestId('batch-folder-select').elements()).toHaveLength(0);
  });

  describe('with profile folders on', () => {
    beforeEach(() => {
      mocks.features = { ...mocks.features, profileRedesign: true, profileFolders: true };
    });

    async function pickFolder() {
      await userEvent.click(page.getByTestId('batch-folder-select'));
      await userEvent.click(page.getByRole('option', { name: 'Neon set' }));
    }

    async function scheduleIntoFolder() {
      await uploadPosts(POST_COUNT);
      await pickFolder();
      await userEvent.click(page.getByTestId('batch-review-button'));
      await expect.element(page.getByText(/Shared: folder Neon set/)).toBeInTheDocument();
      const schedule = page.getByTestId('batch-schedule-button');
      await expect.element(schedule).toBeEnabled();
      await userEvent.click(schedule);
      await expect.element(page.getByTestId('batch-success-summary')).toBeInTheDocument();
    }

    const sentIds = (calls: typeof mocks.folderCalls) =>
      calls.flatMap((call) => call.postIds ?? []).sort((a, b) => a - b);

    test('every created post goes into the picked folder', async () => {
      await scheduleIntoFolder();
      await expect.element(page.getByTestId('batch-folder-added')).toHaveTextContent('Neon set');
      // One folder add per scheduled chunk, carrying that chunk's post ids.
      expect(mocks.folderCalls).toHaveLength(mocks.scheduleCalls.length);
      expect(mocks.folderCalls.map((call) => call.collectionId)).toEqual(
        mocks.folderCalls.map(() => 31)
      );
      expect(mocks.createdPostIds).toHaveLength(POST_COUNT);
      expect(sentIds(mocks.folderCalls)).toEqual(mocks.createdPostIds);
    });

    test('a refused folder add keeps the posts and the retry sends exactly the missed ones', async () => {
      mocks.folderError = 'Folders are not available';
      await scheduleIntoFolder();
      const missed = page.getByTestId('batch-folder-missed');
      await expect
        .element(missed)
        .toHaveTextContent(`${POST_COUNT} posts were scheduled but not added to Neon set`);
      expect(mocks.createdPostIds).toHaveLength(POST_COUNT);

      // Refused again: the warning stays throughout and nothing claims success, even mid-request.
      let release = () => undefined as void;
      mocks.holdFolder = new Promise<void>((resolve) => (release = resolve));
      let before = mocks.folderCalls.length;
      await userEvent.click(page.getByRole('button', { name: 'Add to folder again' }));
      await expect.poll(() => mocks.folderCalls.length).toBeGreaterThan(before);
      await expect.element(missed).toHaveTextContent(`${POST_COUNT} posts were scheduled`);
      expect(page.getByTestId('batch-folder-added').elements()).toHaveLength(0);
      mocks.holdFolder = null;
      release();
      await expect.element(page.getByRole('button', { name: 'Add to folder again' })).toBeEnabled();
      await expect.element(missed).toHaveTextContent(`${POST_COUNT} posts were scheduled`);
      expect(page.getByTestId('batch-folder-added').elements()).toHaveLength(0);

      mocks.folderError = '';
      before = mocks.folderCalls.length;
      await userEvent.click(page.getByRole('button', { name: 'Add to folder again' }));
      await expect.element(page.getByTestId('batch-folder-added')).toBeInTheDocument();
      expect(page.getByTestId('batch-folder-missed').elements()).toHaveLength(0);
      expect(sentIds(mocks.folderCalls.slice(before))).toEqual(mocks.createdPostIds);
    });

    test('a picked folder survives a reload through the draft', async () => {
      const rendered = await uploadPosts(2);
      await pickFolder();
      await expect
        .poll(() =>
          [...mocks.drafts.values()].some(
            (draft) => (draft as { folderId?: number | null }).folderId === 31
          )
        )
        .toBe(true);
      rendered.rerender(<div data-testid="between-reloads" />);
      await expect.element(page.getByTestId('between-reloads')).toBeInTheDocument();
      rendered.rerender(<BatchComposer />);
      await expect.element(page.getByTestId('batch-folder-select')).toHaveValue('Neon set');
    });
  });
});
