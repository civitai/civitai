import { describe, expect, it } from 'vitest';
import { credentialViews, editorViewer } from '~/server/auth/full-user-credential';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

const moderator = { id: 5, isModerator: true };
const member = { id: 6, isModerator: false };
const userKey = (tokenScope: bigint) => ({
  apiKeyId: 9,
  apiKeyType: ApiKeyType.User,
  subject: { type: 'apiKey' as const, id: 9 },
  tokenScope,
});

describe('credentialViews', () => {
  it.each([
    ['a session', {}, moderator, { asModerator: true, asOwner: true }],
    [
      'a full-access key',
      userKey(TokenScope.Full),
      moderator,
      { asModerator: true, asOwner: true },
    ],
    [
      'a scoped key',
      userKey(TokenScope.MediaRead),
      moderator,
      { asModerator: false, asOwner: false },
    ],
    [
      'an app token',
      { subject: { type: 'oauth' as const, id: 'app' } },
      moderator,
      { asModerator: false, asOwner: false },
    ],
    ['a session of a member', {}, member, { asModerator: false, asOwner: true }],
    ['a signed-out request', {}, undefined, { asModerator: false, asOwner: true }],
  ])('%s', (_, credential, user, views) => {
    expect(credentialViews({ ...credential, user } as never)).toEqual(views);
  });
});

// An editor read keeps a held cover for its uploader on the owner view only (civitai/civitai#11750).
describe('editorViewer', () => {
  it.each([
    ['a session', {}, true],
    ['a full-access key', userKey(TokenScope.Full), true],
    ['a scoped key', userKey(TokenScope.MediaRead), false],
    ['an app token', { subject: { type: 'oauth' as const, id: 'app' } }, false],
  ])('%s', (_, credential, asOwner) => {
    expect(editorViewer({ ...credential, user: moderator } as never)).toEqual({
      userId: moderator.id,
      asOwner,
    });
  });
});
