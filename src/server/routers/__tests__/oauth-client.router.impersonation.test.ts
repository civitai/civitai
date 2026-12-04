import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetSharedMocks } from '~/__tests__/mocks';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * OAuth client writes are refused while impersonating, as API key creation is: a moderator acting
 * as a user changes none of that user's OAuth apps. Keep the refusal ahead of every lookup and write.
 */

const { oauthClientRouter } = await import('../oauth-client.router');

const OWNER = { id: 7, isModerator: false, bannedAt: null, muted: false };
const OWN_APP = { id: 'own-app', userId: OWNER.id, isConfidential: true, allowedScopes: 1n };

function caller(impersonatedBy?: number) {
  return oauthClientRouter.createCaller({
    acceptableOrigin: true,
    user: OWNER,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: {} as never,
    track: undefined,
    ...(impersonatedBy != null && { impersonatedBy }),
  } as never);
}

const REFUSED = { code: 'FORBIDDEN', message: "OAuth apps can't be changed while impersonating" };

beforeEach(() => {
  resetSharedMocks();
  dbMock.dbWrite.oauthClient.findFirst.mockResolvedValue(OWN_APP as never);
});

describe('oauthClient writes while impersonating', () => {
  it.each([
    ['create', () => caller(5).create({ name: 'App', redirectUris: ['https://example.test/cb'] })],
    ['update', () => caller(5).update({ id: OWN_APP.id, name: 'Renamed' })],
    ['rotateSecret', () => caller(5).rotateSecret({ id: OWN_APP.id })],
    ['delete', () => caller(5).delete({ id: OWN_APP.id })],
  ])('refuses %s before any lookup or write', async (_, call) => {
    await expect(call()).rejects.toMatchObject(REFUSED);
    expect(dbMock.dbRead.user.findUnique).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.oauthClient.findFirst).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.oauthClient.create).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.oauthClient.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.oauthClient.delete).not.toHaveBeenCalled();
  });

  it('still updates the owner’s own app on their own session', async () => {
    dbMock.dbWrite.oauthClient.update.mockResolvedValue(OWN_APP as never);
    await caller().update({ id: OWN_APP.id, name: 'Renamed' });
    expect(dbMock.dbWrite.oauthClient.update).toHaveBeenCalled();
  });
});
