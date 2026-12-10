import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BlocklistService from '~/server/services/blocklist.service';

// Empty blocklists, so only the reserved-name check can refuse: the static list's `civit` entry would
// otherwise refuse every case here on its own. The static list is filled where a test needs it.
const staticList = vi.hoisted(() => ({ exact: [] as string[], partial: [] as string[] }));
vi.mock('~/utils/blocklist-username.json', () => ({ default: staticList }));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  getBlocklistData: vi.fn(async () => []),
}));
vi.mock('~/server/recaptcha/client', () => ({ verifyCaptchaToken: vi.fn(async () => true) }));
const { mockQueueOwnedContent } = vi.hoisted(() => ({
  mockQueueOwnedContent: vi.fn(async () => undefined),
}));
vi.mock('~/server/search-index/user-content-reindex', () => ({
  queueOwnedContentUpdate: mockQueueOwnedContent,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { OnboardingSteps } from '~/server/common/enums';
import {
  completeOnboardingHandler,
  getUsernameAvailableHandler,
  updateUserHandler,
} from '~/server/controllers/user.controller';
import { isUsernamePermitted } from '~/server/services/username-permitted';

const USER_ID = 4242;
const ctx = { user: { id: USER_ID } } as never;
const RESERVED = [
  'CivitaiModeration',
  'civitaimoderation',
  'Civ1taiModeration',
  'Civitai_Moderation',
  'CivitaiModerat\u0456on',
  'Civitai\u200bModeration',
];

const available = (username: string) =>
  getUsernameAvailableHandler({ input: { username }, ctx } as never);
const rename = (username: string) =>
  updateUserHandler({ input: { id: USER_ID, username }, ctx } as never);
const onboard = (username: string) =>
  completeOnboardingHandler({
    input: { step: OnboardingSteps.Profile, username, email: 'a@example.test' },
    ctx,
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.user.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.user.findFirst.mockResolvedValue(null);
});

describe('self-service usernames and the reserved moderation username', () => {
  it.each(RESERVED)('refuses %j everywhere a user picks a name', async (username) => {
    expect(await isUsernamePermitted(username)).toBe(false);
    expect(await available(username)).toBe(false);
    await expect(rename(username)).rejects.toThrow('Invalid username');
    await expect(onboard(username)).rejects.toThrow('Invalid username');
    expect(dbMock.dbWrite.user.update).not.toHaveBeenCalled();
  });

  it('still permits ordinary names, and names that only share a word with it', async () => {
    for (const username of ['ada', 'CivitaiModerator', 'Moderation', 'ModerationFan'])
      expect(await isUsernamePermitted(username)).toBe(true);
    expect(await available('ada')).toBe(true);
  });

  it('lets an ordinary name past the gate in rename and onboarding', async () => {
    // Each fails at its next step, which the gate lets it reach: no user row is mocked.
    await expect(rename('ada')).rejects.toThrow(`No user with id ${USER_ID}`);
    await onboard('ada').catch(() => undefined);
    expect(dbMock.dbWrite.user.findUnique).toHaveBeenCalled();
  });
});

describe('self-service usernames and the system account names', () => {
  beforeEach(async () => {
    type Lists = { default: typeof staticList };
    const real = (await vi.importActual<Lists>('~/utils/blocklist-username.json')).default;
    staticList.exact.push(...real.exact);
    staticList.partial.push(...real.partial);
  });
  afterEach(() => {
    staticList.exact.length = 0;
    staticList.partial.length = 0;
  });

  // Only the static blocklist refuses these: the admin route may create them, a person may not pick them.
  it.each(['CivitaiRadio', 'civitairadio', 'CIVITAIRADIO'])(
    'refuses %j everywhere a user picks a name',
    async (username) => {
      expect(await available(username)).toBe(false);
      await expect(rename(username)).rejects.toThrow('Invalid username');
      await expect(onboard(username)).rejects.toThrow('Invalid username');
      expect(dbMock.dbWrite.user.update).not.toHaveBeenCalled();
    }
  );
});

describe('onboarding a username -> owned content documents', () => {
  it('a changed username re-queues the owned content once', async () => {
    dbMock.dbWrite.user.findUnique.mockResolvedValueOnce({
      email: 'a@example.test',
      emailVerified: null,
      username: 'old_name',
    });

    await onboard('new_name').catch(() => undefined);

    expect(dbMock.dbWrite.user.update).toHaveBeenCalled();
    expect(mockQueueOwnedContent).toHaveBeenCalledTimes(1);
    expect(mockQueueOwnedContent).toHaveBeenCalledWith(USER_ID);
  });

  it('resending the same username does not', async () => {
    dbMock.dbWrite.user.findUnique.mockResolvedValueOnce({
      email: 'a@example.test',
      emailVerified: null,
      username: 'same_name',
    });

    await onboard('same_name').catch(() => undefined);

    expect(dbMock.dbWrite.user.update).toHaveBeenCalled();
    expect(mockQueueOwnedContent).not.toHaveBeenCalled();
  });
});
