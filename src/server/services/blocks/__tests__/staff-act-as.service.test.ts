import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/setup';
import { TRPCError } from '@trpc/server';
import { dbMock, redisMock } from '~/__tests__/mocks';
import { setEnv } from '~/__tests__/mocks/env.mock';

const { brake } = vi.hoisted(() => ({
  brake: vi.fn<(...args: unknown[]) => Promise<boolean | null>>(async () => true),
}));
vi.mock('~/server/flipt/client', async (orig) => ({
  ...(await orig<object>()),
  readFliptBoolean: brake,
}));

import {
  admitStaffActAsGrant,
  grantStaffActAs,
  impersonatedMintScopes,
  isStaffActAsStillAllowed,
  resolveStaffActAs,
  staffActAsGrantKey,
} from '../staff-act-as.service';

const MOD = 5;
const STAFF = 900;
const OTHER_STAFF = 901;
const OTHER_MOD = 6;
const REAL_USER = 4242;
const APP = 'apb_staff';
const NOW = Date.now();
const SUBJECT = { impersonatedBy: MOD, userId: STAFF, impExp: NOW + 30 * 60_000, impId: 'imp-1' };
const session = (over: Record<string, unknown> = {}) => ({
  impersonatedBy: MOD,
  impExp: SUBJECT.impExp,
  impId: 'imp-1',
  user: { id: STAFF },
  ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  scopes: ['ai:write:budgeted', 'apps:storage:write'],
  buzzBudgetPerDay: 500,
  ...over,
});

let store: Map<string, string>;
let owner: number;

beforeEach(() => {
  vi.clearAllMocks();
  setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [STAFF] });
  brake.mockReset();
  brake.mockResolvedValue(true);
  store = new Map();
  redisMock.redis.get.mockImplementation((async (k: string) => store.get(k) ?? null) as never);
  redisMock.redis.set.mockImplementation((async (k: string, v: string) => {
    store.set(k, v);
    return 'OK';
  }) as never);
  owner = STAFF;
  dbMock.dbWrite.appBlock.findUnique.mockImplementation((async () => ({
    app: { userId: owner },
  })) as never);
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
});

const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (err: unknown) => err
  );
  expect(e).toBeInstanceOf(TRPCError);
  return (e as TRPCError).code;
};

describe('isStaffActAsStillAllowed (re-read when first-party auto-ship decides)', () => {
  it('is true only for an allowlisted pair with the brake on', async () => {
    expect(await isStaffActAsStillAllowed(MOD, STAFF)).toBe(true);
  });
  it('is false once the brake is off', async () => {
    brake.mockResolvedValue(false);
    expect(await isStaffActAsStillAllowed(MOD, STAFF)).toBe(false);
  });
  it('is false once the moderator or the account leaves the allowlist', async () => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [] });
    expect(await isStaffActAsStillAllowed(MOD, STAFF)).toBe(false);
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [] });
    expect(await isStaffActAsStillAllowed(MOD, STAFF)).toBe(false);
  });
  it('is null, never true, when the brake read throws', async () => {
    brake.mockRejectedValue(new Error('flipt down'));
    expect(await isStaffActAsStillAllowed(MOD, STAFF)).toBeNull();
  });
});

describe('admitStaffActAsGrant', () => {
  it('admits an allowlisted pair with the brake on (control)', async () => {
    const admitted = await admitStaffActAsGrant(session(), input(), 'refused');
    expect(admitted).toMatchObject({ ...SUBJECT, budget: 500 });
  });

  it.each([
    ['a moderator not on the list', () => session({ impersonatedBy: OTHER_MOD })],
    ['an account not on the list', () => session({ user: { id: REAL_USER } })],
    ['an impersonation that is over', () => session({ impExp: NOW - 1 })],
    ['a session without its start id', () => session({ impId: undefined })],
  ])('refuses %s', async (_n, s) => {
    expect(await refusal(admitStaffActAsGrant(s(), input(), 'refused'))).toBe('FORBIDDEN');
  });

  it('refuses with the brake off or unreadable', async () => {
    brake.mockResolvedValue(false);
    expect(await refusal(admitStaffActAsGrant(session(), input(), 'r'))).toBe('FORBIDDEN');
    brake.mockResolvedValue(null);
    expect(await refusal(admitStaffActAsGrant(session(), input(), 'r'))).toBe('FORBIDDEN');
  });

  it('refuses a scope off the staff list, even one the manifest is approved for', async () => {
    for (const scope of ['social:tip:self', 'goods:purchase:self', 'apps:storage:shared:write']) {
      expect(await refusal(admitStaffActAsGrant(session(), input({ scopes: [scope] }), 'r'))).toBe(
        'FORBIDDEN'
      );
    }
  });

  it('refuses a grant on another app', async () => {
    expect(await refusal(admitStaffActAsGrant(session(), input({ from: 'x' }), 'r'))).toBe(
      'FORBIDDEN'
    );
    expect(await refusal(admitStaffActAsGrant(session(), input({ storageImports: [] }), 'r'))).toBe(
      'FORBIDDEN'
    );
  });

  it.each([null, undefined, 0, 2501])('refuses a budget of %s with a 400', async (budget) => {
    expect(
      await refusal(admitStaffActAsGrant(session(), input({ buzzBudgetPerDay: budget }), 'r'))
    ).toBe('BAD_REQUEST');
  });

  it('admits a budget of exactly 2500', async () => {
    const admitted = await admitStaffActAsGrant(session(), input({ buzzBudgetPerDay: 2500 }), 'r');
    expect(admitted.budget).toBe(2500);
  });
});

describe('grantStaffActAs', () => {
  const admitted = { ...SUBJECT, budget: 500 };

  it('writes the audit row, then the grant for this impersonation only, and nothing else', async () => {
    await grantStaffActAs(admitted, APP, ['ai:write:budgeted']);
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    const [key, , opts] = redisMock.redis.set.mock.calls[0] as unknown as [string, string, any];
    expect(key).toBe(staffActAsGrantKey(SUBJECT, APP));
    expect(opts.EX).toBeGreaterThan(0);
    expect(opts.EX).toBeLessThanOrEqual(30 * 60);
    expect(dbMock.dbWrite.appUserScopeGrant.upsert).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.oauthConsent.upsert).not.toHaveBeenCalled();
    expect(await resolveStaffActAs(SUBJECT, APP)).toEqual({
      scopes: ['ai:write:budgeted'],
      budget: 500,
    });
  });

  it('an audit that lands no row refuses before the grant is stored', async () => {
    dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);
    expect(await refusal(grantStaffActAs(admitted, APP, ['ai:write:budgeted']))).toBe(
      'SERVICE_UNAVAILABLE'
    );
    expect(redisMock.redis.set).not.toHaveBeenCalled();
  });

  it('refuses an app a staff account does not own', async () => {
    owner = REAL_USER;
    expect(await refusal(grantStaffActAs(admitted, APP, ['ai:write:budgeted']))).toBe('FORBIDDEN');
    expect(redisMock.redis.set).not.toHaveBeenCalled();
  });

  it("refuses an app another staff account owns: only the viewed account's own apps", async () => {
    setEnv({ STAFF_ACT_AS_ACCOUNTS: [STAFF, OTHER_STAFF] });
    owner = OTHER_STAFF;
    expect(await refusal(grantStaffActAs(admitted, APP, ['ai:write:budgeted']))).toBe('FORBIDDEN');
    expect(redisMock.redis.set).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('resolveStaffActAs', () => {
  beforeEach(async () => {
    await grantStaffActAs({ ...SUBJECT, budget: 500 }, APP, ['ai:write:budgeted']);
  });

  it('a new impersonation of the same account finds no grant', async () => {
    expect(await resolveStaffActAs({ ...SUBJECT, impId: 'imp-2' }, APP)).toBeNull();
    expect(await resolveStaffActAs({ ...SUBJECT, impExp: SUBJECT.impExp + 1 }, APP)).toBeNull();
  });

  it('a mint for an app another staff account owns finds no grant', async () => {
    setEnv({ STAFF_ACT_AS_ACCOUNTS: [STAFF, OTHER_STAFF] });
    owner = OTHER_STAFF;
    expect(await resolveStaffActAs(SUBJECT, APP)).toBeNull();
  });

  it('a pair that leaves the allowlist loses the grant', async () => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [] });
    expect(await resolveStaffActAs(SUBJECT, APP)).toBeNull();
  });

  it('a stored scope off the staff list is dropped on read', async () => {
    store.set(
      staffActAsGrantKey(SUBJECT, APP),
      JSON.stringify({ scopes: ['ai:write:budgeted', 'social:tip:self'], budget: 500 })
    );
    expect(await resolveStaffActAs(SUBJECT, APP)).toEqual({
      scopes: ['ai:write:budgeted'],
      budget: 500,
    });
  });

  it('an unreadable cache is no grant', async () => {
    redisMock.redis.get.mockRejectedValue(new Error('down'));
    expect(await resolveStaffActAs(SUBJECT, APP)).toBeNull();
  });
});

describe('impersonatedMintScopes', () => {
  const asked = ['user:read:self', 'ai:write:budgeted', 'apps:storage:write', 'social:tip:self'];

  it('keeps only the read set without a staff grant', () => {
    expect(impersonatedMintScopes(asked, null)).toEqual(['user:read:self']);
  });

  it('adds granted staff scopes and never a scope off the staff list', () => {
    const staff = { scopes: ['ai:write:budgeted', 'social:tip:self'], budget: 1 };
    expect(impersonatedMintScopes(asked, staff)).toEqual(['user:read:self', 'ai:write:budgeted']);
  });
});
