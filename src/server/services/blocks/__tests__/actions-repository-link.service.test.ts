import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type { ActionsRunSource } from '~/server/schema/blocks/actions-run-source.schema';
import {
  clearActionsRepositoryLinkInTransaction,
  confirmActionsRepositoryLink,
  getActionsRepositoryLinkState,
  recordActionsRepositoryProposal,
  unlinkActionsRepository,
} from '~/server/services/blocks/actions-repository-link.service';

/**
 * The owner's side of the GitHub Actions link: only the app's owner reads, confirms or removes it,
 * and only a repository a refused, verified run proposed can be linked. Proposals are kept one per
 * repository, so a newer one cannot replace an older one from another repository. Over the
 * canonical db and Redis mocks, with the Redis hash held in a map.
 */

const APP_BLOCK_ID = 'ab_lantern_55';
const OWNER_ID = 3307;
const EDITOR_ID = 3308;
const PROPOSAL_KEY = `blocks:actions-repository-proposal:${APP_BLOCK_ID}`;
const OWNER_GITHUB_ID = '1029384';

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

/** A refused run's facts, as the verifier returns them. */
function run(over: Partial<ActionsRunSource> = {}): ActionsRunSource {
  return {
    repository: 'lantern-co/lantern-app',
    repositoryId: '918273645',
    repositoryOwnerId: OWNER_GITHUB_ID,
    sha: '4b3a29180716f5e4d3c2b1a0f9e8d7c6b5a49382',
    ref: 'refs/tags/v2.0.1',
    workflowRef: 'lantern-co/lantern-app/.github/workflows/release.yml@refs/tags/v2.0.1',
    repositoryVisibility: 'public',
    runId: '77120034',
    ...over,
  };
}
const LOOKALIKE = run({
  repository: 'lantern-cco/lantern-app',
  repositoryId: '918273999',
  repositoryOwnerId: '6660666',
  workflowRef: 'lantern-cco/lantern-app/.github/workflows/release.yml@refs/tags/v2.0.1',
  runId: '88000111',
});

function proposalJson(r: ActionsRunSource, proposedByUserId: number, proposedAt: string) {
  return JSON.stringify({
    repositoryId: r.repositoryId,
    repositoryOwnerId: r.repositoryOwnerId,
    repository: r.repository,
    ownerLogin: r.repository.split('/')[0],
    workflowRef: r.workflowRef,
    ref: r.ref,
    sha: r.sha,
    runId: r.runId,
    proposedByUserId,
    proposedAt,
  });
}

const LINKED_ROW = {
  repositoryId: '555000111',
  repositoryOwnerId: OWNER_GITHUB_ID,
  repository: 'lantern-co/lantern-old',
  linkedByUserId: OWNER_ID,
  linkedAt: new Date('2026-11-01T00:00:00Z'),
};

/** The proposal hash, field = repository id. */
let hash: Map<string, string>;

beforeEach(() => {
  hash = new Map();
  dbMock.dbRead.appBlock.findUnique.mockReset();
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({
    id: APP_BLOCK_ID,
    app: { userId: OWNER_ID },
  });
  dbMock.dbRead.account.findFirst.mockReset();
  dbMock.dbRead.account.findFirst.mockResolvedValue(null);
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockResolvedValue([]);
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  redisMock.redis.hGetAll.mockReset();
  redisMock.redis.hGetAll.mockImplementation((async () => Object.fromEntries(hash)) as never);
  redisMock.redis.hSet.mockReset();
  redisMock.redis.hSet.mockImplementation((async (_k: string, field: string, value: string) => {
    hash.set(field, value);
    return 1;
  }) as never);
  redisMock.redis.hDel.mockReset();
  redisMock.redis.hDel.mockImplementation((async (_k: string, field: string) =>
    hash.delete(field) ? 1 : 0) as never);
  redisMock.redis.del.mockReset();
  redisMock.redis.del.mockImplementation((async () => {
    hash.clear();
    return 1;
  }) as never);
  redisMock.redis.expire.mockReset();
  redisMock.redis.expire.mockResolvedValue(true as never);
});

async function trpcCode(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(TRPCError);
  return (err as TRPCError).code;
}

/** The values a tagged `$executeRaw` call was given (the template's interpolations). */
function executeRawValues(): unknown[] {
  const call = dbMock.dbWrite.$executeRaw.mock.calls[0];
  return call.slice(1);
}

describe('recordActionsRepositoryProposal', () => {
  it("stores the run's facts: owner login, workflow, tag, commit, run id, who and when", async () => {
    await recordActionsRepositoryProposal(
      APP_BLOCK_ID,
      run(),
      EDITOR_ID,
      Date.parse('2026-12-05T08:00:00Z')
    );
    expect(redisMock.redis.hSet).toHaveBeenCalledWith(
      PROPOSAL_KEY,
      '918273645',
      expect.any(String)
    );
    expect(JSON.parse(hash.get('918273645')!)).toEqual({
      repositoryId: '918273645',
      repositoryOwnerId: OWNER_GITHUB_ID,
      repository: 'lantern-co/lantern-app',
      ownerLogin: 'lantern-co',
      workflowRef: 'lantern-co/lantern-app/.github/workflows/release.yml@refs/tags/v2.0.1',
      ref: 'refs/tags/v2.0.1',
      sha: '4b3a29180716f5e4d3c2b1a0f9e8d7c6b5a49382',
      runId: '77120034',
      proposedByUserId: EDITOR_ID,
      proposedAt: '2026-12-05T08:00:00.000Z',
    });
    expect(redisMock.redis.expire).toHaveBeenCalledWith(PROPOSAL_KEY, 7 * 24 * 60 * 60);
  });

  it('a run from ANOTHER repository is kept beside the first, never in its place', async () => {
    await recordActionsRepositoryProposal(APP_BLOCK_ID, run(), OWNER_ID);
    await recordActionsRepositoryProposal(APP_BLOCK_ID, LOOKALIKE, OWNER_ID);
    expect([...hash.keys()].sort()).toEqual(['918273645', '918273999']);
    expect(JSON.parse(hash.get('918273645')!).repository).toBe('lantern-co/lantern-app');
  });

  it('a later run from the SAME repository refreshes its own entry', async () => {
    await recordActionsRepositoryProposal(APP_BLOCK_ID, run(), OWNER_ID);
    await recordActionsRepositoryProposal(APP_BLOCK_ID, run({ runId: '77120099' }), OWNER_ID);
    expect(hash.size).toBe(1);
    expect(JSON.parse(hash.get('918273645')!).runId).toBe('77120099');
  });

  it('at most five repositories wait: a sixth is not recorded, the first five stay', async () => {
    for (let i = 0; i < 5; i++) {
      await recordActionsRepositoryProposal(
        APP_BLOCK_ID,
        run({ repository: `org${i}/app`, repositoryId: `70000000${i}` }),
        OWNER_ID
      );
    }
    await recordActionsRepositoryProposal(APP_BLOCK_ID, LOOKALIKE, OWNER_ID);
    expect(hash.size).toBe(5);
    expect(hash.has(LOOKALIKE.repositoryId)).toBe(false);
  });

  it('an expired entry does not count toward the five, and is not shown', async () => {
    for (let i = 0; i < 5; i++) {
      hash.set(
        `70000000${i}`,
        proposalJson(
          run({ repository: `org${i}/app`, repositoryId: `70000000${i}` }),
          OWNER_ID,
          hoursAgo(8 * 24)
        )
      );
    }
    await recordActionsRepositoryProposal(APP_BLOCK_ID, LOOKALIKE, OWNER_ID);
    expect(hash.has(LOOKALIKE.repositoryId)).toBe(true);
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.proposals.map((p) => p.repositoryId)).toEqual([LOOKALIKE.repositoryId]);
  });
});

describe('getActionsRepositoryLinkState', () => {
  it('the owner sees the link, each waiting repository with its run facts, and both warnings', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([LINKED_ROW]);
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    hash.set('918273999', proposalJson(LOOKALIKE, EDITOR_ID, hoursAgo(1)));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.available).toBe(true);
    expect(state.linked).toEqual({
      repositoryId: LINKED_ROW.repositoryId,
      repositoryOwnerId: LINKED_ROW.repositoryOwnerId,
      repository: LINKED_ROW.repository,
    });
    expect(state.proposals.map((p) => [p.repository, p.proposedByOwner, p.runId])).toEqual([
      ['lantern-co/lantern-app', true, '77120034'],
      ['lantern-cco/lantern-app', false, '88000111'],
    ]);
    expect(state.multipleRepositories).toBe(true);
    expect(state.usedFromUnlinkedRepository).toBe(true);
    expect(redisMock.redis.hGetAll).toHaveBeenCalledWith(PROPOSAL_KEY);
  });

  it('one waiting repository and no link: neither warning', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.multipleRepositories).toBe(false);
    expect(state.usedFromUnlinkedRepository).toBe(false);
  });

  it("marks whether the repository's GitHub owner is the owner's signed-in GitHub account", async () => {
    dbMock.dbRead.account.findFirst.mockResolvedValue({ providerAccountId: OWNER_GITHUB_ID });
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    hash.set('918273999', proposalJson(LOOKALIKE, OWNER_ID, hoursAgo(2)));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.proposals.map((p) => p.ownedByYourGitHubAccount)).toEqual([true, false]);
    expect(dbMock.dbRead.account.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: OWNER_ID, provider: 'github' } })
    );
  });

  it('no GitHub account signed in: unknown, not "no"', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.proposals[0].ownedByYourGitHubAccount).toBeNull();
  });

  it('a proposal for the repository already linked is not shown', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([LINKED_ROW]);
    hash.set(
      LINKED_ROW.repositoryId,
      proposalJson(run({ repositoryId: LINKED_ROW.repositoryId }), OWNER_ID, hoursAgo(1))
    );
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.proposals).toEqual([]);
    expect(state.usedFromUnlinkedRepository).toBe(false);
  });

  it("a link someone else made (a previous owner's) reads as not linked", async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ ...LINKED_ROW, linkedByUserId: 1111 }]);
    expect((await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID)).linked).toBeNull();
  });

  it('columns missing: not available, nothing linked', async () => {
    dbMock.dbRead.$queryRaw.mockRejectedValue(Object.assign(new Error('x'), { code: '42703' }));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state.available).toBe(false);
    expect(state.linked).toBeNull();
  });

  it('anyone but the owner (an editor) is refused', async () => {
    expect(await trpcCode(getActionsRepositoryLinkState(APP_BLOCK_ID, EDITOR_ID))).toBe(
      'FORBIDDEN'
    );
  });

  it('an unknown app is NOT_FOUND', async () => {
    dbMock.dbRead.appBlock.findUnique.mockResolvedValue(null);
    expect(await trpcCode(getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID))).toBe('NOT_FOUND');
  });
});

describe('confirmActionsRepositoryLink', () => {
  it("links the chosen proposal's GitHub ids and name, and drops only that proposal", async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    hash.set('918273999', proposalJson(LOOKALIKE, EDITOR_ID, hoursAgo(1)));
    const linked = await confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273645');
    expect(linked).toEqual({
      repositoryId: '918273645',
      repositoryOwnerId: OWNER_GITHUB_ID,
      repository: 'lantern-co/lantern-app',
    });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(executeRawValues()).toEqual([
      '918273645',
      OWNER_GITHUB_ID,
      'lantern-co/lantern-app',
      OWNER_ID,
      APP_BLOCK_ID,
    ]);
    expect(redisMock.redis.hDel).toHaveBeenCalledWith(PROPOSAL_KEY, '918273645');
    // The other repository is still shown to the owner.
    expect([...hash.keys()]).toEqual(['918273999']);
  });

  it('no such proposal: CONFLICT, nothing written', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(3)));
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273646'))).toBe(
      'CONFLICT'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('an expired proposal: CONFLICT', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(8 * 24)));
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273645'))).toBe(
      'CONFLICT'
    );
  });

  it('a malformed proposal is no proposal', async () => {
    hash.set(
      '918273645',
      proposalJson(run({ repositoryOwnerId: 'not-a-number' }), OWNER_ID, hoursAgo(1))
    );
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273645'))).toBe(
      'CONFLICT'
    );
  });

  it('anyone but the owner is refused before the proposals are read', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(1)));
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, EDITOR_ID, '918273645'))).toBe(
      'FORBIDDEN'
    );
    expect(redisMock.redis.hGetAll).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('columns missing: PRECONDITION_FAILED, the proposal kept', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(1)));
    dbMock.dbWrite.$executeRaw.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2022' }));
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273645'))).toBe(
      'PRECONDITION_FAILED'
    );
    expect(hash.has('918273645')).toBe(true);
  });
});

describe('unlinkActionsRepository', () => {
  it('the owner clears the link and every proposal', async () => {
    hash.set('918273645', proposalJson(run(), OWNER_ID, hoursAgo(1)));
    await unlinkActionsRepository(APP_BLOCK_ID, OWNER_ID);
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(executeRawValues()).toEqual([APP_BLOCK_ID]);
    expect(redisMock.redis.del).toHaveBeenCalledWith(PROPOSAL_KEY);
  });

  it('anyone but the owner is refused', async () => {
    expect(await trpcCode(unlinkActionsRepository(APP_BLOCK_ID, EDITOR_ID))).toBe('FORBIDDEN');
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('clearActionsRepositoryLinkInTransaction', () => {
  it('columns present: clears the link on this app', async () => {
    const tx = {
      $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
      $executeRaw: vi.fn(async () => 1),
    };
    await clearActionsRepositoryLinkInTransaction(tx, APP_BLOCK_ID);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0] as unknown as [
      string[],
      ...unknown[]
    ];
    expect(strings.join('?')).toContain('"actions_repository_id" = NULL');
    expect(values).toEqual([APP_BLOCK_ID]);
  });

  it('columns absent: skips the write, so the transaction is never aborted by a 42703', async () => {
    const tx = { $queryRaw: vi.fn(async () => []), $executeRaw: vi.fn(async () => 1) };
    await clearActionsRepositoryLinkInTransaction(tx, APP_BLOCK_ID);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});
