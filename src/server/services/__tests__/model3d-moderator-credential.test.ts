import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks';

const { getModel3DById, getModel3DByWorkflowId, getModel3DFiles, getModel3DsInfinite } =
  await import('~/server/services/model3d.service');

/**
 * The model3d reads give a moderator another user's draft, its files and the unrated feed only
 * with `asModerator` (`actsAsModerator(ctx)`, a session or a full-access key), never off the raw
 * `user.isModerator` that an app token or scoped key also carries.
 */

const MOD = { id: 990_812_001, isModerator: true } as never;
const draft = {
  id: 3,
  userId: 990_812_002,
  status: 'Draft',
  deletedAt: null,
  workflowId: 'wf-1',
  files: [],
  thumbnailImage: null,
  sourceImage: null,
};

const notFound = (p: Promise<unknown>) =>
  p.then(
    () => false,
    (e: { code?: string }) => e?.code === 'NOT_FOUND'
  );

beforeEach(() => {
  dbMock.dbRead.model3D.findUnique.mockResolvedValue(draft as never);
  dbMock.dbRead.model3D.findMany.mockResolvedValue([] as never);
});

describe("another user's draft, for a moderator", () => {
  it.each([
    ['getById', (asModerator: boolean) => getModel3DById({ id: 3, user: MOD, asModerator })],
    [
      'getFiles',
      (asModerator: boolean) =>
        getModel3DFiles({ input: { id: 3 } as never, user: MOD, asModerator }),
    ],
  ])('%s is read only with the moderator view', async (_, read) => {
    expect(await notFound(read(false))).toBe(true);
    expect(await notFound(read(true))).toBe(false);
  });

  it('getByWorkflowId is read only with the moderator view', async () => {
    const read = (asModerator: boolean) =>
      getModel3DByWorkflowId({ input: { workflowId: 'wf-1' } as never, user: MOD, asModerator });
    expect(await read(false)).toBeNull();
    expect(await read(true)).toMatchObject({ id: 3 });
  });
});

describe('the unrated feed, for a moderator', () => {
  const whereFor = async (asModerator: boolean) => {
    await getModel3DsInfinite({ limit: 10, unrated: true, user: MOD, asModerator } as never);
    return JSON.stringify(dbMock.dbRead.model3D.findMany.mock.calls.at(-1)![0]!.where);
  };

  it('lists unrated rows with the moderator view', async () => {
    expect(await whereFor(true)).toContain('"nsfwLevel":0');
  });

  it('keeps them out without it', async () => {
    expect(await whereFor(false)).toContain('"nsfwLevel":{"not":0}');
  });
});
