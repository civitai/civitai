import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';
import type * as OrchestrationClient from '@civitai/orchestration-client';

// 🔴 Do NOT mock `~/env/server` here — see `deprecated-rewards.gate.test.ts` for why importing
// `orchestrator.router` relies on the canonical env mock.

// An OAuth app whose consent's Buzz cap is spent can still read, list and cancel its work, but
// cannot boost or unlock work that is already running: the orchestrator does not hold those spends
// to the cap. The cap holds whichever grant minted the token. Everything from the router to the
// orchestrator client is real; the boundaries are the client package, Flipt, the databases, the
// redis writeback and the orchestrator's spend snapshot over fetch.

const USER = 4242;
const TOKEN = 'civitai_app-token';

// A caller that is not sent as its own key gets a System token from the real mint, which hashes it.
vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = 'running-work-test-secret-0123456789';
});
vi.mock('~/server/redis/atomic', () => ({ hSetWithTTL: vi.fn(async () => undefined) }));

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  addWorkflowTag: vi.fn(),
  deleteWorkflow: vi.fn(),
  getWorkflow: vi.fn(async () => ({ data: { id: 'w1', steps: [] } })),
  patchWorkflow: vi.fn(),
  queryWorkflows: vi.fn(async () => ({ data: { items: [], next: undefined } })),
  removeWorkflowTag: vi.fn(),
  submitWorkflow: vi.fn(),
  updateWorkflow: vi.fn(async () => ({
    data: { id: 'w1', steps: [], cost: { fixed: { yellow: 10 } } },
    response: { ok: true, status: 200 },
  })),
  refreshBlob: vi.fn(),
  getConsumerBlobUploadUrl: vi.fn(),
  handleError: vi.fn((error) => (error as { detail?: string })?.detail ?? 'orchestrator error'),
  createCivitaiClient: vi.fn().mockReturnValue({
    getConfig: () => ({ baseUrl: 'https://orchestration.civitai.com' }),
  }),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    // Both own-key flags on: a personal key is sent as itself too, and is still never checked here.
    isFlipt: vi.fn(async (key: string) =>
      [
        actual.FLIPT_FEATURE_FLAGS.OAUTH_OFFLINE_GRANT,
        actual.FLIPT_FEATURE_FLAGS.USER_KEY_BUZZ_LIMIT_PROXY,
      ].includes(key as FliptClient.FLIPT_FEATURE_FLAGS)
    ),
  };
});
// The grant that minted the token, as the database records it.
const origin = vi.hoisted(() => ({ current: 'refresh' as string | null }));
vi.mock('~/server/db/kyselyDb', () => {
  const qb = {
    select: () => qb,
    where: () => qb,
    executeTakeFirst: async () => ({ mintOrigin: origin.current }),
  };
  return { kyselyWrite: { selectFrom: () => qb } };
});

const { updateWorkflow: clientUpdateWorkflow, getWorkflow: clientGetWorkflow } = await import(
  '@civitai/orchestration-client'
);
const { OnboardingSteps } = await import('~/server/common/enums');
const { OFFLINE_BUZZ_CAP_REACHED } = await import(
  '~/server/orchestrator/api-key-buzz-limit-refusal'
);
const { orchestratorRouter } = await import('~/server/routers/orchestrator.router');
const { TokenScope } = await import('~/shared/constants/token-scope.constants');

const LIMIT = [{ type: 'sliding', limit: 500, window: 'day', unit: 1 }];
const credentials = {
  oauth: { apiKeyId: 9, apiKeyType: 'Access', subject: { type: 'oauth', id: 'offline-app' } },
  personal: { apiKeyId: 7, apiKeyType: 'User', subject: { type: 'apiKey', id: 7 } },
};

const caller = (
  credential: keyof typeof credentials | 'session' = 'oauth',
  buzzLimit: unknown = LIMIT
) => {
  const bearer = credential !== 'session';
  const req = {
    url: '/api/trpc/orchestrator.boostWorkflow',
    headers: bearer ? { authorization: `Bearer ${TOKEN}` } : {},
    context: {
      session: { user: { id: USER, meta: {} } },
      ...(bearer ? { tokenScope: TokenScope.Full, buzzLimit, ...credentials[credential] } : {}),
    },
  };
  return orchestratorRouter.createCaller({
    user: {
      id: USER,
      isModerator: false,
      onboarding: OnboardingSteps.Buzz,
      emailVerified: new Date('2020-01-01'),
      muted: false,
      bannedAt: null,
      showNsfw: false,
    },
    req,
    res: {},
    ip: '1.2.3.4',
    features: {},
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    ...(bearer ? credentials[credential] : {}),
  } as never);
};

/** The orchestrator's spend snapshot for the app, with `remaining` Buzz left of 500. */
const snapshot = (remaining: number) =>
  Response.json({
    rules: [
      { type: 'Sliding', limit: 500, spend: 500 - remaining, remaining, window: 'Day', unit: 1 },
    ],
  });
let fetchSpy: ReturnType<typeof vi.fn>;
const answerWith = (response: () => Response) => {
  fetchSpy = vi.fn(async () => response());
  vi.stubGlobal('fetch', fetchSpy);
};
/** The bodies the orchestrator client was asked to write. */
const writes = () =>
  vi
    .mocked(clientUpdateWorkflow)
    .mock.calls.map((c) => ((c as unknown[])[0] as { body?: object }).body ?? {});
const boostWrites = () => writes().filter((body) => 'downloadPriority' in body);
const unlockWrites = () => writes().filter((body) => 'allowMatureContent' in body);
const caught = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e
  );

beforeEach(() => {
  vi.clearAllMocks();
  origin.current = 'refresh';
  envMock.set({
    ORCHESTRATOR_MODE: 'prod',
    ORCHESTRATOR_ENDPOINT: 'https://orchestration.test',
    ORCHESTRATOR_ACCESS_TOKEN: 't',
  });
  redisMock.redis.packed.get.mockResolvedValue({
    data: { muted: false, banned: false, exists: true },
    cachedAt: Date.now(),
  } as never);
  dbMock.dbWrite.user.findUnique.mockResolvedValue({
    muted: false,
    bannedAt: null,
    deletedAt: null,
    meta: {},
  } as never);
  dbMock.dbWrite.apiKey.create.mockResolvedValue({} as never);
  dbMock.dbWrite.apiKey.deleteMany.mockResolvedValue({ count: 0 } as never);
  redisMock.sysRedis.hGet.mockResolvedValue(null as never);
});
afterEach(() => vi.unstubAllGlobals());

const boost = (c = caller(), expectedCost = 10) =>
  c.boostWorkflow({ workflowId: 'w1', expectedCost });
const unlock = (c = caller()) => c.updateWorkflow({ workflowId: 'w1', allowMatureContent: true });

describe('an offline app whose cap is spent', () => {
  beforeEach(() => answerWith(() => snapshot(0)));

  it('cannot boost work already running', async () => {
    expect(await caught(boost())).toMatchObject({
      code: 'FORBIDDEN',
      message: OFFLINE_BUZZ_CAP_REACHED,
    });
    expect(boostWrites()).toEqual([]);
  });

  it('cannot unlock work already running', async () => {
    expect(await caught(unlock())).toMatchObject({
      code: 'FORBIDDEN',
      message: OFFLINE_BUZZ_CAP_REACHED,
    });
    expect(unlockWrites()).toEqual([]);
  });

  it('can still read, list and cancel its work, without reading the spend', async () => {
    const c = caller();
    await c.getWorkflow({ workflowId: 'w1' });
    await c.queryWorkflowsByTags({ tags: [] } as never);
    await c.cancelWorkflow({ workflowId: 'w1' });
    expect(clientGetWorkflow).toHaveBeenCalled();
    expect(writes()).toEqual([{ status: 'canceled' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe.each(['auth_code', 'device_code', 'app_token', 'client_credentials', null])(
  'an app whose cap is spent, on a token minted as %s',
  (minted) => {
    beforeEach(() => {
      origin.current = minted;
      answerWith(() => snapshot(0));
    });

    it('cannot boost work already running', async () => {
      expect(await caught(boost())).toMatchObject({
        code: 'FORBIDDEN',
        message: OFFLINE_BUZZ_CAP_REACHED,
      });
      expect(boostWrites()).toEqual([]);
    });

    it('cannot unlock work already running', async () => {
      expect(await caught(unlock())).toMatchObject({
        code: 'FORBIDDEN',
        message: OFFLINE_BUZZ_CAP_REACHED,
      });
      expect(unlockWrites()).toEqual([]);
    });
  }
);

describe('an offline app with Buzz left under its cap', () => {
  beforeEach(() => answerWith(() => snapshot(120)));

  it('can boost', async () => {
    await caught(boost());
    expect(boostWrites().length).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('can unlock', async () => {
    await caught(unlock());
    // The unlock goes on to the orchestrator: it reads the workflow it would release.
    expect(clientGetWorkflow).toHaveBeenCalled();
  });
});

describe('an offline app with 50 Buzz left under its cap', () => {
  beforeEach(() => answerWith(() => snapshot(50)));

  it('cannot boost for more than it has left', async () => {
    expect(await caught(boost(caller(), 300))).toMatchObject({
      code: 'FORBIDDEN',
      message: OFFLINE_BUZZ_CAP_REACHED,
    });
    expect(boostWrites()).toEqual([]);
  });

  it('can boost for less than it has left', async () => {
    await caught(boost(caller(), 40));
    expect(boostWrites().length).toBeGreaterThan(0);
  });
});

it('an offline app cannot boost when its spend cannot be read', async () => {
  answerWith(() => new Response('upstream error', { status: 500 }));
  expect(await caught(boost())).toMatchObject({ code: 'FORBIDDEN' });
  expect(boostWrites()).toEqual([]);
});

it('a personal key with a spent limit still boosts, reading no spend', async () => {
  answerWith(() => snapshot(0));
  await caught(boost(caller('personal')));
  expect(boostWrites().length).toBeGreaterThan(0);
  expect(fetchSpy).not.toHaveBeenCalled();
});

// Callers the cap does not apply to boost as before, on a System token, without reading any spend.
describe.each([
  ['an OAuth token with no cap, minted as auth_code', () => caller('oauth', null)],
  ['a cookie session', () => caller('session')],
])('%s', (_, make) => {
  beforeEach(() => {
    origin.current = 'auth_code';
    answerWith(() => snapshot(0));
  });

  it('boosts work already running', async () => {
    await caught(boost(make()));
    expect(boostWrites().length).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.apiKey.create).toHaveBeenCalledTimes(1);
  });
});

// The generator's Cancel greys its button on success. A cancel the orchestrator refused used to
// resolve as success, so the job ran on and was charged with no error shown.
describe('a cancel the orchestrator refuses', () => {
  beforeEach(() => answerWith(() => snapshot(500)));

  it('fails the mutation instead of reporting success', async () => {
    vi.mocked(clientUpdateWorkflow).mockResolvedValueOnce({
      error: { detail: 'workflow cannot be canceled' },
      response: { ok: false, status: 409 },
    } as never);
    expect(await caught(caller('session').cancelWorkflow({ workflowId: 'w1' }))).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This job can no longer be cancelled.',
    });
  });

  // Deliberate: only 400/409 say "no longer". An auth or rate-limit refusal must not tell the
  // user to give up on cancelling a paid job that a retry could stop.
  it('asks for a retry when the refusal is not about the job', async () => {
    vi.mocked(clientUpdateWorkflow).mockResolvedValueOnce({
      error: { detail: 'too many requests' },
      response: { ok: false, status: 429 },
    } as never);
    expect(await caught(caller('session').cancelWorkflow({ workflowId: 'w1' }))).toMatchObject({
      message: 'Could not cancel this job. Please try again.',
    });
  });
});
