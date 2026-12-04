import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateGrantReads } from '@civitai/db-queries/block-delegate';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import {
  checkDelegateGrantLive,
  decideDelegateMint,
  DELEGATE_TOKEN_SCOPE,
  type DelegateLiveDeps,
  type DelegateLiveRefusal,
} from '~/server/services/blocks/delegate-grant.service';
import { SYSTEM_CLIENT_OWNER_ID } from '~/server/services/blocks/runner-mint.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The grant a delegate token rides on is re-decided on every request it makes: a disconnect, a
 * declined offline grant, a suspended binding or the flag going off stops a token already minted.
 * Ids are invented.
 */

const USER = 990000601;
const CLIENT = 'dcl_live';
const APP_BLOCK = 'apb_live';
const claims = { sub: `user:${USER}`, appBlockId: APP_BLOCK, delegateClientId: CLIENT, jti: 'j' };

const liveReads = (over: Partial<DelegateGrantReads> = {}) => ({
  binding: vi.fn(async () => ({ appBlockId: APP_BLOCK, status: 'active' })),
  consent: vi.fn(async () => ({
    offlineGrantedAt: new Date('2026-12-01T00:00:00Z'),
    offlineBuzzLimit: 100,
    offlineBuzzPeriod: 'week',
  })),
  ...over,
});

type DepsOver = { flagOn?: DelegateLiveDeps['flagOn']; reads?: Partial<DelegateGrantReads> };
const deps = (over: DepsOver = {}): DelegateLiveDeps => ({
  flagOn: over.flagOn ?? (async (userId) => userId === USER),
  reads: async () => liveReads(over.reads) as never,
});

describe('checkDelegateGrantLive', () => {
  // Per test, so a row sharing its reason with an earlier one cannot pass off that row's log.
  beforeEach(() => vi.mocked(loggingMock.logToAxiom).mockClear());

  it('admits a live grant (the control every refusal below is measured against)', async () => {
    expect(await checkDelegateGrantLive(claims, deps())).toBeNull();
  });

  it.each<[string, DepsOver, DelegateLiveRefusal]>([
    ['the flag is off for the user', { flagOn: async () => false }, 'flag'],
    [
      'the binding is suspended',
      { reads: { binding: async () => ({ appBlockId: APP_BLOCK, status: 'suspended' }) } },
      'binding',
    ],
    [
      'the binding now names another app',
      { reads: { binding: async () => ({ appBlockId: 'apb_other', status: 'active' }) } },
      'binding',
    ],
    ['the binding is gone', { reads: { binding: async () => null } }, 'binding'],
    ['the user disconnected the client', { reads: { consent: async () => null } }, 'consent'],
    [
      'the user declined offline access',
      {
        reads: {
          consent: async () => ({
            offlineGrantedAt: null,
            offlineBuzzLimit: null,
            offlineBuzzPeriod: null,
          }),
        },
      },
      'consent',
    ],
    [
      'a read fails',
      { reads: { consent: () => Promise.reject(new Error('db down')) } },
      'unavailable',
    ],
    [
      'the flag cannot be read',
      { flagOn: () => Promise.reject(new Error('flipt down')) },
      'unavailable',
    ],
  ])('refuses when %s', async (_, over, refusal) => {
    expect(await checkDelegateGrantLive(claims, deps(over))).toBe(refusal);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'block-delegate-request',
        payload: expect.objectContaining({ outcome: 'refused', reason: refusal, clientId: CLIENT }),
      })
    );
  });

  it('refuses a token with no client id or an anonymous subject', async () => {
    expect(await checkDelegateGrantLive({ ...claims, delegateClientId: undefined }, deps())).toBe(
      'binding'
    );
    expect(await checkDelegateGrantLive({ ...claims, sub: 'anon' }, deps())).toBe('binding');
  });

  it('logs ids and a reason only, never anything from the request', async () => {
    await checkDelegateGrantLive(claims, deps({ reads: { consent: async () => null } }));
    const call = vi
      .mocked(loggingMock.logToAxiom)
      .mock.calls.map(([event]) => event as { name: string; payload?: Record<string, unknown> })
      .find((event) => event.name === 'block-delegate-request');
    expect(Object.keys(call?.payload ?? {}).sort()).toEqual(
      ['appBlockId', 'clientId', 'jti', 'outcome', 'reason'].sort()
    );
  });
});

describe('decideDelegateMint', () => {
  const reads = (over: Partial<DelegateGrantReads> = {}): DelegateGrantReads => ({
    client: async () => ({
      userId: SYSTEM_CLIENT_OWNER_ID,
      isConfidential: true,
      skipConsent: false,
      grants: ['authorization_code', 'refresh_token'],
      accessMode: 'open',
    }),
    binding: async () => ({ appBlockId: APP_BLOCK, status: 'active' }),
    hasRunnerBinding: async () => false,
    appBlock: async (id) => ({ id, appId: 'app_live', blockId: 'live', status: 'approved' }),
    consent: async () => ({
      offlineGrantedAt: new Date('2026-12-01T00:00:00Z'),
      offlineBuzzLimit: 100,
      offlineBuzzPeriod: 'week',
    }),
    capUsed: async () => 40,
    ...over,
  });
  const decide = (over: Partial<DelegateGrantReads> = {}, tokenScope = DELEGATE_TOKEN_SCOPE) =>
    decideDelegateMint(
      { userId: USER, clientId: CLIENT, tokenScope, now: new Date('2026-12-03T00:00:00Z') },
      reads(over)
    );

  it('grants the bound app with the headroom left in the cap', async () => {
    const d = await decide();
    expect(d).toMatchObject({ ok: true, grant: { appBlock: { id: APP_BLOCK }, headroom: 60 } });
  });

  it.each([
    ['a token with any other scope', {}, TokenScope.UserRead, 'scope'],
    [
      'a client not owned by Civitai',
      {
        client: async () => ({
          userId: 5,
          isConfidential: true,
          skipConsent: false,
          grants: ['authorization_code'],
          accessMode: 'open',
        }),
      },
      DELEGATE_TOKEN_SCOPE,
      'client',
    ],
    [
      'a device-flow client',
      {
        client: async () => ({
          userId: SYSTEM_CLIENT_OWNER_ID,
          isConfidential: true,
          skipConsent: false,
          grants: ['urn:ietf:params:oauth:grant-type:device_code'],
          accessMode: 'open',
        }),
      },
      DELEGATE_TOKEN_SCOPE,
      'client',
    ],
    [
      'an app block that is not approved',
      {
        appBlock: async () => ({
          id: APP_BLOCK,
          appId: 'app_1',
          blockId: 'blk_1',
          status: 'suspended',
        }),
      },
      DELEGATE_TOKEN_SCOPE,
      'app_block',
    ],
    [
      'no cap set',
      {
        consent: async () => ({
          offlineGrantedAt: new Date(),
          offlineBuzzLimit: null,
          offlineBuzzPeriod: null,
        }),
      },
      DELEGATE_TOKEN_SCOPE,
      'cap',
    ],
    ['a spent cap', { capUsed: async () => 100 }, DELEGATE_TOKEN_SCOPE, 'cap'],
  ] as const)('refuses %s', async (_, over, scope, refusal) => {
    expect(await decide(over as Partial<DelegateGrantReads>, scope)).toEqual({
      ok: false,
      refusal,
    });
  });
});
