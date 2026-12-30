import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest } from 'next';
import { createFliptClient, type FliptFeatureFlags } from '@civitai/flipt';
import type * as FliptClient from '~/server/flipt/client';

// The real Flipt engine, fed flag state over HTTP the way production fetches it: the access decision
// reads the matching rule's segment from the engine's own answer (docs/features/civbot.md → Audience).
const flipt = vi.hoisted(() => ({ current: null as FliptFeatureFlags | null }));
const evalErrors = vi.hoisted(() => [] as unknown[]);
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: () => flipt.current!.ensureInitialized(),
  getFliptVariantDetailSync: (...args: Parameters<FliptFeatureFlags['getVariantDetailSync']>) =>
    flipt.current!.getVariantDetailSync(...args),
  getFliptFlagType: (flag: string) => flipt.current!.getFlagType(flag),
  getFliptLocalOverride: (flag: string) => flipt.current!.config.localOverrides[flag],
  readFliptBoolean: (...args: Parameters<FliptFeatureFlags['readBoolean']>) =>
    flipt.current!.readBoolean(...args),
  isFliptSync: () => null,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { civBotAccessRefusal } from '~/server/services/assistant/civbot-access';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import type { SessionUser } from '~/types/session';

const MOD_SEGMENT_USER = 7; // in the `moderators` segment by id, not a moderator account
const TESTER = 8;
const SOMEONE = 9;
const MODERATOR = 10;

const eq = (property: string, value: string) => ({
  type: 'STRING_CONSTRAINT_COMPARISON_TYPE',
  property,
  operator: 'eq',
  value,
});
const segment = (key: string, constraints: unknown[]) => ({
  key,
  name: key,
  description: '',
  matchType: 'ANY_SEGMENT_MATCH_TYPE',
  constraints,
});
const SEGMENTS = {
  moderators: segment('moderators', [
    eq('isModerator', 'true'),
    eq('userId', String(MOD_SEGMENT_USER)),
  ]),
  testers: segment('testers', [eq('userId', String(TESTER))]),
  everyone: segment('signed-in', [eq('isLoggedIn', 'true')]),
};
type SegmentName = keyof typeof SEGMENTS;

/** The `civbot` variant flag with one rule, serving `on`, per segment named, in order. */
const civbotFlag = (rules: SegmentName[], enabled = true) => ({
  key: 'civbot',
  name: 'civbot',
  description: '',
  enabled,
  type: 'VARIANT_FLAG_TYPE',
  rules: rules.map((name) => ({
    segments: [SEGMENTS[name]],
    segmentOperator: 'OR_SEGMENT_OPERATOR',
    distributions: [{ variantKey: 'on', rollout: 100 }],
  })),
  rollouts: [],
});
const LAUNCH_RULES: SegmentName[] = ['moderators', 'testers', 'everyone'];

const served = { body: {} as unknown };
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', etag: `"${Math.random()}"` });
    res.end(JSON.stringify(served.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => flipt.current?.getClientSync()?.close());

function givenFlipt(flags: unknown[], localOverrides: Record<string, string> = {}) {
  served.body = { namespace: { key: 'default' }, flags };
  flipt.current = createFliptClient({
    url,
    clientToken: 'token',
    environment: 'test',
    localOverrides,
    log: () => undefined,
    onInitError: () => undefined,
    onEvalError: (error) => evalErrors.push(error),
  });
}

function givenAudience(audience: string, brake = true) {
  dbMock.dbWrite.keyValue.findUnique.mockImplementation(async () => ({
    key: 'civbot:capabilities',
    value: { civbot: brake, audience },
  }));
}

const user = (id: number): SessionUser =>
  ({ id, username: `u${id}`, isModerator: id === MODERATOR, tier: 'free' } as SessionUser);
const refusal = (id: number) =>
  civBotAccessRefusal({ user: user(id), req: { headers: {} } as NextApiRequest });

beforeEach(() => {
  evalErrors.length = 0;
  installFakeCacheRedis();
  givenFlipt([civbotFlag(LAUNCH_RULES)]);
});

describe('who may use CivBot', () => {
  it.each([
    ['mods', MOD_SEGMENT_USER, true],
    ['mods', TESTER, false],
    ['mods', SOMEONE, false],
    ['testers', MOD_SEGMENT_USER, true],
    ['testers', TESTER, true],
    ['testers', SOMEONE, false],
    // Everyone is not offered yet: a stored `everyone` admits as `testers` does.
    ['everyone', MOD_SEGMENT_USER, true],
    ['everyone', TESTER, true],
    ['everyone', SOMEONE, false],
  ])('audience %s, user %i: admitted %s', async (audience, id, admitted) => {
    givenAudience(audience);
    const answer = await refusal(id);
    if (admitted) expect(answer).toBeNull();
    else expect(answer).toMatchObject({ status: 404 });
  });

  it('a missing or unknown audience admits only the moderators segment', async () => {
    givenAudience('nobody-knows');
    expect(await refusal(TESTER)).toMatchObject({ status: 404 });
    expect(await refusal(MOD_SEGMENT_USER)).toBeNull();
  });

  it('admits a moderator account the flag is on for, whichever rule matched', async () => {
    givenFlipt([civbotFlag(['everyone'])]);
    givenAudience('mods', false);
    expect(await refusal(MODERATOR)).toBeNull();
    expect((await getFeatureFlagsAsync({ user: user(MODERATOR) })).assistant).toBe(true);
    expect(await refusal(SOMEONE)).toMatchObject({ status: 404 });
  });

  it('refuses everyone, moderators included, while the flag is off', async () => {
    givenFlipt([civbotFlag(LAUNCH_RULES, false)]);
    givenAudience('everyone');
    for (const id of [MODERATOR, MOD_SEGMENT_USER, SOMEONE])
      expect(await refusal(id)).toMatchObject({ status: 404 });
  });

  // Before flag state makes `civbot` a variant flag (docs/features/civbot.md → Audience).
  const booleanFlag = (enabled: boolean) => ({
    key: 'civbot',
    name: 'civbot',
    enabled,
    type: 'BOOLEAN_FLAG_TYPE',
    rules: [],
    rollouts: [],
  });

  it('keeps a boolean civbot flag for moderator accounts only, whatever the audience', async () => {
    givenFlipt([booleanFlag(true)]);
    givenAudience('testers');
    expect(await refusal(MODERATOR)).toBeNull();
    expect(await refusal(TESTER)).toMatchObject({ status: 404 });
    expect((await getFeatureFlagsAsync({ user: user(MODERATOR) })).assistant).toBe(true);
    expect((await getFeatureFlagsAsync({ user: user(TESTER) })).assistant).toBeFalsy();
  });

  it('reads a boolean civbot flag without a failing variant evaluation', async () => {
    givenFlipt([booleanFlag(true)]);
    givenAudience('everyone');
    await flipt.current!.ensureInitialized();
    const variantCalls = vi.spyOn(flipt.current!.getClientSync()!, 'evaluateVariant');
    for (let i = 0; i < 20; i++) {
      await refusal(MODERATOR);
      await getFeatureFlagsAsync({ user: user(TESTER) });
    }
    expect(variantCalls).not.toHaveBeenCalled();
    expect(evalErrors).toEqual([]);
  });

  it('refuses a moderator while a boolean civbot flag is off', async () => {
    givenFlipt([booleanFlag(false)]);
    givenAudience('everyone');
    expect(await refusal(MODERATOR)).toMatchObject({ status: 404 });
  });

  it('refuses everyone, moderators included, when the flag cannot be evaluated', async () => {
    givenFlipt([]);
    givenAudience('everyone');
    for (const id of [MODERATOR, SOMEONE]) expect(await refusal(id)).toMatchObject({ status: 404 });
  });

  it('counts a local override as a match for every audience', async () => {
    givenFlipt([civbotFlag([], false)], { civbot: 'on' });
    givenAudience('mods');
    expect(await refusal(SOMEONE)).toBeNull();
  });

  it('keeps CivBot off for users, not moderators, while the brake was never saved', async () => {
    dbMock.dbWrite.keyValue.findUnique.mockImplementation(async () => null);
    givenFlipt([civbotFlag(['moderators'])]);
    expect(await refusal(MOD_SEGMENT_USER)).toMatchObject({ status: 503, code: 'civbot_off' });
    expect(await refusal(MODERATOR)).toBeNull();
  });

  it('pulls the brake on an admitted user who is not a moderator', async () => {
    givenAudience('testers', false);
    expect(await refusal(TESTER)).toMatchObject({ status: 503, code: 'civbot_off' });
  });
});

describe('the assistant feature the page receives', () => {
  it('follows the audience', async () => {
    givenAudience('testers');
    expect((await getFeatureFlagsAsync({ user: user(TESTER) })).assistant).toBe(true);
    expect((await getFeatureFlagsAsync({ user: user(SOMEONE) })).assistant).toBeFalsy();
    expect((await getFeatureFlagsAsync({})).assistant).toBeFalsy();
  });

  it('is off when the settings cannot be read', async () => {
    dbMock.dbWrite.keyValue.findUnique.mockRejectedValue(new Error('database down'));
    expect((await getFeatureFlagsAsync({ user: user(TESTER) })).assistant).toBeFalsy();
  });
});
