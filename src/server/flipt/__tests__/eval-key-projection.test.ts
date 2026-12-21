import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { setEnv } from '~/__tests__/mocks/env.mock';
import '~/__tests__/mocks/logging.mock';
import { buildFliptContext } from '@civitai/flipt/context';
import {
  startFliptFixtureServer,
  type FliptFixtureServer,
} from '~/server/services/__tests__/fixtures/flipt-fixture-server';

/**
 * The app's own Flipt client (`~/server/flipt/client`, its production options) and the
 * `flipt-eval-key-projection` switch it reads: on, a flag with no rollouts is evaluated by the
 * engine once for every user; off or missing, once per user, as before. The real wasm engine
 * against a fixture snapshot; engine calls are counted on the SDK client.
 */

const SWITCH = 'flipt-eval-key-projection';
const flag = (key: string, enabled: boolean) => ({
  key,
  name: '',
  description: '',
  enabled,
  type: 'BOOLEAN_FLAG_TYPE',
  rules: [],
  rollouts: [],
});
const snapshot = (switchFlag: unknown[]) => ({
  namespace: { key: 'default' },
  flags: [flag('fixture-everyone', true), ...switchFlag],
});

let server: FliptFixtureServer | undefined;
let flipt: typeof FliptClient | undefined;
const previousClient = globalThis.__civitaiFliptClient;

afterEach(async () => {
  flipt?.getFliptClientSync()?.close();
  globalThis.__civitaiFliptClient = previousClient;
  await server?.close();
  server = undefined;
  flipt = undefined;
});

/** A fresh app client against `body`, and a counter of its engine's boolean evaluations. */
async function appClient(body: unknown) {
  server = await startFliptFixtureServer(body);
  setEnv({ FLIPT_URL: server.url, FLIPT_FETCHER_SECRET: 'test-token' });
  // Pinned on globalThis and possibly loaded in this worker already: clear both.
  globalThis.__civitaiFliptClient = undefined;
  vi.resetModules();
  flipt = await import('~/server/flipt/client');
  await flipt.ensureFliptInitialized();
  const sdk = flipt.getFliptClientSync();
  if (!sdk) throw new Error('client did not initialize');
  return { flipt, engineCalls: vi.spyOn(sdk, 'evaluateBoolean') };
}

/** `fixture-everyone` for five different signed-in users, as `hasFeature` evaluates a flag. */
function evaluateForFiveUsers(app: typeof FliptClient) {
  for (let id = 1; id <= 5; id++) {
    const user = { id, isModerator: false, tier: id % 2 ? 'free' : 'gold' };
    expect(app.isFliptSync('fixture-everyone', String(id), buildFliptContext(user))).toBe(true);
  }
}

describe('flipt-eval-key-projection', () => {
  it('is the switch the app client reads', async () => {
    const { FLIPT_FEATURE_FLAGS } = await import('~/server/flipt/client');
    expect(FLIPT_FEATURE_FLAGS.FLIPT_EVAL_KEY_PROJECTION).toBe(SWITCH);
  });

  it('on: the engine evaluates a no-rollout flag once for five users', async () => {
    const { flipt: app, engineCalls } = await appClient(snapshot([flag(SWITCH, true)]));
    evaluateForFiveUsers(app);
    // The switch itself (once, then held by its gate) and the flag once.
    expect(engineCalls.mock.calls.map(([req]) => req.flagKey)).toEqual([
      SWITCH,
      'fixture-everyone',
    ]);
  });

  it('off: once per user, as before', async () => {
    const { flipt: app, engineCalls } = await appClient(snapshot([flag(SWITCH, false)]));
    evaluateForFiveUsers(app);
    const flagCalls = engineCalls.mock.calls.filter(([req]) => req.flagKey === 'fixture-everyone');
    expect(flagCalls).toHaveLength(5);
  });

  it('missing from flag state: off', async () => {
    const { flipt: app, engineCalls } = await appClient(snapshot([]));
    evaluateForFiveUsers(app);
    const flagCalls = engineCalls.mock.calls.filter(([req]) => req.flagKey === 'fixture-everyone');
    expect(flagCalls).toHaveLength(5);
  });
});
