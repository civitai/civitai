import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  confirmActionsRepositoryLink,
  getActionsRepositoryLinkState,
  unlinkActionsRepository,
} from '~/server/services/blocks/actions-repository-link.service';

/**
 * The owner's side of the GitHub Actions link: only the app's owner reads, confirms or removes it,
 * and only a repository a refused, verified run proposed can be linked. Over the canonical db and
 * Redis mocks.
 */

const APP_BLOCK_ID = 'ab_lantern_55';
const OWNER_ID = 3307;
const EDITOR_ID = 3308;
const PROPOSAL_KEY = `blocks:actions-repository-proposal:${APP_BLOCK_ID}`;

const PROPOSED = {
  repositoryId: '918273645',
  repositoryOwnerId: '1029384',
  repository: 'lantern-co/lantern-app',
  proposedAt: '2026-12-01T10:00:00.000Z',
};
const LINKED_ROW = {
  repositoryId: '555000111',
  repositoryOwnerId: '1029384',
  repository: 'lantern-co/lantern-old',
  linkedByUserId: OWNER_ID,
  linkedAt: new Date('2026-11-01T00:00:00Z'),
};

beforeEach(() => {
  dbMock.dbRead.appBlock.findUnique.mockReset();
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({
    id: APP_BLOCK_ID,
    app: { userId: OWNER_ID },
  });
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockResolvedValue([]);
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  redisMock.redis.get.mockReset();
  redisMock.redis.get.mockResolvedValue(null);
  redisMock.redis.del.mockReset();
  redisMock.redis.del.mockResolvedValue(1);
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

describe('getActionsRepositoryLinkState', () => {
  it('the owner sees the link and a proposal for another repository', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([LINKED_ROW]);
    redisMock.redis.get.mockResolvedValue(JSON.stringify(PROPOSED));
    const state = await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID);
    expect(state).toEqual({
      available: true,
      linked: {
        repositoryId: LINKED_ROW.repositoryId,
        repositoryOwnerId: LINKED_ROW.repositoryOwnerId,
        repository: LINKED_ROW.repository,
      },
      proposal: PROPOSED,
    });
    expect(redisMock.redis.get).toHaveBeenCalledWith(PROPOSAL_KEY);
  });

  it('a proposal for the repository already linked is not shown', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([LINKED_ROW]);
    redisMock.redis.get.mockResolvedValue(
      JSON.stringify({ ...PROPOSED, repositoryId: LINKED_ROW.repositoryId })
    );
    expect((await getActionsRepositoryLinkState(APP_BLOCK_ID, OWNER_ID)).proposal).toBeNull();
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
  it("links the proposal's GitHub ids and name, records who linked it, and clears the proposal", async () => {
    redisMock.redis.get.mockResolvedValue(JSON.stringify(PROPOSED));
    const linked = await confirmActionsRepositoryLink(
      APP_BLOCK_ID,
      OWNER_ID,
      PROPOSED.repositoryId
    );
    expect(linked).toEqual({
      repositoryId: PROPOSED.repositoryId,
      repositoryOwnerId: PROPOSED.repositoryOwnerId,
      repository: PROPOSED.repository,
    });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(executeRawValues()).toEqual([
      PROPOSED.repositoryId,
      PROPOSED.repositoryOwnerId,
      PROPOSED.repository,
      OWNER_ID,
      APP_BLOCK_ID,
    ]);
    expect(redisMock.redis.del).toHaveBeenCalledWith(PROPOSAL_KEY);
  });

  it('no proposal: CONFLICT, nothing written', async () => {
    expect(
      await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, PROPOSED.repositoryId))
    ).toBe('CONFLICT');
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('a proposal for a different repository than the one shown: CONFLICT, nothing written', async () => {
    redisMock.redis.get.mockResolvedValue(JSON.stringify(PROPOSED));
    expect(await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, '918273646'))).toBe(
      'CONFLICT'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('a malformed proposal is no proposal', async () => {
    redisMock.redis.get.mockResolvedValue(
      JSON.stringify({ ...PROPOSED, repositoryOwnerId: 'not-a-number' })
    );
    expect(
      await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, PROPOSED.repositoryId))
    ).toBe('CONFLICT');
  });

  it('anyone but the owner is refused before the proposal is read', async () => {
    redisMock.redis.get.mockResolvedValue(JSON.stringify(PROPOSED));
    expect(
      await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, EDITOR_ID, PROPOSED.repositoryId))
    ).toBe('FORBIDDEN');
    expect(redisMock.redis.get).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('columns missing: PRECONDITION_FAILED, the proposal kept', async () => {
    redisMock.redis.get.mockResolvedValue(JSON.stringify(PROPOSED));
    dbMock.dbWrite.$executeRaw.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2022' }));
    expect(
      await trpcCode(confirmActionsRepositoryLink(APP_BLOCK_ID, OWNER_ID, PROPOSED.repositoryId))
    ).toBe('PRECONDITION_FAILED');
    expect(redisMock.redis.del).not.toHaveBeenCalled();
  });
});

describe('unlinkActionsRepository', () => {
  it('the owner clears the link and any proposal', async () => {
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

// A seam ledger: the credential rule's GitHub Actions exception trusts a grant only because ONE
// module, after verifying the token, makes it. A second maker (or a second place attaching a grant
// to a credential) must be added here on purpose, or this fails. It also fails if the set SHRINKS.
describe('who may make an actionsSubmitGrant', () => {
  const SRC = join(__dirname, '../../../..');
  function sources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '__tests__') continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) sources(path, out);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
    }
    return out;
  }
  const files = sources(SRC);

  it('reads the source tree (positive control)', () => {
    expect(files.some((f) => f.endsWith('auth/full-user-credential.ts'))).toBe(true);
  });

  it('only actions-repository-link.service.ts makes a grant or attaches one to a credential', () => {
    const makers = files
      .filter((f) => {
        const text = readFileSync(f, 'utf8');
        return /issueActionsSubmitGrant\(|actionsSubmitGrant\s*[:=](?!=)|\{\s*actionsSubmitGrant\s*\}|,\s*actionsSubmitGrant\s*\}/.test(
          text
        );
      })
      .map((f) => relative(SRC, f))
      .sort();
    // The definition, and its one caller (which runs after the token is verified).
    expect(makers).toEqual([
      'server/auth/actions-submit-grant.ts',
      'server/services/blocks/actions-repository-link.service.ts',
    ]);
  });
});
