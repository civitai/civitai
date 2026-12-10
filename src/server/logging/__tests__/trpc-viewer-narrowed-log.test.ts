import { beforeEach, describe, expect, it, vi } from 'vitest';
import { constants } from '~/server/common/constants';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const { logToAxiom } = await import('~/server/logging/client');
const { logViewerNarrowed } = await import('~/server/logging/trpc-viewer-narrowed-log');

const key = (tokenScope: bigint) => ({
  apiKeyId: 9,
  apiKeyType: 'User' as const,
  subject: { type: 'apiKey' as const, id: 9 },
  tokenScope,
});

/** The request context as createContext builds it: the viewer through withModeratorRightsFor. */
function ctx(account: { id: number; isModerator: boolean }, credential: object) {
  return {
    ...credential,
    user: withModeratorRightsFor(account, credential),
    appBlocksAuthorSubject: account,
  };
}

const system = { id: constants.system.user.id, isModerator: true };
const moderator = { id: 990000001, isModerator: true };

let now = 0;
const logged = () => vi.mocked(logToAxiom).mock.calls.map(([event]) => event);

beforeEach(() => {
  vi.mocked(logToAxiom).mockClear();
  now += 120_000; // past the dedup window
});

describe('logViewerNarrowed', () => {
  it("logs 'spared' for the system account on a read-only key, which keeps the moderator flag", () => {
    const c = ctx(system, key(TokenScope.ModelsRead));
    expect(c.user?.isModerator).toBe(true);
    logViewerNarrowed(c, 'model.getById', now);
    expect(logged()).toEqual([
      {
        name: 'trpc-viewer-narrowed',
        type: 'info',
        payload: { kind: 'spared', path: 'model.getById', credentialClass: 'User' },
      },
    ]);
  });

  it("logs 'control' for a moderator whose scoped key already withholds the flag", () => {
    const c = ctx(moderator, key(TokenScope.ModelsRead));
    expect(c.user?.isModerator).toBe(false);
    logViewerNarrowed(c, 'model.getById', now);
    expect(logged()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ kind: 'control' }) }),
    ]);
  });

  it('logs nothing for a moderator on a session or a full-scope key, or for a non-moderator', () => {
    logViewerNarrowed(ctx(moderator, {}), 'model.getById', now);
    logViewerNarrowed(ctx(moderator, key(TokenScope.Full)), 'model.getById', now);
    logViewerNarrowed(
      ctx({ id: 990000002, isModerator: false }, key(TokenScope.ModelsRead)),
      'model.getById',
      now
    );
    expect(logged()).toEqual([]);
  });

  it('logs a path once per window, and again after it', () => {
    const c = ctx(system, key(TokenScope.ModelsRead));
    logViewerNarrowed(c, 'model.getAll', now);
    logViewerNarrowed(c, 'model.getAll', now + 1_000);
    logViewerNarrowed(c, 'model.getAll', now + 61_000);
    expect(logged()).toHaveLength(2);
  });
});
