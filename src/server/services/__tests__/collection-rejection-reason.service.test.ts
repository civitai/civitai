import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { CollectionItemRejectionReason, CollectionItemStatus } from '~/shared/utils/prisma/enums';

const createNotificationMock = vi.fn();
vi.mock('~/server/services/notification.service', () => ({
  createNotification: createNotificationMock,
}));

const mockDbWrite = dbMock.dbWrite;
const mockDbRead = dbMock.dbRead;

const COLLECTION_ID = 10;
const ITEM_ID = 77;
const REVIEWER_ID = 5;
const SUBMITTER_ID = 42;
const COLLECTION_OWNER_ID = 900;

// The service is imported dynamically, after the mock above is registered.
// Do NOT add a direct mock of the db client module — `dbMock` is registered globally in
// `src/__tests__/setup.ts` (the canonical mock) and a local mock of that module conflicts with it.
const { updateCollectionItemsStatus } = await import('~/server/services/collection.service');

function mockContestCollection() {
  mockDbWrite.collection.findUnique.mockResolvedValue({
    id: COLLECTION_ID,
    type: 'Image',
    mode: 'Contest',
    name: 'Test Contest',
    metadata: {},
  });
}

type PriorRejection = {
  rejectionReason?: CollectionItemRejectionReason | null;
  rejectionDetail?: string | null;
  imageId?: number | null;
};

function mockPriorItem(
  status: CollectionItemStatus = CollectionItemStatus.REVIEW,
  prior: PriorRejection = {}
) {
  mockDbWrite.collectionItem.findMany.mockResolvedValue([
    {
      id: ITEM_ID,
      addedById: SUBMITTER_ID,
      status,
      rejectionReason: prior.rejectionReason ?? null,
      rejectionDetail: prior.rejectionDetail ?? null,
      imageId: prior.imageId === undefined ? 1234 : prior.imageId,
      articleId: null,
      modelId: null,
      postId: null,
    },
  ]);
}

const updateCall = () =>
  mockDbWrite.$queryRaw.mock.calls.find((call) =>
    (call[0] as string[]).join('').includes('UPDATE "CollectionItem"')
  );

// The UPDATE answers with every item it wrote.
beforeEach(() => {
  mockDbWrite.$queryRaw.mockImplementation((async (strings: string[], ...values: unknown[]) => {
    if (!strings.join('').includes('UPDATE "CollectionItem"')) return [];
    const ids = values.find((v) => Array.isArray((v as { values?: unknown })?.values)) as {
      values: number[];
    };
    return ids.values.map((id) => ({ id }));
  }) as never);
});

// The bulk UPDATE binds, in order: reviewedById, reviewedAt, updatedAt, status,
// rejectionReason, rejectionDetail, collectionId, itemIds, the withheld fence. Guard the shape
// here so a dropped or reordered binding (e.g. the hand-set `updatedAt`) fails as "wrong bind
// shape" rather than as a misleading "expected null to equal 'Duplicate'" on the reason itself.
function rejectionBindings() {
  const [, ...values] = updateCall()!;
  expect(values).toHaveLength(9);
  expect(values[2]).toBeInstanceOf(Date);
  return { reason: values[4], detail: values[5] };
}

describe('updateCollectionItemsStatus rejection reasons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContestCollection();
    mockPriorItem();
  });

  it('persists the reason on a rejection', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Duplicate,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.Duplicate,
      detail: null,
    });
  });

  it('persists the free text the AI reviewer supplies for Other', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Other,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'Crop out the watermark.',
    });

    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.Other,
      detail: 'Crop out the watermark.',
    });
  });

  // Only the detail-backed reasons read the detail back, so pairing one with a canned reason must
  // not park text on a row that no surface will ever render.
  it('drops a detail sent alongside a canned reason', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Quality,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'nothing reads this back',
    });

    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.Quality,
      detail: null,
    });
  });

  // Without this, an item rejected and later accepted keeps a stale reason that the
  // read-back UI would happily show next to an ACCEPTED badge.
  it('clears the reason when the item is accepted', async () => {
    mockPriorItem(CollectionItemStatus.REJECTED, { imageId: null });

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.ACCEPTED,
        rejectionReason: CollectionItemRejectionReason.Duplicate,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'ignored on an acceptance',
    });

    expect(rejectionBindings()).toEqual({ reason: null, detail: null });
  });

  it('sends the canned copy to the submitter', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.OffTopic,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    const [{ type, userId, details }] = createNotificationMock.mock.calls[0];
    expect(type).toBe('collection-item-rejected');
    expect(userId).toBe(SUBMITTER_ID);
    expect(details.reason).toBe("It doesn't fit this collection's theme.");
  });

  it("sends the reviewer's own words for Other", async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Other,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'Crop out the watermark.',
    });

    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBe('Crop out the watermark.');
  });

  it('leaves the reason undefined when none was given', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBeUndefined();
  });

  // The AI reviewer's path: it hands over a fully resolved sentence (including any
  // per-collection reasonCopy override) and files it under Automated. The submitter
  // must still read exactly that sentence, and it must now also be on the row.
  it("records the AI reviewer's rejection under Automated", async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Automated,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'This collection needs to stay PG-13.',
    });

    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.Automated,
      detail: 'This collection needs to stay PG-13.',
    });
    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBe('This collection needs to stay PG-13.');
  });

  // The AI job derives `rejectionReason` from `write.status`, not from `write.reason`'s
  // truthiness — an AI rejection with no message (`outcome.message ?? ''`, which is falsy)
  // must still land as Automated, not silently fall back to no reason at all.
  it("records the AI reviewer's rejection under Automated even with an empty message", async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Automated,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: '',
    });

    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.Automated,
      detail: null,
    });
    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBeUndefined();
  });

  // The UPDATE rewrites the reason unconditionally. If only the status guard held, a second
  // reviewer could replace the stored reason — and `reviewedById` with it — while the submitter
  // keeps reading the first reviewer's sentence.
  it('notifies again when a re-reject changes the reason', async () => {
    mockPriorItem(CollectionItemStatus.REJECTED, {
      rejectionReason: CollectionItemRejectionReason.Duplicate,
    });

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Quality,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBe("It doesn't meet this collection's quality bar.");
  });

  it('stays silent when a re-reject repeats the same reason', async () => {
    mockPriorItem(CollectionItemStatus.REJECTED, {
      rejectionReason: CollectionItemRejectionReason.Duplicate,
    });

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Duplicate,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it('notifies again when a re-reject rewrites the free text under Other', async () => {
    mockPriorItem(CollectionItemStatus.REJECTED, {
      rejectionReason: CollectionItemRejectionReason.Other,
      rejectionDetail: 'Crop out the watermark.',
    });

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.Other,
      },
      userId: REVIEWER_ID,
      isSystem: true,
      rejectionDetail: 'Actually, the watermark is fine — the crop is not.',
    });

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBe('Actually, the watermark is fine — the crop is not.');
  });
});

// Every case above passes `isSystem: true`, which short-circuits the permission check the AI job
// is the only caller of. A real reviewer goes through `getUserCollectionPermissionsById` instead —
// its `dbRead.$queryRaw` row is what this block mocks, following
// challenge-collection-permissions.service.test.ts.
describe('updateCollectionItemsStatus human reviewer path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContestCollection();
    mockPriorItem();
    mockDbRead.$queryRaw.mockResolvedValue([
      {
        id: COLLECTION_ID,
        read: 'Public',
        write: 'Review',
        userId: COLLECTION_OWNER_ID,
        type: 'Image',
        mode: 'Contest',
        collaborationDisabledAt: null,
        contributorPermissions: ['MANAGE'],
        hasAcceptedSeat: true,
      },
    ]);
  });

  it('persists the reason for a judge who holds a MANAGE contributor row', async () => {
    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.RulesViolation,
      },
      userId: REVIEWER_ID,
      isSystem: false,
    });

    // Pins that the permission branch was actually entered — an accidental `isSystem: true`
    // would leave this at zero and pass on the bindings alone.
    expect(mockDbRead.$queryRaw).toHaveBeenCalled();
    expect(rejectionBindings()).toEqual({
      reason: CollectionItemRejectionReason.RulesViolation,
      detail: null,
    });
    const [{ details }] = createNotificationMock.mock.calls[0];
    expect(details.reason).toBe("It violates this collection's rules.");
  });

  it('rejects a reviewer whose contributor row cannot manage', async () => {
    mockDbRead.$queryRaw.mockResolvedValue([
      {
        id: COLLECTION_ID,
        read: 'Public',
        write: 'Review',
        userId: COLLECTION_OWNER_ID,
        type: 'Image',
        mode: 'Contest',
        collaborationDisabledAt: null,
        contributorPermissions: ['VIEW', 'ADD_REVIEW'],
        hasAcceptedSeat: true,
      },
    ]);

    await expect(
      updateCollectionItemsStatus({
        input: {
          collectionId: COLLECTION_ID,
          collectionItemIds: [ITEM_ID],
          status: CollectionItemStatus.REJECTED,
          rejectionReason: CollectionItemRejectionReason.RulesViolation,
        },
        userId: REVIEWER_ID,
        isSystem: false,
      })
    ).rejects.toThrow(/permission/i);

    expect(updateCall()).toBeUndefined();
    expect(createNotificationMock).not.toHaveBeenCalled();
  });
});

describe('updateCollectionItemsStatus notification scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPriorItem();
  });

  it('notifies the submitter on a non-contest review collection', async () => {
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      type: 'Image',
      mode: null,
      name: 'A plain review collection',
      metadata: {},
    });

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
        rejectionReason: CollectionItemRejectionReason.WrongFormat,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    const [{ type, details }] = createNotificationMock.mock.calls[0];
    expect(type).toBe('collection-item-rejected');
    expect(details.reason).toBe("It isn't in the format this collection accepts.");
  });

  it('still skips a reviewer reviewing their own submission', async () => {
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      type: 'Image',
      mode: null,
      name: 'A plain review collection',
      metadata: {},
    });
    mockDbWrite.collectionItem.findMany.mockResolvedValue([
      {
        id: ITEM_ID,
        addedById: REVIEWER_ID,
        status: CollectionItemStatus.REVIEW,
        imageId: 1234,
        articleId: null,
        modelId: null,
        postId: null,
      },
    ]);

    await updateCollectionItemsStatus({
      input: {
        collectionId: COLLECTION_ID,
        collectionItemIds: [ITEM_ID],
        status: CollectionItemStatus.REJECTED,
      },
      userId: REVIEWER_ID,
      isSystem: true,
    });

    expect(createNotificationMock).not.toHaveBeenCalled();
  });
});
