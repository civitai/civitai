import type { NextApiRequest, NextApiResponse } from 'next';
import promClient from 'prom-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type * as GenerationService from '~/server/services/generation/generation.service';
import type { GateRule } from '~/shared/generation/gates';

const gate = (availableTo: GateRule['availableTo']): GateRule => ({
  id: 'gate',
  name: '',
  availableTo,
  presentation: 'hidden',
  message: null,
  baseModels: [],
  workflows: [],
  modelVersionIds: [555],
});

/** Bearer lookups are stubbed to fixed sessions. */

const h = vi.hoisted(() => ({
  bearerSession: vi.fn(),
  canGenerate: { value: true },
  // The stored gate rules, and whether they were readable.
  rules: { value: [] as GateRule[] },
  rulesKnown: { value: true },
  resolveCanGenerate: vi.fn(),
  hubSession: { value: null as unknown },
}));

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: h.bearerSession }));
vi.mock('~/server/auth/session-client', () => ({
  getHubSession: vi.fn(async () => h.hubSession.value),
  maybeRollHubCookie: vi.fn(async () => undefined),
  sessionClient: { getSessionUserById: vi.fn(async () => null) },
}));
vi.mock('~/server/services/generation/generation.service', async (importOriginal) => ({
  getGateRuleState: vi.fn(async () =>
    h.rulesKnown.value ? { known: true, value: h.rules.value } : { known: false }
  ),
  getGateSubjects: vi.fn(
    async () => new Map([[VERSION_ID, [{ id: VERSION_ID, baseModel: baseRow.baseModel }]]])
  ),
  // The real matcher, so the rule semantics (audience, kill switch) run in the handler path.
  gatedVersionIds: (await importOriginal<typeof GenerationService>()).gatedVersionIds,
  resolveCanGenerateForVersions: h.resolveCanGenerate,
  getShouldChargeForResources: vi.fn(async () => ({ 77: false })),
}));
vi.mock('~/server/services/model.service', () => ({ getFeaturedModels: vi.fn(async () => []) }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFliptVariant: vi.fn(async () => null),
  isFlipt: vi.fn(async () => false),
}));

const VERSION_ID = 555;
const OWNER_ID = 4242;
const MOD_ID = 9;
const OTHER_ID = 7001;
const SERVICE_TOKEN = 'test-service-token-0123456789abcdef';
const URL = `/api/v1/model-versions/mini/${VERSION_ID}`;

const baseRow = {
  id: VERSION_ID,
  versionName: 'v1',
  availability: 'Public',
  publishedAt: new Date('2024-01-01T00:00:00Z'),
  modelId: 77,
  modelName: 'Test Model',
  nsfwLevel: 1,
  baseModel: 'SD 1.5',
  status: 'Published',
  modelStatus: 'Published',
  modelMode: null as string | null,
  modelAvailability: 'Public',
  type: 'LORA',
  requireAuth: false,
  checkPermission: false,
  covered: true,
  isPromoted: false,
  generationAlias: null,
  minor: false,
  sfwOnly: false,
  usageControl: 'Download',
  modelUserId: OWNER_ID,
  poi: false,
  licensingFee: null,
  licensingFeeType: null,
  licensingFeeSettlementCurrency: null,
  isLicensingRoot: false,
  licensingSourceVersionId: null,
  sourceLicensingFeeRecipientUserId: null,
  sourceModelType: null,
  sourceBaseModel: null,
  sourceLicensingFee: null,
  sourceLicensingFeeType: null,
  sourceLicensingFeeSettlementCurrency: null,
  versionFlags: 0,
  userFlags: 0,
  ownerDeletedAt: null as Date | null,
  ownerBannedAt: null as Date | null,
  modelDeletedAt: null as Date | null,
};
type Row = typeof baseRow;

const FILE = {
  id: 404,
  type: 'Model',
  visibility: 'Public',
  url: 'https://example.invalid/d.safetensors',
  metadata: { format: 'SafeTensor' },
  sizeKB: 131_072,
  name: 'model.safetensors',
  hashes: { SHA256: 'D'.repeat(64) },
  replacedAt: null,
  pickleScanResult: 'Success',
  virusScanResult: 'Success',
};

const handler = (await import('~/pages/api/v1/model-versions/mini/[id]')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse
) => Promise<void>;

const sessionFor = (
  userId: number,
  isModerator: boolean,
  { tokenScope = TokenScope.Full, oauth = false }: { tokenScope?: bigint; oauth?: boolean } = {}
) => ({
  user: { id: userId, username: 'someone', bannedAt: null, isModerator },
  apiKeyId: 11,
  apiKeyType: oauth ? 'Access' : 'User',
  subject: oauth ? { type: 'oauth', id: 'client-abc' } : { type: 'apiKey', id: 11 },
  tokenScope,
  buzzLimit: null,
});

const KEYS: Record<string, ReturnType<typeof sessionFor>> = {
  'mod-key': sessionFor(MOD_ID, true),
  'mod-narrow-key': sessionFor(MOD_ID, true, { tokenScope: TokenScope.ModelsRead }),
  'mod-oauth': sessionFor(MOD_ID, true, { oauth: true }),
  'mod-oauth-user-type': { ...sessionFor(MOD_ID, true, { oauth: true }), apiKeyType: 'User' },
  'owner-key': sessionFor(OWNER_ID, false),
  'other-key': sessionFor(OTHER_ID, false),
};

type Served = { status: number; body?: Record<string, unknown>; headers: Record<string, string> };

async function call(
  authorization?: string,
  row: Partial<Row> = {},
  queryToken?: string
): Promise<Served> {
  dbMock.dbWrite.$queryRaw.mockReset();
  dbMock.dbWrite.$queryRaw
    .mockResolvedValueOnce([{ ...baseRow, ...row }])
    .mockResolvedValueOnce([structuredClone(FILE)]);
  const headers: Record<string, string> = {};
  const req = {
    method: 'GET',
    url: queryToken ? `${URL}?token=${queryToken}` : URL,
    query: { id: String(VERSION_ID), ...(queryToken ? { token: queryToken } : {}) },
    headers: { host: 'civitai.com', ...(authorization ? { authorization } : {}) },
    cookies: {},
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as NextApiRequest;
  let status = 200;
  let body: Record<string, unknown> | undefined;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: Record<string, unknown>) {
      body = value;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => headers[name.toLowerCase()],
    end: () => res,
  } as unknown as NextApiResponse;
  await handler(req, res);
  return { status, body, headers };
}

/** A shared cache keyed by URL alone that stores anything not marked private or no-store. */
function sharedCache() {
  const store = new Map<string, Served>();
  return async (authorization?: string): Promise<Served & { hit: boolean }> => {
    const cached = store.get(URL);
    if (cached) return { ...structuredClone(cached), hit: true };
    const served = await call(authorization);
    if (!/\b(private|no-store)\b/.test(served.headers['cache-control'] ?? ''))
      store.set(URL, structuredClone(served));
    return { ...served, hit: false };
  };
}

const MODERATION_DEFAULT = {
  versionStatus: 'Published',
  modelStatus: 'Published',
  modelMode: null as string | null,
  deleted: false,
  takenDown: false,
  unpublishedViolation: false,
  versionAvailability: 'Public',
  modelAvailability: 'Public',
  poi: false,
  ownerDeleted: false,
  ownerBanned: false,
};

beforeEach(() => {
  loggingMock.logToAxiom.mockClear();
  h.hubSession.value = null;
  h.canGenerate.value = true;
  h.rules.value = [];
  h.rulesKnown.value = true;
  h.resolveCanGenerate.mockImplementation(
    async () => new Map([[VERSION_ID, { canGenerate: h.canGenerate.value }]])
  );
  h.bearerSession.mockReset();
  h.bearerSession.mockImplementation(async (token: string) => KEYS[token] ?? null);
  setEnv({ ORCHESTRATOR_SERVICE_TOKEN: SERVICE_TOKEN });
});

describe('mini/[id] moderation block: who gets it', () => {
  it('gives a moderator the block, private and unstored, with an absolute X-Expires an hour out', async () => {
    const before = Date.now();
    const { status, body, headers } = await call('Bearer mod-key');
    expect(status).toBe(200);
    expect(body?.moderation).toEqual(MODERATION_DEFAULT);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-expires']).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const expires = Date.parse(headers['x-expires']);
    expect(expires - before).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(expires - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it.each([
    ['signed out', undefined],
    ['a signed-in non-moderator', 'Bearer other-key'],
    ['the owner', 'Bearer owner-key'],
    ['the orchestrator service token, which resolves to no session', `Bearer ${SERVICE_TOKEN}`],
    ['a key the session layer does not know', 'Bearer not-a-key'],
    ['a moderator by an OAuth token', 'Bearer mod-oauth'],
    ['a moderator by an OAuth subject on a User-type key', 'Bearer mod-oauth-user-type'],
    // Moderator rights through a bearer credential need a full-scope personal key.
    ['a moderator by a narrow-scope personal key', 'Bearer mod-narrow-key'],
  ])('gives %s no block and no X-Expires', async (_, authorization) => {
    const { status, body, headers } = await call(authorization);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('moderation');
    expect(headers).not.toHaveProperty('x-expires');
    expect(body?.canGenerate).toBe(true);
  });
});

describe('mini/[id] moderation block: moderator credentials', () => {
  it.each([
    ['a full-scope personal key', 'Bearer mod-key'],
    ['a browser session', undefined],
  ])('gives a moderator by %s the block, private and unstored', async (_, authorization) => {
    if (!authorization) h.hubSession.value = { user: KEYS['mod-key'].user };
    const { body, headers } = await call(authorization);
    expect(body?.moderation).toEqual(MODERATION_DEFAULT);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers).toHaveProperty('x-expires');
  });

  it('answers a moderator by an OAuth token as any credentialed non-moderator', async () => {
    const row = { modelMode: 'TakenDown' };
    const limited = await call('Bearer mod-oauth', row);
    const other = await call('Bearer other-key', row);
    expect(limited.body).not.toHaveProperty('moderation');
    expect(limited.body?.canGenerate).toBe(false);
    expect(limited.headers['cache-control']).toBe(other.headers['cache-control']);
    expect(limited.headers['cache-control']).not.toBe('private, no-store');
  });

  it('reads a moderator who is also the placeholder owner as a moderator, and still refuses', async () => {
    KEYS['owner-mod-key'] = sessionFor(OWNER_ID, true, { tokenScope: TokenScope.Full });
    const { body } = await call('Bearer owner-mod-key', { modelDeletedAt: new Date() });
    expect(body?.moderation).toMatchObject({ deleted: true });
    expect(body?.canGenerate).toBe(false);
  });

  it('reads that moderator by a narrow-scope key as the owner: no block, and still refuses', async () => {
    KEYS['owner-mod-key'] = sessionFor(OWNER_ID, true, { tokenScope: TokenScope.ModelsRead });
    const { body } = await call('Bearer owner-mod-key', { modelDeletedAt: new Date() });
    expect(body).not.toHaveProperty('moderation');
    expect(body?.canGenerate).toBe(false);
  });

  it('gives a full-scope moderator key passed as ?token= no block', async () => {
    const { body } = await call(undefined, {}, 'mod-key');
    expect(body).not.toHaveProperty('moderation');
  });
});

describe('mini/[id] deleted model with Published versions', () => {
  const at = new Date('2026-01-01T00:00:00Z');
  // `hidden`: the version status rule from #10174 hides it (status Deleted), so it is an unknown id to
  // anyone but its owner, a moderator and the orchestrator.
  it.each<[string, Partial<Row>, { hidden: boolean }]>([
    ['status Deleted', { modelStatus: 'Deleted' }, { hidden: true }],
    ['only deletedAt set', { modelDeletedAt: at }, { hidden: false }],
    [
      'status Deleted and deletedAt set',
      { modelStatus: 'Deleted', modelDeletedAt: at },
      { hidden: true },
    ],
  ])('refuses generation to every caller when the model has %s', async (_, row, { hidden }) => {
    for (const authorization of [undefined, 'Bearer other-key']) {
      const { status, body } = await call(authorization, row);
      if (hidden)
        expect({ status, body }).toEqual({ status: 404, body: { error: 'Model not found' } });
      else expect([status, body?.canGenerate]).toEqual([200, false]);
    }
    for (const authorization of ['Bearer owner-key', `Bearer ${SERVICE_TOKEN}`]) {
      const { status, body } = await call(authorization, row);
      expect(status).toBe(200);
      expect(body?.canGenerate).toBe(false);
    }
    const mod = await call('Bearer mod-key', row);
    expect(mod.body?.canGenerate).toBe(false);
    expect(mod.body?.moderation).toMatchObject({ versionStatus: 'Published', deleted: true });
  });
});

describe('mini/[id] moderation block: state flags', () => {
  const deletedAt = new Date('2026-01-01T00:00:00Z');
  it.each<[string, Partial<Row>, Partial<typeof MODERATION_DEFAULT>]>([
    [
      'a deleted model',
      { modelStatus: 'Deleted', status: 'Deleted' },
      { modelStatus: 'Deleted', versionStatus: 'Deleted', deleted: true },
    ],
    [
      'a Draft version of a deleted model',
      { modelStatus: 'Deleted', status: 'Draft' },
      { modelStatus: 'Deleted', versionStatus: 'Draft', deleted: true },
    ],
    [
      'a Training version of a deleted model',
      { modelStatus: 'Deleted', status: 'Training' },
      { modelStatus: 'Deleted', versionStatus: 'Training', deleted: true },
    ],
    ['a taken-down model', { modelMode: 'TakenDown' }, { modelMode: 'TakenDown', takenDown: true }],
    [
      'a version unpublished for a violation',
      { status: 'UnpublishedViolation' },
      { versionStatus: 'UnpublishedViolation', unpublishedViolation: true },
    ],
    [
      'a model unpublished for a violation',
      { modelStatus: 'UnpublishedViolation' },
      { modelStatus: 'UnpublishedViolation', unpublishedViolation: true },
    ],
    ['a PoI model', { poi: true }, { poi: true }],
    ['an owner who deleted their account', { ownerDeletedAt: deletedAt }, { ownerDeleted: true }],
  ])('reports %s and refuses generation to every caller', async (_, row, flags) => {
    const mod = await call('Bearer mod-key', row);
    expect(mod.body?.moderation).toEqual({ ...MODERATION_DEFAULT, ...flags });
    expect(mod.body?.canGenerate).toBe(false);

    const owner = await call('Bearer owner-key', row);
    expect(owner.status).toBe(200);
    expect(owner.body).not.toHaveProperty('moderation');
    expect(owner.body?.canGenerate).toBe(false);
  });

  it('reports a banned owner without refusing generation', async () => {
    const { body } = await call('Bearer mod-key', { ownerBannedAt: deletedAt });
    expect(body?.moderation).toEqual({ ...MODERATION_DEFAULT, ownerBanned: true });
    expect(body?.canGenerate).toBe(true);
  });

  it('reports an archived model without changing generation', async () => {
    const { body } = await call('Bearer mod-key', { modelMode: 'Archived' });
    expect(body?.moderation).toEqual({ ...MODERATION_DEFAULT, modelMode: 'Archived' });
    expect(body?.canGenerate).toBe(true);
  });

  it('never turns a refused generation on', async () => {
    h.canGenerate.value = false;
    const { body } = await call('Bearer mod-key');
    expect(body?.moderation).toEqual(MODERATION_DEFAULT);
    expect(body?.canGenerate).toBe(false);
  });
});

describe('mini/[id] moderation block through a URL-keyed shared cache', () => {
  it('stores the signed-out response, so the cache can serve a body to the next caller', async () => {
    const get = sharedCache();
    const first = await get();
    expect(first.headers['cache-control']).toMatch(/^public, s-maxage=\d+/);
    expect((await get()).hit).toBe(true);
  });

  it('moderator by key first: the signed-out caller gets no block', async () => {
    const get = sharedCache();
    expect((await get('Bearer mod-key')).body?.moderation).toEqual(MODERATION_DEFAULT);
    const anon = await get();
    expect(anon.hit).toBe(false);
    expect(anon.body).not.toHaveProperty('moderation');
  });

  it('moderator by a session the wrapper reads as signed out: the next caller gets no block', async () => {
    h.hubSession.value = { user: KEYS['mod-key'].user };
    const get = sharedCache();
    expect((await get()).body?.moderation).toEqual(MODERATION_DEFAULT);
    h.hubSession.value = null;
    const anon = await get();
    expect(anon.hit).toBe(false);
    expect(anon.body).not.toHaveProperty('moderation');
  });
});

describe('mini/[id] moderation caller counter', () => {
  const METRIC = 'civitai_mini_moderation_caller_total';
  const counted = async () =>
    ((await promClient.register.getSingleMetric(METRIC)?.get())?.values ?? [])
      .filter((v) => v.value > 0)
      .map((v) => ({ labels: v.labels, value: v.value }));
  const callerEvents = () =>
    (loggingMock.logToAxiom.mock.calls as unknown as [Record<string, unknown>][])
      .map(([entry]) => entry)
      .filter((entry) => entry?.name === 'mini-moderation-caller');

  beforeEach(() => {
    promClient.register.getSingleMetric(METRIC)?.reset();
  });

  it.each([
    [
      'a moderator key, which received the block',
      'Bearer mod-key',
      { resolved_as: 'api-key', principal: 'moderator', moderation_included: 'true' },
    ],
    [
      'the orchestrator service token',
      `Bearer ${SERVICE_TOKEN}`,
      {
        resolved_as: 'orchestrator',
        principal: 'orchestrator-token',
        moderation_included: 'false',
      },
    ],
    [
      "the owner's key",
      'Bearer owner-key',
      { resolved_as: 'api-key', principal: 'owner', moderation_included: 'false' },
    ],
    [
      "another user's key",
      'Bearer other-key',
      { resolved_as: 'api-key', principal: 'other', moderation_included: 'false' },
    ],
    [
      'a bearer that resolves to no one',
      'Bearer not-a-key',
      { resolved_as: 'unrecognized', principal: 'other', moderation_included: 'false' },
    ],
  ])('counts %s once, and sends no log event', async (_label, authorization, labels) => {
    const served = await call(authorization);
    expect(served.status).toBe(200);
    expect(await counted()).toEqual([{ labels, value: 1 }]);
    expect(callerEvents()).toEqual([]);
    expect(loggingMock.logToAxiom).not.toHaveBeenCalled();
  });

  it('counts a moderator by browser session, which received the block', async () => {
    h.hubSession.value = { user: KEYS['mod-key'].user };
    await call();
    expect(await counted()).toEqual([
      {
        labels: { resolved_as: 'session', principal: 'moderator', moderation_included: 'true' },
        value: 1,
      },
    ]);
    expect(loggingMock.logToAxiom).not.toHaveBeenCalled();
  });

  it('counts each call: three orchestrator calls are one series at 3, with no log event', async () => {
    for (let i = 0; i < 3; i++) await call(`Bearer ${SERVICE_TOKEN}`);
    expect(await counted()).toEqual([
      {
        labels: {
          resolved_as: 'orchestrator',
          principal: 'orchestrator-token',
          moderation_included: 'false',
        },
        value: 3,
      },
    ]);
    expect(loggingMock.logToAxiom).not.toHaveBeenCalled();
  });

  it('counts nothing for a request with no credential', async () => {
    await call();
    expect(await counted()).toEqual([]);
    expect(loggingMock.logToAxiom).not.toHaveBeenCalled();
  });
});

describe('mini/[id] generation gate rules', () => {
  it.each([
    ['signed out', undefined],
    ['a moderator', 'Bearer mod-key'],
  ])(
    'asks %s for a permission check on a gated version, without the gate in canGenerate',
    async (_, authorization) => {
      h.rules.value = [gate('members')];
      const { body } = await call(authorization, {
        checkPermission: false,
        earlyAccessEndsAt: new Date('2099-01-01T00:00:00Z'),
        freeTrialLimit: 5,
      } as unknown as Partial<Row>);
      expect(body?.checkPermission).toBe(true);
      expect(body?.canGenerate).toBe(true);
      // A gate is not early access: no trial and no early-access end ride along.
      expect(body?.earlyAccessEndsAt).toBeUndefined();
      expect(body?.freeTrialLimit).toBeUndefined();
      expect(h.resolveCanGenerate.mock.calls.at(-1)?.[1]).toMatchObject({ ignoreGateRules: true });
    }
  );

  it('refuses outright under a kill switch, so no trial can stand in for permission', async () => {
    h.rules.value = [gate('nobody')];
    const { body } = await call('Bearer mod-key');
    expect(body?.canGenerate).toBe(false);
  });

  it.each(['moderators', 'testers', 'members'] as const)(
    'leaves a %s gate to the permission check rather than refusing outright',
    async (availableTo) => {
      h.rules.value = [gate(availableTo)];
      const { body } = await call('Bearer mod-key');
      expect(body?.canGenerate).toBe(true);
      expect(body?.checkPermission).toBe(true);
    }
  );

  it('asks for no permission check on an ungated version', async () => {
    const { body } = await call(undefined, { checkPermission: false } as unknown as Partial<Row>);
    expect(body?.checkPermission).toBe(false);
  });

  it('offers no free trial while the rules are unreadable', async () => {
    h.rulesKnown.value = false;
    const { body } = await call(undefined, {
      checkPermission: true,
      earlyAccessEndsAt: new Date('2099-01-01T00:00:00Z'),
      freeTrialLimit: 5,
    } as unknown as Partial<Row>);
    expect(body?.checkPermission).toBe(true);
    expect(body?.freeTrialLimit).toBeUndefined();
  });

  it('keeps an answer built while the rules were unreadable for at most a minute', async () => {
    h.rulesKnown.value = false;
    const before = Date.now();
    const { headers } = await call();
    const expires = Date.parse(headers['x-expires']);
    expect(expires).toBeGreaterThan(before);
    expect(expires).toBeLessThanOrEqual(Date.now() + 60_000);
  });
});
