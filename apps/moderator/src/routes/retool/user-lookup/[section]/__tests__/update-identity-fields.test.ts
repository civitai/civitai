import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropUnchangedFields, type IdentityFields } from '../../identity-edit';

vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));

const updateUserIdentity = vi.hoisted(() => vi.fn(async () => ({ ok: true as const })));
vi.mock('$lib/server/user-actions.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/server/user-actions.service')>()),
  updateUserIdentity,
}));

const { actions } = await import('../+page.server');

const TARGET = 990100035;
const MODERATOR = 990000007;

/** Posts the form as the panel does: every input, minus the ones left as they were. */
const save = (before: IdentityFields, edits: Partial<IdentityFields>) => {
  const formData = new FormData();
  formData.set('userId', String(TARGET));
  for (const [field, value] of Object.entries({ ...before, ...edits })) formData.set(field, value);
  dropUnchangedFields(formData, before);
  return actions.updateIdentity({
    request: { formData: async () => formData },
    locals: { user: { id: MODERATOR }, grants: { 'user.identity.edit': true } },
  } as unknown as Parameters<(typeof actions)['updateIdentity']>[0]);
};

const account = { username: 'someone', email: 'someone@example.test', name: 'Some One' };

beforeEach(() => vi.clearAllMocks());

describe('identity form', () => {
  it('sends only the field that was edited', async () => {
    expect(await save(account, { name: 'Renamed' })).toMatchObject({ success: true });
    expect(updateUserIdentity).toHaveBeenCalledWith({
      userId: TARGET,
      username: undefined,
      email: undefined,
      name: 'Renamed',
      moderatorId: MODERATOR,
    });
  });

  it('refuses an email that was emptied', async () => {
    expect(await save(account, { email: '' })).toMatchObject({ status: 400 });
    expect(updateUserIdentity).not.toHaveBeenCalled();
  });
});
