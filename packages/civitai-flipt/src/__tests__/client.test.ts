import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptSdk from '@flipt-io/flipt-client-js';

const evaluateBoolean = vi.fn(() => ({ enabled: true }));
const evaluateVariant = vi.fn(() => ({ match: true, variantKey: 'primary' }));
const init = vi.fn(async () => ({ evaluateBoolean, evaluateVariant, refresh: async () => {} }));

vi.mock('@flipt-io/flipt-client-js', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptSdk>()),
  FliptClient: { init: (...args: unknown[]) => init(...(args as [])) },
}));

import { createFliptClient } from '../client';

const baseConfig = {
  url: 'http://flipt.test',
  clientToken: 'token',
  environment: 'test-env',
  updateIntervalSeconds: 60,
  initTimeoutMs: 1000,
  failureCooldownMs: 30_000,
  evalCacheTtlMs: 10_000,
  evalCacheMaxEntries: 100,
  localOverrides: {},
  log: () => {},
};

describe('createFliptClient', () => {
  beforeEach(() => {
    evaluateBoolean.mockReset();
    evaluateBoolean.mockImplementation(() => ({ enabled: true }));
    evaluateVariant.mockReset();
    evaluateVariant.mockImplementation(() => ({ match: true, variantKey: 'primary' }));
    init.mockReset();
    init.mockImplementation(async () => ({
      evaluateBoolean,
      evaluateVariant,
      refresh: async () => {},
    }));
  });

  it('memoizes repeated evaluations of the same (flag, entity, context)', async () => {
    const flipt = createFliptClient(baseConfig);
    await flipt.isEnabled('some-flag', 'user-1');
    await flipt.isEnabled('some-flag', 'user-1');
    expect(evaluateBoolean).toHaveBeenCalledTimes(1);

    await flipt.isEnabled('some-flag', 'user-2');
    expect(evaluateBoolean).toHaveBeenCalledTimes(2);
  });

  it('skips the cache for bypassed flags', async () => {
    const flipt = createFliptClient({ ...baseConfig, cacheBypass: ['kill-switch'] });
    await flipt.isEnabled('kill-switch');
    await flipt.isEnabled('kill-switch');
    expect(evaluateBoolean).toHaveBeenCalledTimes(2);
  });

  it('does not evaluate at all when a local override is set', async () => {
    const flipt = createFliptClient({
      ...baseConfig,
      localOverrides: { 'off-flag': 'off', 'variant-flag': 'secondary' },
    });
    expect(await flipt.isEnabled('off-flag')).toBe(false);
    expect(await flipt.getVariant('variant-flag')).toBe('secondary');
    expect(init).not.toHaveBeenCalled();
    expect(evaluateBoolean).not.toHaveBeenCalled();
  });

  it('ignores local overrides in getBoolean', async () => {
    const flipt = createFliptClient({ ...baseConfig, localOverrides: { 'off-flag': 'off' } });
    expect(await flipt.getBoolean('off-flag')).toBe(true);
    expect(evaluateBoolean).toHaveBeenCalledTimes(1);
  });

  it('fails closed and holds the circuit open after an init failure', async () => {
    init.mockImplementation(async () => {
      throw new Error('boom');
    });
    const onInitError = vi.fn();
    const flipt = createFliptClient({ ...baseConfig, onInitError });

    expect(await flipt.isEnabled('any-flag')).toBe(false);
    expect(await flipt.isEnabled('any-flag')).toBe(false);
    expect(init).toHaveBeenCalledTimes(1);
    expect(onInitError).toHaveBeenCalledTimes(1);
  });

  it('fails closed when an evaluation throws', async () => {
    evaluateBoolean.mockImplementation(() => {
      throw new Error('unknown flag');
    });
    const onEvalError = vi.fn();
    const flipt = createFliptClient({ ...baseConfig, onEvalError });
    expect(await flipt.isEnabled('missing')).toBe(false);
    expect(onEvalError).toHaveBeenCalledWith(expect.any(Error), 'missing');
  });

  it('returns null from isEnabledSync until the client is initialized', async () => {
    const flipt = createFliptClient(baseConfig);
    expect(flipt.isEnabledSync('some-flag')).toBeNull();
    await flipt.ensureInitialized();
    expect(flipt.isEnabledSync('some-flag')).toBe(true);
  });

  it('degrades to fail-closed when connection config is missing', async () => {
    const onInitError = vi.fn();
    const flipt = createFliptClient({
      ...baseConfig,
      url: undefined,
      clientToken: undefined,
      onInitError,
    });
    expect(await flipt.isEnabled('some-flag')).toBe(false);
    expect(onInitError).toHaveBeenCalledTimes(1);
    expect(init).not.toHaveBeenCalled();
  });

  describe('readBoolean — tells "unreadable" (null) apart from "off" (false)', () => {
    it('null when init fails and there is no snapshot; isEnabled says false for the same state', async () => {
      init.mockImplementation(async () => {
        throw new Error('boom');
      });
      const flipt = createFliptClient({ ...baseConfig, onInitError: () => {} });
      expect(await flipt.readBoolean('any-flag', 'app-1')).toBeNull();
      expect(await flipt.isEnabled('any-flag', 'app-1')).toBe(false);
    });

    it('null when the connection config is missing', async () => {
      const flipt = createFliptClient({
        ...baseConfig,
        url: undefined,
        clientToken: undefined,
        onInitError: () => {},
      });
      expect(await flipt.readBoolean('any-flag')).toBeNull();
    });

    it('null when the evaluation throws (an unknown flag key), and the error is reported', async () => {
      evaluateBoolean.mockImplementation(() => {
        throw new Error('unknown flag');
      });
      const onEvalError = vi.fn();
      const flipt = createFliptClient({ ...baseConfig, onEvalError });
      expect(await flipt.readBoolean('missing')).toBeNull();
      expect(onEvalError).toHaveBeenCalledWith(expect.any(Error), 'missing');
    });

    it('the evaluated value when the flag is read: false stays false, true stays true', async () => {
      evaluateBoolean.mockImplementation(() => ({ enabled: false }));
      const off = createFliptClient(baseConfig);
      expect(await off.readBoolean('off-flag', 'app-1')).toBe(false);
      evaluateBoolean.mockImplementation(() => ({ enabled: true }));
      const on = createFliptClient(baseConfig);
      expect(await on.readBoolean('on-flag', 'app-1')).toBe(true);
      expect(evaluateBoolean).toHaveBeenLastCalledWith({
        flagKey: 'on-flag',
        entityId: 'app-1',
        context: {},
      });
    });

    it('honors a local override without evaluating', async () => {
      const flipt = createFliptClient({
        ...baseConfig,
        localOverrides: { 'off-flag': 'off', 'on-flag': 'on' },
      });
      expect(await flipt.readBoolean('off-flag')).toBe(false);
      expect(await flipt.readBoolean('on-flag')).toBe(true);
      expect(init).not.toHaveBeenCalled();
    });
  });

  describe('readBoolean answers as isEnabledSync does once the client is initialized', () => {
    it.each([
      ['on', () => ({ enabled: true }), true],
      ['off', () => ({ enabled: false }), false],
      [
        'a missing key',
        () => {
          throw new Error('unknown flag');
        },
        null,
      ],
    ] as const)('%s', async (_label, evaluate, expected) => {
      evaluateBoolean.mockImplementation(evaluate as () => { enabled: boolean });
      const flipt = createFliptClient({ ...baseConfig, onEvalError: () => {} });
      await flipt.ensureInitialized();
      expect(flipt.isEnabledSync('flag', 'app-1')).toBe(expected);
      expect(await flipt.readBoolean('flag', 'app-1')).toBe(expected);
    });

    it('unreadable: both answer null when init fails with no snapshot', async () => {
      init.mockImplementation(async () => {
        throw new Error('boom');
      });
      const flipt = createFliptClient({ ...baseConfig, onInitError: () => {} });
      await flipt.ensureInitialized().catch(() => undefined);
      expect(flipt.isEnabledSync('flag', 'app-1')).toBeNull();
      expect(await flipt.readBoolean('flag', 'app-1')).toBeNull();
    });
  });

  it('reports no variant match as null', async () => {
    evaluateVariant.mockImplementation(() => ({ match: false, variantKey: 'primary' }));
    const flipt = createFliptClient(baseConfig);
    expect(await flipt.getVariant('some-flag')).toBeNull();
  });

  describe('getVariantDetailSync', () => {
    it('returns null until the client is initialized', async () => {
      const flipt = createFliptClient(baseConfig);
      expect(flipt.getVariantDetailSync('exp')).toBeNull();
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('exp')).not.toBeNull();
    });

    it('reports the variant with the segments that matched', async () => {
      evaluateVariant.mockImplementation(() => ({
        match: true,
        variantKey: 'b',
        segmentKeys: ['exp-pin-b'],
      }));
      const flipt = createFliptClient(baseConfig);
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('exp', '7', { userId: '7' })).toEqual({
        match: true,
        variantKey: 'b',
        segmentKeys: ['exp-pin-b'],
        variantAttachment: null,
      });
    });

    it("carries the matched variant's attachment, and none without a match", async () => {
      evaluateVariant.mockImplementation(() => ({
        match: true,
        variantKey: 'b',
        variantAttachment: '{"n":7}',
        segmentKeys: [],
      }));
      const flipt = createFliptClient(baseConfig);
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('exp', '7')?.variantAttachment).toBe('{"n":7}');
      // The engine answers '' for a variant with no attachment.
      evaluateVariant.mockImplementation(() => ({
        match: true,
        variantKey: 'c',
        variantAttachment: '',
        segmentKeys: [],
      }));
      expect(flipt.getVariantDetailSync('exp', '8')?.variantAttachment).toBeNull();
      evaluateVariant.mockImplementation(() => ({
        match: false,
        variantKey: '',
        variantAttachment: '{"n":7}',
        segmentKeys: [],
      }));
      expect(flipt.getVariantDetailSync('exp', '9')?.variantAttachment).toBeNull();
    });

    it('reports a disabled or unmatched flag as no match with no variant', async () => {
      evaluateVariant.mockImplementation(() => ({ match: false, variantKey: '', segmentKeys: [] }));
      const flipt = createFliptClient(baseConfig);
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('exp', '7')).toEqual({
        match: false,
        variantKey: null,
        segmentKeys: [],
        variantAttachment: null,
      });
    });

    it('returns null for a flag the engine cannot evaluate', async () => {
      evaluateVariant.mockImplementation(() => {
        throw new Error('flag not found');
      });
      const flipt = createFliptClient(baseConfig);
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('missing', '7')).toBeNull();
    });

    it('shares the variant cache with getVariant, keyed per entity', async () => {
      const flipt = createFliptClient(baseConfig);
      await flipt.ensureInitialized();
      flipt.getVariantDetailSync('exp', '1');
      expect(await flipt.getVariant('exp', '1')).toBe('primary');
      expect(evaluateVariant).toHaveBeenCalledTimes(1);
      flipt.getVariantDetailSync('exp', '2');
      expect(evaluateVariant).toHaveBeenCalledTimes(2);
    });

    it('re-evaluates a bypassed flag on every call', async () => {
      const flipt = createFliptClient({ ...baseConfig, cacheBypass: ['exp'] });
      await flipt.ensureInitialized();
      expect(flipt.getVariantDetailSync('exp', '1')?.variantKey).toBe('primary');
      evaluateVariant.mockImplementation(() => ({ match: true, variantKey: 'b' }));
      expect(flipt.getVariantDetailSync('exp', '1')?.variantKey).toBe('b');
      expect(evaluateVariant).toHaveBeenCalledTimes(2);
    });

    it('answers a local override without evaluating, marked as such', async () => {
      const flipt = createFliptClient({ ...baseConfig, localOverrides: { exp: 'b' } });
      expect(flipt.getVariantDetailSync('exp', '7')).toEqual({
        match: true,
        variantKey: 'b',
        segmentKeys: ['local-override'],
        variantAttachment: null,
      });
      expect(init).not.toHaveBeenCalled();
    });
  });
});
