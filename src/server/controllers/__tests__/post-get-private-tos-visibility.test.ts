import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CommonService from '~/server/services/common.service';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';

/**
 * `post.get` on a Private or ToS-removed post: only its owner and moderators get it, and on a Private
 * (never a ToS-removed) post a holder of a Post EntityAccess grant, as the post page admits them.
 * Anyone else gets NOT_FOUND, as for a missing post. The handler runs the real `getPostDetail`; only
 * its two Kysely statements, the grant lookup and the post's decorations are stubbed. The row stub
 * is a published, rated post, which the row rule (pinned in hot-reads-6.kysely-parity.test.ts) shows
 * to every viewer, so any refusal here is the Private / ToS rule's own.
 */

const m = vi.hoisted(() => ({
  getPostDetailRow: vi.fn(),
  getUserWithCosmetics: vi.fn(),
  hasEntityAccess: vi.fn(),
}));

vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  getPostDetailRow: m.getPostDetailRow,
  getUserWithCosmetics: m.getUserWithCosmetics,
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  getKyselyWithoutLag: vi.fn(async () => (await import('~/server/db/kyselyDb')).kyselyRead),
}));
vi.mock('~/server/services/common.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonService>()),
  hasEntityAccess: m.hasEntityAccess,
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  amIBlockedByUser: vi.fn(async () => false),
}));
vi.mock('~/server/services/blocks/post-app-chip.service', () => ({
  readPostAppChip: vi.fn(async () => null),
}));

import { getPostHandler } from '~/server/controllers/post.controller';

const POST = 4417;
const OWNER = 5;
const STRANGER = { id: 77, isModerator: false };
const MODERATOR = { id: 78, isModerator: true };
const OWNER_USER = { id: OWNER, isModerator: false };

type Viewer = { id: number; isModerator: boolean } | undefined;
type PostState = { availability: 'Public' | 'Private' | 'Unsearchable'; tosViolation: boolean };

const PUBLIC: PostState = { availability: 'Public', tosViolation: false };
const PRIVATE: PostState = { availability: 'Private', tosViolation: false };
const TOS: PostState = { availability: 'Public', tosViolation: true };
const PRIVATE_TOS: PostState = { availability: 'Private', tosViolation: true };

function postIs(state: PostState) {
  m.getPostDetailRow.mockResolvedValue({
    id: POST,
    nsfw: false,
    nsfwLevel: 1,
    title: 'T',
    detail: '<p>d</p>',
    modelVersionId: null,
    publishedModelVersionId: null,
    userId: OWNER,
    publishedAt: new Date('2020-01-01'),
    tags: [],
    collectionId: null,
    ...state,
  });
}

const ctx = (user: Viewer, over: Record<string, unknown> = {}) =>
  ({
    user,
    features: { canViewNsfw: false, storylineText: false },
    req: { headers: { host: 'civitai.com' } },
    ...over,
  } as never);

/** The post's id when post.get serves it, `NOT_FOUND` when it refuses. */
async function postGet(user: Viewer, over?: Record<string, unknown>) {
  try {
    const post = await getPostHandler({ input: { id: POST }, ctx: ctx(user, over) });
    return post.id;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getUserWithCosmetics.mockResolvedValue({
    id: OWNER,
    username: 'owner',
    deletedAt: null,
    image: null,
    profilePictureId: null,
    cosmetics: [],
  });
  m.hasEntityAccess.mockImplementation(async ({ entityIds }: { entityIds: number[] }) =>
    entityIds.map((entityId) => ({ entityId, hasAccess: false }))
  );
});

const grantHeld = () =>
  m.hasEntityAccess.mockImplementation(async ({ entityIds }: { entityIds: number[] }) =>
    entityIds.map((entityId) => ({ entityId, hasAccess: true }))
  );

describe('post.get on a Private or ToS-removed post', () => {
  it.each([
    ['Public', PUBLIC, { owner: POST, moderator: POST, stranger: POST, signedOut: POST }],
    [
      'Private',
      PRIVATE,
      { owner: POST, moderator: POST, stranger: 'NOT_FOUND', signedOut: 'NOT_FOUND' },
    ],
    [
      'ToS-removed',
      TOS,
      { owner: POST, moderator: POST, stranger: 'NOT_FOUND', signedOut: 'NOT_FOUND' },
    ],
    [
      'Private and ToS-removed',
      PRIVATE_TOS,
      { owner: POST, moderator: POST, stranger: 'NOT_FOUND', signedOut: 'NOT_FOUND' },
    ],
  ])('%s: owner, moderator, stranger, signed out', async (_label, state, expected) => {
    postIs(state);
    expect({
      owner: await postGet(OWNER_USER),
      moderator: await postGet(MODERATOR),
      stranger: await postGet(STRANGER),
      signedOut: await postGet(undefined),
    }).toEqual(expected);
  });

  it('Unsearchable is not Private: served to a stranger and signed out', async () => {
    postIs({ availability: 'Unsearchable', tosViolation: false });
    expect([await postGet(STRANGER), await postGet(undefined)]).toEqual([POST, POST]);
  });

  it('a Post EntityAccess grant opens a Private post to its holder, as the post page does', async () => {
    postIs(PRIVATE);
    grantHeld();
    expect(await postGet(STRANGER)).toBe(POST);
    expect(m.hasEntityAccess).toHaveBeenCalledWith({
      userId: STRANGER.id,
      isModerator: false,
      entityIds: [POST],
      entityType: 'Post',
    });
  });

  it('a grant does not open a ToS-removed post, Private or not', async () => {
    grantHeld();
    postIs(TOS);
    expect(await postGet(STRANGER)).toBe('NOT_FOUND');
    postIs(PRIVATE_TOS);
    expect(await postGet(STRANGER)).toBe('NOT_FOUND');
  });

  it('asks for a grant only for a signed-in viewer who is neither owner nor moderator', async () => {
    postIs(PRIVATE);
    await postGet(OWNER_USER);
    await postGet(MODERATOR);
    await postGet(undefined);
    expect(m.hasEntityAccess).not.toHaveBeenCalled();
  });

  it("refuses the owner on a narrow-scope key, which reads as no one, and serves the owner's session", async () => {
    const narrowKey = {
      apiKeyId: 9,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 9 },
      tokenScope: 1n,
    };
    for (const state of [PRIVATE, TOS]) {
      postIs(state);
      expect(await postGet(OWNER_USER, narrowKey)).toBe('NOT_FOUND');
      expect(await postGet(OWNER_USER)).toBe(POST);
    }
  });

  it("keeps post.get's payload as it was: no tosViolation field", async () => {
    postIs(TOS);
    const post = await getPostHandler({ input: { id: POST }, ctx: ctx(OWNER_USER) });
    expect(post).not.toHaveProperty('tosViolation');
    expect(post.availability).toBe('Public');
  });
});
