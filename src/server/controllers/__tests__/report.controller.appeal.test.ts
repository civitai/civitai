import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BuzzService from '~/server/services/buzz.service';
import type * as ImageService from '~/server/services/image.service';
import type * as ReportService from '~/server/services/report.service';

const {
  mockGetImageById,
  mockGetLatestAppeal,
  mockCreateEntityAppeal,
  mockReopenAppeal,
  mockIsImageAppealRefused,
} = vi.hoisted(() => ({
  mockGetImageById: vi.fn(),
  mockGetLatestAppeal: vi.fn(),
  mockCreateEntityAppeal: vi.fn(),
  mockReopenAppeal: vi.fn(),
  mockIsImageAppealRefused: vi.fn(),
}));

vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzService>()),
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImageById: mockGetImageById,
}));
vi.mock('~/server/services/report.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ReportService>()),
  getLatestAppeal: mockGetLatestAppeal,
  createEntityAppeal: mockCreateEntityAppeal,
  reopenAppeal: mockReopenAppeal,
  isImageAppealRefused: mockIsImageAppealRefused,
}));

import { createEntityAppealHandler } from '../report.controller';
import { EntityType } from '~/shared/utils/prisma/enums';
import { APPEAL_REFUSED_WHILE_IMPERSONATING, IMAGE_NOT_APPEALABLE } from '~/shared/utils/appeal';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockModelFindUnique = dbMock.dbRead.model.findUnique;
const mockModel3DFindUnique = dbMock.dbRead.model3D.findUnique;

function ctxUser(id = 990100013) {
  return { user: { id }, features: { isGreen: false } } as never;
}

const baseInput = {
  entityId: 990100031,
  entityType: EntityType.Model,
  message: 'This is my own character design.',
} as const;

const flaggedModel = { userId: 990100013, minor: true, meta: { minorFlagSnapshot: {} } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetLatestAppeal.mockResolvedValue(null);
  mockCreateEntityAppeal.mockResolvedValue({ id: 1 });
  mockReopenAppeal.mockResolvedValue({ id: 1, status: 'Pending' });
  mockIsImageAppealRefused.mockResolvedValue(false);
  dbMock.dbRead.appeal.findFirst.mockResolvedValue(null);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
});

describe('createEntityAppealHandler — Model ownership + flag gates', () => {
  it('throws NOT_FOUND when the model does not exist', async () => {
    mockModelFindUnique.mockResolvedValue(null);

    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws UNAUTHORIZED when the caller does not own the model', async () => {
    mockModelFindUnique.mockResolvedValue({
      userId: 999,
      minor: true,
      meta: { minorFlagSnapshot: {} },
    });

    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('throws BAD_REQUEST when the model is not flagged as minor', async () => {
    mockModelFindUnique.mockResolvedValue({
      userId: 990100013,
      minor: false,
      meta: { minorFlagSnapshot: {} },
    });

    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('throws BAD_REQUEST when minor but the meta carries no minorFlagSnapshot (legacy flag)', async () => {
    mockModelFindUnique.mockResolvedValue({ userId: 990100013, minor: true, meta: {} });

    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

/**
 * A model's minor-flag review request is reopened in place rather than recorded as a new
 * appeal, and asking again after a denial is allowed.
 */
describe('createEntityAppealHandler — Model re-request', () => {
  beforeEach(() => {
    mockModelFindUnique.mockResolvedValue(flaggedModel);
  });

  it('creates a new appeal when the owner has never asked', async () => {
    await createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) });

    expect(mockCreateEntityAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 990100031, userId: 990100013, skipFee: true })
    );
    expect(mockReopenAppeal).not.toHaveBeenCalled();
  });

  it('throws BAD_REQUEST when a request is already under review', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 7, context: null }] as never);

    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
    expect(mockReopenAppeal).not.toHaveBeenCalled();
  });

  it('reopens a rejected request rather than creating a second row', async () => {
    mockGetLatestAppeal.mockResolvedValue({ id: 7, status: 'Rejected', resolvedAt: new Date() });
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 7, status: 'Rejected' }] as never);

    const result = await createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) });

    expect(mockReopenAppeal).toHaveBeenCalledWith({
      id: 7,
      message: baseInput.message,
      context: undefined,
    });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'Pending' });
  });

  // An approved appeal unflags the model, but a later re-upload can flag it again.
  it('reopens an approved request when the model has been flagged again', async () => {
    mockGetLatestAppeal.mockResolvedValue({ id: 7, status: 'Approved', resolvedAt: new Date() });
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 7, status: 'Approved' }] as never);

    await createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) });

    expect(mockReopenAppeal).toHaveBeenCalled();
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });
});

// Images and 3D models: one appeal per block, each recorded as its own row and charged as usual.
describe.each([
  {
    entityType: EntityType.Image,
    entityId: 99,
    owned: () =>
      mockGetImageById.mockResolvedValue({
        id: 99,
        userId: 990100013,
        blockedFor: 'moderated',
        needsReview: null,
      }),
    allowedAfter: [null, 'Approved'],
    refusedAfter: ['Pending', 'Rejected'],
  },
  {
    entityType: EntityType.Model3D,
    entityId: 77,
    owned: () =>
      mockModel3DFindUnique.mockResolvedValue({ userId: 990100013, status: 'Unpublished' }),
    // Approving a 3D model appeal restores nothing, so the model is still under the same removal.
    allowedAfter: [null],
    refusedAfter: ['Pending', 'Rejected', 'Approved'],
  },
])(
  'createEntityAppealHandler — $entityType',
  ({ entityType, entityId, owned, allowedAfter, refusedAfter }) => {
    const appeal = () =>
      createEntityAppealHandler({
        input: { entityId, entityType, message: 'Please review again.' },
        ctx: ctxUser(990100013),
      });

    beforeEach(() => owned());

    it('looks up this owner’s latest appeal on this entity', async () => {
      await appeal();

      expect(mockGetLatestAppeal).toHaveBeenCalledWith(
        expect.objectContaining({ entityType, entityId, userId: 990100013 })
      );
    });

    it.each(allowedAfter)('creates a new charged appeal when the latest is %s', async (status) => {
      mockGetLatestAppeal.mockResolvedValue(status ? { id: 7, status } : null);

      await appeal();

      expect(mockCreateEntityAppeal).toHaveBeenCalledWith(
        expect.objectContaining({ entityType, entityId, skipFee: false })
      );
      expect(mockReopenAppeal).not.toHaveBeenCalled();
    });

    it.each(refusedAfter)(
      'refuses with BAD_REQUEST, before any charge, when the latest is %s',
      async (status) => {
        mockGetLatestAppeal.mockResolvedValue({ id: 7, status });

        await expect(appeal()).rejects.toMatchObject({ code: 'BAD_REQUEST' });

        expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
        expect(mockReopenAppeal).not.toHaveBeenCalled();
      }
    );
  }
);

describe('createEntityAppealHandler — Model3D eligibility', () => {
  it('refuses a 3D model that moderators have not removed, before any charge', async () => {
    mockModel3DFindUnique.mockResolvedValue({ userId: 990100013, status: 'Published' });

    await expect(
      createEntityAppealHandler({
        input: { entityId: 77, entityType: EntityType.Model3D, message: 'Please review again.' },
        ctx: ctxUser(990100013),
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Only a 3D model removed by moderators can be appealed',
    });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });
});

const poiEntry = { at: 'x', workflowId: 'wf-1', reason: 'Names a real actor.' };

describe('createEntityAppealHandler — Model text-scan poi', () => {
  it('accepts an appeal against an open text-scan poi flag', async () => {
    mockModelFindUnique.mockResolvedValue({
      userId: 990100013,
      minor: false,
      poi: true,
      meta: { textScanFlags: { poi: poiEntry } },
    });
    await createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) });
    expect(mockCreateEntityAppeal).toHaveBeenCalledWith(expect.objectContaining({ skipFee: true }));
  });

  it('refuses a self-declared poi with no text-scan snapshot', async () => {
    mockModelFindUnique.mockResolvedValue({ userId: 990100013, minor: false, poi: true, meta: {} });
    await expect(
      createEntityAppealHandler({ input: baseInput, ctx: ctxUser(990100013) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('createEntityAppealHandler — Bounty', () => {
  const bountyInput = {
    entityId: 9,
    entityType: EntityType.Bounty,
    message: 'Fictional.',
  } as const;
  const mockBountyFindUnique = dbMock.dbRead.bounty.findUnique;
  const flaggedBounty = {
    userId: 990100013,
    poi: true,
    meta: { textScanFlags: { poi: poiEntry } },
  };

  it('404s a missing bounty and refuses a non-owner', async () => {
    mockBountyFindUnique.mockResolvedValue(null);
    await expect(
      createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    mockBountyFindUnique.mockResolvedValue({ ...flaggedBounty, userId: 1 });
    await expect(
      createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a bounty with no open text-scan flag', async () => {
    mockBountyFindUnique.mockResolvedValue({ ...flaggedBounty, meta: null });
    await expect(
      createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('creates a fee-free appeal the first time', async () => {
    mockBountyFindUnique.mockResolvedValue(flaggedBounty);
    await createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() });
    expect(mockGetLatestAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: EntityType.Bounty, entityId: 9, userId: 990100013 })
    );
    expect(mockCreateEntityAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: EntityType.Bounty, entityId: 9, skipFee: true })
    );
  });

  it('refuses while one is pending, and reopens the row after a denial', async () => {
    mockBountyFindUnique.mockResolvedValue(flaggedBounty);
    mockGetLatestAppeal.mockResolvedValue({ id: 8, status: 'Pending', resolvedAt: null });
    await expect(
      createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    mockGetLatestAppeal.mockResolvedValue({ id: 8, status: 'Rejected', resolvedAt: new Date() });
    await createEntityAppealHandler({ input: bountyInput, ctx: ctxUser() });
    expect(mockReopenAppeal).toHaveBeenCalledWith({ id: 8, message: 'Fictional.' });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });
});

describe('createEntityAppealHandler — Storyline', () => {
  const storylineInput = {
    entityId: 31,
    entityType: EntityType.Storyline,
    message: 'The title names a fictional character.',
  } as const;
  const mockStorylineFindUnique = dbMock.dbRead.storyline.findUnique;
  const scanTakenDown = {
    userId: 990100013,
    tosViolationByScan: true,
    tosViolationByModerator: false,
  };

  it('404s a missing storyline and refuses a non-owner', async () => {
    mockStorylineFindUnique.mockResolvedValue(null);
    await expect(
      createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    mockStorylineFindUnique.mockResolvedValue({ ...scanTakenDown, userId: 1 } as never);
    await expect(
      createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });

  it('refuses a storyline the title scan has not taken down', async () => {
    mockStorylineFindUnique.mockResolvedValue({
      ...scanTakenDown,
      tosViolationByScan: false,
    } as never);
    await expect(
      createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/title scan/) });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });

  // Granting would lift only the scan's takedown, so the storyline would stay down; a moderator's
  // own takedown is not a scan error to overturn here.
  it("refuses while a moderator's takedown holds, even with the scan's too", async () => {
    mockStorylineFindUnique.mockResolvedValue({
      ...scanTakenDown,
      tosViolationByModerator: true,
    } as never);
    await expect(
      createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/moderator/) });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });

  it('creates a fee-free appeal the first time', async () => {
    mockStorylineFindUnique.mockResolvedValue(scanTakenDown as never);
    await createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() });
    expect(mockCreateEntityAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: EntityType.Storyline, entityId: 31, skipFee: true })
    );
  });

  it('refuses while one is pending, and reopens the row after a denial', async () => {
    mockStorylineFindUnique.mockResolvedValue(scanTakenDown as never);
    mockGetLatestAppeal.mockResolvedValue({ id: 8, status: 'Pending', resolvedAt: null });
    await expect(
      createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockReopenAppeal).not.toHaveBeenCalled();

    mockGetLatestAppeal.mockResolvedValue({ id: 8, status: 'Rejected', resolvedAt: new Date() });
    await createEntityAppealHandler({ input: storylineInput, ctx: ctxUser() });
    expect(mockGetLatestAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: EntityType.Storyline, entityId: 31, userId: 990100013 })
    );
    expect(mockReopenAppeal).toHaveBeenCalledWith({ id: 8, message: storylineInput.message });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });
});

// An image a CSAM report names reads as a moderator block. The image cases above are the control.
describe('createEntityAppealHandler — an image a CSAM report names', () => {
  it('refuses, before any charge, in the usual words', async () => {
    mockGetImageById.mockResolvedValue({
      id: 99,
      userId: 990100013,
      blockedFor: 'moderated',
      needsReview: null,
    });
    mockIsImageAppealRefused.mockResolvedValue(true);

    await expect(
      createEntityAppealHandler({
        input: { entityId: 99, entityType: EntityType.Image, message: 'Please review again.' },
        ctx: ctxUser(990100013),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: IMAGE_NOT_APPEALABLE });
    expect(mockIsImageAppealRefused).toHaveBeenCalledWith({ imageId: 99, userId: 990100013 });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
  });
});

// An appeal is the user's own act: a moderator impersonating them must not file one or spend
// their Buzz on its fee. Keep this refusal ahead of every entity branch.
describe('createEntityAppealHandler while impersonating', () => {
  const imageInput = {
    entityId: 990100031,
    entityType: EntityType.Image,
    message: 'Mine.',
  } as const;
  const ownImage = { id: 990100031, userId: 990100013, blockedFor: 'moderated', needsReview: null };
  const impersonated = () =>
    ({ user: { id: 990100013 }, impersonatedBy: 5, features: { isGreen: false } } as never);

  it.each([
    ['an image', imageInput],
    ['a model', baseInput],
    ['a 3D model', { ...baseInput, entityType: EntityType.Model3D }],
    ['a bounty', { ...baseInput, entityType: EntityType.Bounty }],
    ['a storyline', { ...baseInput, entityType: EntityType.Storyline }],
  ])('refuses %s appeal before reading anything, and files nothing', async (_, input) => {
    mockGetImageById.mockResolvedValue(ownImage);
    mockModelFindUnique.mockResolvedValue(flaggedModel as never);

    await expect(createEntityAppealHandler({ input, ctx: impersonated() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: APPEAL_REFUSED_WHILE_IMPERSONATING,
    });
    expect(mockCreateEntityAppeal).not.toHaveBeenCalled();
    expect(mockReopenAppeal).not.toHaveBeenCalled();
    // Ahead of every entity branch: none of them, nor a reopen or a lock-review takeover, is reached.
    expect(mockGetImageById).not.toHaveBeenCalled();
    expect(mockModelFindUnique).not.toHaveBeenCalled();
    expect(mockModel3DFindUnique).not.toHaveBeenCalled();
    expect(dbMock.dbRead.bounty.findUnique).not.toHaveBeenCalled();
    expect(dbMock.dbRead.storyline.findUnique).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
  });

  it('still files the owner’s own image appeal', async () => {
    mockGetImageById.mockResolvedValue(ownImage);
    await createEntityAppealHandler({ input: imageInput, ctx: ctxUser() });
    expect(mockCreateEntityAppeal).toHaveBeenCalledTimes(1);
  });
});
