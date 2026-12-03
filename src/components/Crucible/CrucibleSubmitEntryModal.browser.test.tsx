import { beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PARTICIPATION_BANNED_MESSAGE } from '~/shared/constants/participation-ban.constants';
import { CRUCIBLE_ENTRIES_CLOSED_MESSAGE } from '~/shared/constants/crucible.constants';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import type * as NotificationsModule from '~/utils/notifications';
import type * as TrpcModule from '~/utils/trpc';
import type * as CurrentUserModule from '~/hooks/useCurrentUser';
import type * as DialogProviderModule from '~/components/Dialog/DialogProvider';
import type * as MediaUploadModule from '~/hooks/useMediaUpload';
import type * as GeneratorPickerModule from '~/components/EntrySubmit/GeneratorMediaPicker';
import type * as BuzzButtonModule from '~/components/Buzz/BuzzTransactionButton';
import type * as EdgeMediaModule from '~/components/EdgeMedia/EdgeMedia';
import { ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';

/**
 * What a selection costs decides which button submits it: a charge goes through
 * `BuzzTransactionButton`, a free entry through a plain button. Inverted, a free entry asks the
 * entrant for Buzz the server never takes — or a paid one skips the balance check and purchase
 * prompt. The cost math has unit tests; this covers its wiring into the footer.
 */

const mocks = vi.hoisted(() => ({
  images: [] as { id: number; [key: string]: unknown }[],
  myImagesInputs: [] as Record<string, unknown>[],
  createEntryPost: vi.fn(),
  upload: vi.fn(),
  downloadGeneratorImages: vi.fn(),
  notifyGeneratorImportFailures: vi.fn(),
  submitEntry: vi.fn(),
  uploadOnComplete: undefined as undefined | ((props: unknown, context: unknown) => void),
  addImageOnSuccess: undefined as undefined | ((image: { id: number }) => void),
  showErrorNotification: vi.fn(),
  reasonsById: {} as Record<number, string[]>,
  minVotes: 0,
  user: { id: 42, muted: false } as { id: number; muted: boolean; meta?: unknown },
}));

vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsModule>()),
  showErrorNotification: mocks.showErrorNotification,
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: {
      useUtils: () => ({ image: { getMyImages: { invalidate: vi.fn() } } }),
      image: {
        getMyImages: {
          useInfiniteQuery: (input: Record<string, unknown>) => {
            mocks.myImagesInputs.push(input);
            return {
              data: { pages: [{ items: mocks.images }] },
              isLoading: false,
              hasNextPage: false,
              fetchNextPage: vi.fn(),
              isFetchingNextPage: false,
            };
          },
        },
      },
      post: {
        addImage: {
          useMutation: (opts: { onSuccess: (image: { id: number }) => void }) => {
            mocks.addImageOnSuccess = opts.onSuccess;
            return mutation();
          },
        },
      },
      crucible: {
        createEntryPost: {
          useMutation: () => ({ ...mutation(), mutateAsync: mocks.createEntryPost }),
        },
        submitEntry: { useMutation: () => ({ ...mutation(), mutateAsync: mocks.submitEntry }) },
        getMinVotesToPlace: {
          // Answers only when asked, as the real query does when `enabled` is false.
          useQuery: (_: unknown, opts?: { enabled?: boolean }) => ({
            data: opts?.enabled ? { minVotes: mocks.minVotes } : undefined,
          }),
        },
        getById: { useQuery: () => ({ data: { viewerEntries: [] } }) },
        checkEntryEligibility: {
          useQuery: () => ({
            data: mocks.images.map(({ id }) => ({
              imageId: id,
              reasons: mocks.reasonsById[id] ?? [],
            })),
          }),
        },
      },
    },
  };
});

vi.mock('~/hooks/useCurrentUser', async (importOriginal) => ({
  ...(await importOriginal<typeof CurrentUserModule>()),
  useCurrentUser: () => mocks.user,
}));

vi.mock('~/components/Dialog/DialogProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof DialogProviderModule>()),
  useDialogContext: () => ({ opened: true, onClose: vi.fn() }),
}));

vi.mock('~/hooks/useMediaUpload', async (importOriginal) => ({
  ...(await importOriginal<typeof MediaUploadModule>()),
  useMediaUpload: ({ onComplete }: { onComplete: typeof mocks.uploadOnComplete }) => {
    mocks.uploadOnComplete = onComplete;
    return { upload: mocks.upload, files: [], progress: 0, canAdd: true, loading: false };
  },
}));

vi.mock('~/components/EntrySubmit/GeneratorMediaPicker', async (importOriginal) => ({
  ...(await importOriginal<typeof GeneratorPickerModule>()),
  GeneratorMediaPicker: () => null,
}));

vi.mock('~/components/Buzz/BuzzTransactionButton', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzButtonModule>()),
  BuzzTransactionButton: ({ buzzAmount, label }: { buzzAmount: number; label: string }) => (
    <button type="button" data-testid="buzz-transaction" data-amount={buzzAmount}>
      {label}
    </button>
  ),
}));

vi.mock('~/components/EdgeMedia/EdgeMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof EdgeMediaModule>()),
  EdgeMedia: ({ src }: { src: string }) => <span data-testid="entry-media" data-src={src} />,
}));

vi.mock('~/utils/generator-import', () => ({
  downloadGeneratorImages: mocks.downloadGeneratorImages,
  notifyGeneratorImportFailures: mocks.notifyGeneratorImportFailures,
}));

const { generatorSelectionStore } = await import('~/components/EntrySubmit/GeneratorMediaPicker');
const { default: CrucibleSubmitEntryModal } = await import(
  '~/components/Crucible/CrucibleSubmitEntryModal'
);

const image = (id: number) => ({
  id,
  url: `image-${id}`,
  nsfwLevel: 1,
  type: MediaType.image,
  metadata: null,
  meta: null,
  ingestion: ImageIngestionStatus.Scanned,
  createdAt: new Date(),
});

const renderModal = ({
  currentEntryCount = 0,
  freeEntriesPerUser = 1,
  window,
}: {
  currentEntryCount?: number;
  freeEntriesPerUser?: number;
  window?: {
    startAt: Date;
    endAt: Date;
    entryCutoffPercent: number;
    entryWarningPercent?: number;
  };
} = {}) =>
  renderWithProviders(
    <CrucibleSubmitEntryModal
      crucibleId={1}
      crucibleName="Free first"
      entryFee={50}
      entryLimit={3}
      freeEntriesPerUser={freeEntriesPerUser}
      nsfwLevel={1}
      contentType={MediaType.image}
      currentEntryCount={currentEntryCount}
      {...window}
    />
  );

const select = async (...ids: number[]) => {
  await vi.waitFor(() =>
    expect(document.querySelectorAll('[data-testid="entry-media"]').length).toBe(
      mocks.images.length
    )
  );
  for (const id of ids)
    document
      .querySelector<HTMLElement>(`[data-testid="entry-media"][data-src="image-${id}"]`)!
      .closest<HTMLElement>('.group')!
      .click();
};

const buzzButton = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="buzz-transaction"]');
const plainSubmit = () =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.startsWith('Submit') && button !== buzzButton()
  );

beforeEach(() => {
  mocks.images = [image(1), image(2)];
  mocks.myImagesInputs = [];
  mocks.showErrorNotification.mockReset();
  mocks.upload.mockReset();
  mocks.submitEntry.mockReset().mockResolvedValue({ id: 1 });
  let postId = 300;
  mocks.createEntryPost.mockReset().mockImplementation(async () => ({ id: postId++ }));
  mocks.downloadGeneratorImages.mockReset().mockImplementation(async (selected: unknown[]) => ({
    files: selected.map((_, i) => ({ file: new File(['x'], `gen-${i}.png`) })),
    failedCount: 0,
  }));
  generatorSelectionStore.actions.clear();
  mocks.reasonsById = {};
  mocks.minVotes = 0;
  mocks.user = { id: 42, muted: false };
});

// Each submit carries the entry's idempotency key (a uuid), so a retry cannot charge its fee twice.
const entryOf = (imageId: number) => ({
  crucibleId: 1,
  imageId,
  idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
});

describe('CrucibleSubmitEntryModal — free entries', () => {
  test('a first entry within the free ones submits without a charge', async () => {
    renderModal();
    await select(1);

    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 1 Entry'));
    expect(buzzButton()).toBeNull();
  });

  test('charges only the entries beyond the free ones', async () => {
    renderModal();
    await select(1, 2);

    await vi.waitFor(() => expect(buzzButton()?.dataset.amount).toBe('50'));
  });

  test('charges the fee once the free entry is used', async () => {
    renderModal({ currentEntryCount: 1 });
    await select(1);

    await vi.waitFor(() => expect(buzzButton()?.dataset.amount).toBe('50'));
  });

  test('charges every entry when the crucible offers none free', async () => {
    renderModal({ freeEntriesPerUser: 0 });
    await select(1);

    await vi.waitFor(() => expect(buzzButton()?.dataset.amount).toBe('50'));
  });

  test('tells the entrant which entries are free', async () => {
    renderModal();

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('First entry free, then 50 Buzz per entry')
    );
  });
});

describe('CrucibleSubmitEntryModal — entries closed near the end', () => {
  const HOUR = 60 * 60_000;
  // A 10h run with 1h left.
  const lastTenth = (entryCutoffPercent: number) => ({
    startAt: new Date(Date.now() - 9 * HOUR),
    endAt: new Date(Date.now() + HOUR),
    entryCutoffPercent,
  });

  test('says entries are closed and will not submit', async () => {
    renderModal({ window: lastTenth(20) });
    await select(1);

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(CRUCIBLE_ENTRIES_CLOSED_MESSAGE)
    );
    expect(plainSubmit()?.disabled).toBe(true);
  });

  // 3h of a 10h run left: inside a 40% warning, outside a 20% one.
  const threeHoursLeft = (entryWarningPercent: number) => ({
    startAt: new Date(Date.now() - 7 * HOUR),
    endAt: new Date(Date.now() + 3 * HOUR),
    entryCutoffPercent: 0,
    entryWarningPercent,
  });

  test("warns inside the crucible's own warning share", async () => {
    mocks.minVotes = 40;
    renderModal({ window: threeHoursLeft(40) });

    await vi.waitFor(() => expect(document.body.textContent).toContain('needs about 40 votes'));
  });

  test("does not warn outside the crucible's own warning share", async () => {
    mocks.minVotes = 40;
    renderModal({ window: threeHoursLeft(20) });
    await select(1);

    expect(document.body.textContent).not.toContain('needs about 40 votes');
  });

  test('shows only the closed notice, not the late-entry warning, once entries close', async () => {
    mocks.minVotes = 40;
    renderModal({ window: { ...lastTenth(20), entryWarningPercent: 30 } });

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(CRUCIBLE_ENTRIES_CLOSED_MESSAGE)
    );
    expect(document.body.textContent).not.toContain('needs about 40 votes');
  });

  test('submits as usual in the same window when entries stay open to the end', async () => {
    renderModal({ window: lastTenth(0) });
    await select(1);

    await vi.waitFor(() => expect(plainSubmit()?.disabled).toBe(false));
    expect(document.body.textContent).not.toContain(CRUCIBLE_ENTRIES_CLOSED_MESSAGE);
  });
});

describe('CrucibleSubmitEntryModal — contest ban', () => {
  test('explains the ban once and will not submit', async () => {
    mocks.reasonsById = { 1: ['contest-banned'], 2: ['contest-banned'] };
    renderModal();
    await select(1);

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(PARTICIPATION_BANNED_MESSAGE)
    );
    expect(document.body.textContent?.split(PARTICIPATION_BANNED_MESSAGE).length).toBe(2);
    expect(plainSubmit()?.disabled).toBe(true);
  });

  const BANNED_NOTICE = PARTICIPATION_BANNED_MESSAGE;

  test("shows the notice and will not submit on the session's ban alone, before any image is checked", async () => {
    mocks.user = { id: 42, muted: false, meta: { contestBanDetails: { bannedAt: 'x' } } };
    renderModal();
    await select(1);

    await vi.waitFor(() => expect(document.body.textContent).toContain(BANNED_NOTICE));
    expect(plainSubmit()?.disabled).toBe(true);
  });

  test('an unbanned entrant sees no notice and can submit the same image', async () => {
    mocks.user = { id: 42, muted: false, meta: {} };
    renderModal();
    await select(1);

    await vi.waitFor(() => expect(plainSubmit()?.disabled).toBe(false));
    expect(document.body.textContent).not.toContain(BANNED_NOTICE);
  });
});

describe('CrucibleSubmitEntryModal — base model requirement', () => {
  test('selects only the image the server says used an allowed base model', async () => {
    mocks.reasonsById = { 1: ['wrong-base-model'] };
    renderWithProviders(
      <CrucibleSubmitEntryModal
        crucibleId={1}
        crucibleName="H3 only"
        entryFee={50}
        entryLimit={3}
        nsfwLevel={1}
        contentType={MediaType.image}
        currentEntryCount={0}
        allowedBaseModels={['MiniMax H3']}
      />
    );
    await select(1, 2);

    await vi.waitFor(() => expect(buzzButton()?.textContent).toContain('Submit 1 Entry'));
    expect(buzzButton()?.dataset.amount).toBe('50');
  });
});

describe('CrucibleSubmitEntryModal — a draft post holding other media', () => {
  test('marks the image and says why, rather than letting the server refuse it', async () => {
    mocks.reasonsById = { 2: ['shares-draft-post'] };
    renderWithProviders(
      <CrucibleSubmitEntryModal
        crucibleId={1}
        crucibleName="Blind"
        entryFee={50}
        entryLimit={3}
        nsfwLevel={1}
        contentType={MediaType.image}
        currentEntryCount={0}
      />
    );
    await select(1, 2);

    await vi.waitFor(() => expect(buzzButton()?.textContent).toContain('Submit 1 Entry'));
    await userEvent.hover(
      document
        .querySelector<HTMLElement>('[data-testid="entry-media"][data-src="image-2"]')!
        .closest<HTMLElement>('.group')!
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        'Its post holds other media, which entering would publish too'
      )
    );
    await userEvent.unhover(
      document
        .querySelector<HTMLElement>('[data-testid="entry-media"][data-src="image-2"]')!
        .closest<HTMLElement>('.group')!
    );
    await userEvent.hover(
      document
        .querySelector<HTMLElement>('[data-testid="entry-media"][data-src="image-1"]')!
        .closest<HTMLElement>('.group')!
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).not.toContain('Its post holds other media')
    );
  });
});

describe('CrucibleSubmitEntryModal — from the generator', () => {
  const generated = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ url: `gen-${i}`, type: MediaType.image })) as never[];
  const openGeneratorTab = async () => {
    const tab = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (button) => button.textContent?.includes('From Generator')
      );
      expect(found).toBeTruthy();
      return found!;
    });
    tab.click();
  };

  test('submits straight to the crucible, never offering to add to a library', async () => {
    generatorSelectionStore.actions.setSelected(generated(1));
    renderModal();
    await openGeneratorTab();

    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 1 Entry'));
    expect(document.body.textContent).not.toMatch(/to library/i);
  });

  test('puts each generated image in its own unpublished post', async () => {
    generatorSelectionStore.actions.setSelected(generated(2));
    renderModal({ freeEntriesPerUser: 3 });
    await openGeneratorTab();
    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 2 Entries'));

    plainSubmit()!.click();

    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
    expect(mocks.upload.mock.calls.map(([, context]) => context)).toEqual([
      { postId: 300 },
      { postId: 301 },
    ]);
  });

  test('tells the user how many generator files failed to download and enters the rest', async () => {
    mocks.notifyGeneratorImportFailures.mockClear();
    generatorSelectionStore.actions.setSelected(generated(2));
    mocks.downloadGeneratorImages.mockResolvedValue({
      files: [{ file: new File(['x'], 'gen-0.png') }],
      failedCount: 1,
    });
    renderModal({ freeEntriesPerUser: 3 });
    await openGeneratorTab();
    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 2 Entries'));

    plainSubmit()!.click();

    await vi.waitFor(() => expect(mocks.notifyGeneratorImportFailures).toHaveBeenCalledWith(1));
    expect(mocks.notifyGeneratorImportFailures).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
  });

  // Uploads that were never entered stay unpublished; they must still be pickable after the modal
  // closes and reopens, so the very first library query asks for them.
  test('lists the caller entry-modal drafts from the first query, before anything is uploaded', async () => {
    renderModal();

    await vi.waitFor(() => expect(mocks.myImagesInputs.length).toBeGreaterThan(0));
    expect(mocks.myImagesInputs[0]).toMatchObject({
      publishedOnly: true,
      includeEntryDrafts: true,
    });
  });
});

describe('CrucibleSubmitEntryModal — generator picks enter once scanned', () => {
  test('enters each picked image as soon as its scan settles, with no second click', async () => {
    generatorSelectionStore.actions.setSelected([
      { url: 'gen-0', type: MediaType.image },
    ] as never[]);
    mocks.images = [];
    const view = await renderModal();
    const tab = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (button) => button.textContent?.includes('From Generator')
      );
      expect(found).toBeTruthy();
      return found!;
    });
    tab.click();
    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 1 Entry'));

    plainSubmit()!.click();
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
    expect(mocks.submitEntry).not.toHaveBeenCalled();

    // The upload lands and the image is added to its draft, still scanning.
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.images = [{ ...image(77), ingestion: ImageIngestionStatus.Pending }];
    await view.rerender(
      <CrucibleSubmitEntryModal
        crucibleId={1}
        crucibleName="Free first"
        entryFee={50}
        entryLimit={3}
        freeEntriesPerUser={1}
        nsfwLevel={1}
        contentType={MediaType.image}
        currentEntryCount={0}
      />
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mocks.submitEntry, 'still scanning').not.toHaveBeenCalled();

    mocks.images = [image(77)];
    await view.rerender(
      <CrucibleSubmitEntryModal
        crucibleId={1}
        crucibleName="Free first"
        entryFee={50}
        entryLimit={3}
        freeEntriesPerUser={1}
        nsfwLevel={1}
        contentType={MediaType.image}
        currentEntryCount={0}
      />
    );

    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledWith(entryOf(77)));
    expect(mocks.submitEntry).toHaveBeenCalledTimes(1);
  });
});

describe('CrucibleSubmitEntryModal — a batch from the generator', () => {
  const props = {
    crucibleId: 1,
    crucibleName: 'Free first',
    entryFee: 50,
    entryLimit: 3,
    freeEntriesPerUser: 3,
    nsfwLevel: 1,
    contentType: MediaType.image,
    currentEntryCount: 0,
  };
  const startBatch = async () => {
    generatorSelectionStore.actions.setSelected([
      { url: 'gen-0', type: MediaType.image },
      { url: 'gen-1', type: MediaType.image },
    ] as never[]);
    mocks.images = [];
    const view = await renderWithProviders(<CrucibleSubmitEntryModal {...props} />);
    const tab = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (button) => button.textContent?.includes('From Generator')
      );
      expect(found).toBeTruthy();
      return found!;
    });
    tab.click();
    await vi.waitFor(() => expect(plainSubmit()?.textContent).toContain('Submit 2 Entries'));
    plainSubmit()!.click();
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
    return { rerender: () => view.rerender(<CrucibleSubmitEntryModal {...props} />) };
  };

  test('waits for every scan before entering any of them', async () => {
    const { rerender } = await startBatch();
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.addImageOnSuccess!({ id: 78 });
    mocks.images = [image(77), { ...image(78), ingestion: ImageIngestionStatus.Pending }];
    await rerender();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mocks.submitEntry, 'one scan is still pending').not.toHaveBeenCalled();

    mocks.images = [image(77), image(78)];
    await rerender();

    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledTimes(2));
    expect(mocks.submitEntry.mock.calls.map(([input]) => input.imageId).sort()).toEqual([77, 78]);
  });

  test('reports a failed scan in the batch notice only, not a toast of its own as well', async () => {
    const { rerender } = await startBatch();
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.addImageOnSuccess!({ id: 78 });
    mocks.images = [image(77), { ...image(78), ingestion: ImageIngestionStatus.Error }];
    await rerender();

    await vi.waitFor(() =>
      expect(mocks.showErrorNotification).toHaveBeenCalledWith(
        expect.objectContaining({ title: "1 couldn't be entered" })
      )
    );
    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledTimes(1));
    expect(mocks.submitEntry).toHaveBeenCalledWith(entryOf(77));
    expect(mocks.showErrorNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Processing failed' })
    );
  });

  // A scan that sends an upload to review drops it from the library rather than settling it.
  test('counts an upload that leaves the library mid-scan as failed, and enters the rest', async () => {
    const { rerender } = await startBatch();
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.addImageOnSuccess!({ id: 78 });
    mocks.images = [
      { ...image(77), ingestion: ImageIngestionStatus.Pending },
      { ...image(78), ingestion: ImageIngestionStatus.Pending },
    ];
    await rerender();

    mocks.images = [image(77)];
    await rerender();

    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledWith(entryOf(77)));
    expect(mocks.submitEntry).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(mocks.showErrorNotification).toHaveBeenCalledWith(
        expect.objectContaining({ title: "1 couldn't be entered" })
      )
    );
  });

  test('does not count an upload as failed before it first appears in the library', async () => {
    const { rerender } = await startBatch();
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.addImageOnSuccess!({ id: 78 });
    mocks.images = [image(77)];
    await rerender();

    mocks.images = [image(77), image(78)];
    await rerender();

    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledTimes(2));
    expect(mocks.showErrorNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/couldn't be entered/) })
    );
  });

  test('enters the rest when one upload is blocked', async () => {
    const { rerender } = await startBatch();
    mocks.uploadOnComplete!({ status: 'blocked', blockedFor: 'test' }, { postId: 301 });
    mocks.addImageOnSuccess!({ id: 77 });
    mocks.images = [image(77)];
    await rerender();

    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledWith(entryOf(77)));
    expect(mocks.submitEntry).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(mocks.showErrorNotification).toHaveBeenCalledWith(
        expect.objectContaining({ title: "1 couldn't be entered" })
      )
    );
  });
});

describe('CrucibleSubmitEntryModal — an upload whose scan fails', () => {
  const props = {
    crucibleId: 1,
    crucibleName: 'Free first',
    entryFee: 50,
    entryLimit: 3,
    freeEntriesPerUser: 1,
    nsfwLevel: 1,
    contentType: MediaType.image,
    currentEntryCount: 0,
  };

  test('stays in the list marked "Processing failed", unselectable, and says so', async () => {
    mocks.images = [];
    const view = await renderModal();

    mocks.addImageOnSuccess!({ id: 77 });
    mocks.images = [{ ...image(77), ingestion: ImageIngestionStatus.Pending }];
    await view.rerender(<CrucibleSubmitEntryModal {...props} />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mocks.showErrorNotification, 'still scanning').not.toHaveBeenCalled();

    mocks.images = [{ ...image(77), ingestion: ImageIngestionStatus.Error }];
    await view.rerender(<CrucibleSubmitEntryModal {...props} />);

    await vi.waitFor(() =>
      expect(mocks.showErrorNotification).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Processing failed' })
      )
    );
    const tileOf = (id: number) =>
      document
        .querySelector<HTMLElement>(`[data-testid="entry-media"][data-src="image-${id}"]`)!
        .closest<HTMLElement>('.group')!;
    await vi.waitFor(() => expect(tileOf(77).textContent).toContain('Processing failed'));
    expect(mocks.showErrorNotification).toHaveBeenCalledTimes(1);
    expect(plainSubmit()!.textContent, 'not picked for the entrant').not.toMatch(/Submit [1-9]/);

    tileOf(77).click();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(plainSubmit()!.textContent).not.toMatch(/Submit [1-9]/);
    // Positive control: a scanned upload beside it does select, so the click above was real.
    mocks.images = [{ ...image(77), ingestion: ImageIngestionStatus.Error }, image(78)];
    await view.rerender(<CrucibleSubmitEntryModal {...props} />);
    await vi.waitFor(() => expect(tileOf(78)).toBeTruthy());
    tileOf(78).click();
    await vi.waitFor(() => expect(plainSubmit()!.textContent).toMatch(/Submit [1-9]/));
    expect(plainSubmit()!.textContent).toContain('Submit 1 Entry');
    expect(mocks.showErrorNotification).toHaveBeenCalledTimes(1);
  });
});

describe('CrucibleSubmitEntryModal — the entry key across a retry', () => {
  // A failure that may have charged the fee (a 5xx, as "may have gone through" is) holds the key.
  const possiblyCharged = () =>
    Object.assign(new Error('may have gone through'), { data: { httpStatus: 500 } });
  // A 4xx says nothing was charged, so the next attempt is a new entry.
  const declined = () => Object.assign(new Error('declined'), { data: { httpStatus: 400 } });

  const submitTwice = async (firstError: Error) => {
    mocks.submitEntry.mockRejectedValueOnce(firstError);
    renderModal();
    await select(1);
    await vi.waitFor(() => expect(plainSubmit()?.disabled).toBe(false));
    plainSubmit()!.click();
    await vi.waitFor(() => expect(mocks.showErrorNotification).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(plainSubmit()?.disabled).toBe(false));
    plainSubmit()!.click();
    await vi.waitFor(() => expect(mocks.submitEntry).toHaveBeenCalledTimes(2));
    return mocks.submitEntry.mock.calls.map(([input]) => input.idempotencyKey as string);
  };

  test('a retry after a failure that may have charged sends the same key', async () => {
    const [first, retry] = await submitTwice(possiblyCharged());

    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(retry).toBe(first);
  });

  // Control: the comparison above can see a different key.
  test('a retry after a declined submit sends a new key', async () => {
    const [first, retry] = await submitTwice(declined());

    expect(retry).toMatch(/^[0-9a-f-]{36}$/);
    expect(retry).not.toBe(first);
  });
});

describe('CrucibleSubmitEntryModal — the same image listed twice', () => {
  // A failed upload added to page 1 can come back on a later page once its rescan succeeds.
  test('shows it once', async () => {
    mocks.images = [image(1), image(2), image(1)];
    await renderModal();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="entry-media"]').length).toBeGreaterThan(0)
    );
    expect(
      [...document.querySelectorAll('[data-testid="entry-media"]')].map((el) =>
        el.getAttribute('data-src')
      )
    ).toEqual(['image-1', 'image-2']);
  });
});
