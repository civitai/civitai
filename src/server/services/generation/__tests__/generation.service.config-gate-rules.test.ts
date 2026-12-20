import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockIsFliptOnForTesters } = vi.hoisted(() => ({ mockIsFliptOnForTesters: vi.fn() }));

vi.mock('~/server/flipt/tester-segment', () => ({
  isFliptOnForTesters: mockIsFliptOnForTesters,
}));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({ modelsSearchIndex: {} }));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: vi.fn() }));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: {} }));
vi.mock('~/server/services/model.service', () => ({ getFeaturedModels: vi.fn() }));
vi.mock('~/server/services/model-version.service', () => ({ getLinkedVaeIds: vi.fn() }));
vi.mock('~/server/services/image.service', () => ({ imagesForModelVersionsCache: {} }));
vi.mock('~/server/services/generation/version-generation-state.service', () => ({
  getVisibleSystemWildcardSetIdsByVersionId: vi.fn(),
}));
vi.mock('~/server/utils/otel-helpers', () => ({
  withSpan: (_name: string, fn: () => unknown) => fn(),
}));

import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_SYS_KEYS } from '~/server/redis/client';
import {
  getGateRuleState,
  getGenerationConfig,
  getSelfHostedDisabledBaseModels,
  saveGateRule,
} from '~/server/services/generation/generation.service';
import { selfHostedBaseModels } from '@civitai/shared/basemodel2';
import { data } from '../../../../../packages/civitai-shared/src/catalogue/explicit/data';
import { SELF_HOSTED_ECOSYSTEM_KEYS } from '~/shared/constants/basemodel.constants';
import { legacyEcosystemsOf, selfHostedDisabledBaseModelsOf } from '~/shared/generation/gates';
import {
  experimentalTargets,
  gateMessage,
  rulesToStates,
  selectionGates,
  type GateRule,
} from '~/shared/generation/gates';

const rules: GateRule[] = [
  {
    id: 'rule-mod-hidden',
    name: 'NAME-MOD-HIDDEN',
    availableTo: 'moderators',
    presentation: 'hidden',
    message: 'MESSAGE-MOD-HIDDEN',
    baseModels: ['Pony'],
    ecosystems: [],
    workflows: [],
    modelVersionIds: [101],
  },
  {
    id: 'rule-mod-disabled',
    name: 'NAME-MOD-DISABLED',
    availableTo: 'moderators',
    presentation: 'disabled',
    message: 'Back soon.',
    baseModels: ['Illustrious'],
    ecosystems: [],
    workflows: [],
    modelVersionIds: [],
  },
  {
    id: 'rule-everyone',
    name: 'NAME-EVERYONE',
    availableTo: 'nobody',
    presentation: 'disabled',
    message: 'Provider outage.',
    baseModels: ['SDXL 1.0'],
    ecosystems: [],
    workflows: [],
    modelVersionIds: [202],
  },
  {
    id: 'rule-experimental',
    name: 'NAME-EXPERIMENTAL',
    availableTo: 'moderators',
    presentation: 'experimental',
    message: 'Early build.',
    baseModels: ['Flux.1 D'],
    ecosystems: [],
    workflows: [],
    modelVersionIds: [],
  },
];

/** Every string anywhere in the value, keys included. */
function allStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => [k, ...allStrings(v)]);
  return [];
}

beforeEach(async () => {
  const hashes = new Map<string, Map<string, string>>();
  const hash = (key: string) => {
    if (!hashes.has(key)) hashes.set(key, new Map());
    return hashes.get(key)!;
  };
  const { sysRedis } = redisMock;
  // The migration marker reads as already set, so the stores read the hash alone.
  sysRedis.get.mockResolvedValue('1');
  sysRedis.hGet.mockImplementation(
    async (key: string, field: string) => hash(key).get(field) ?? null
  );
  sysRedis.hGetAll.mockImplementation(async (key: string) => Object.fromEntries(hash(key)));
  sysRedis.hSet.mockImplementation(async (key: string, field: string, value: string) => {
    hash(key).set(field, value);
  });
  mockIsFliptOnForTesters.mockResolvedValue(false);
  for (const rule of rules) await saveGateRule(rule);
});

describe('getGenerationConfig gate rules', () => {
  it('the config carries no rule name or id in any field', async () => {
    const config = await getGenerationConfig({});
    const strings = allStrings(config);

    for (const rule of rules) {
      expect(strings).not.toContain(rule.name);
      expect(strings).not.toContain(rule.id);
    }
    expect(strings.filter((s) => s.startsWith('NAME-'))).toEqual([]);
    expect(config.gateRules.some((r) => 'name' in r || 'id' in r)).toBe(false);
  });

  it("a hidden rule's target is hidden and carries no message", async () => {
    const config = await getGenerationConfig({});

    expect(allStrings(config)).not.toContain('MESSAGE-MOD-HIDDEN');
    const states = rulesToStates(config.gateRules);
    expect(states.baseModels.get('Pony')?.state).toBe('hidden');
    expect(states.modelVersionIds.get(101)?.state).toBe('hidden');
  });

  it('a rule meant for everyone still arrives, gates its target and shows its message', async () => {
    const config = await getGenerationConfig({});

    const [gate] = selectionGates(config.gateRules, { baseModel: 'SDXL 1.0' });
    expect(gate).toEqual({ subject: 'baseModel', state: 'disabled', message: 'Provider outage.' });
    expect(gateMessage(gate)).toBe('This base model is currently unavailable. Provider outage.');
    expect(selectionGates(config.gateRules, { versionIds: [202] })).toHaveLength(1);
    expect(experimentalTargets(config.gateRules).baseModels.get('Flux.1 D')).toBe('Early build.');
  });

  it("a moderator keeps access to moderator rules and still sees the everyone rule's gate", async () => {
    const config = await getGenerationConfig({ id: 1, isModerator: true });
    const states = rulesToStates(config.gateRules);

    expect(states.baseModels.has('Pony')).toBe(false);
    expect(states.baseModels.has('Illustrious')).toBe(false);
    expect(states.baseModels.get('SDXL 1.0')).toEqual({
      state: 'disabled',
      message: 'Provider outage.',
    });
    expect(experimentalTargets(config.gateRules).baseModels.get('Flux.1 D')).toBe('Early build.');
    expect(allStrings(config).filter((s) => s.startsWith('NAME-'))).toEqual([]);
  });
});

/**
 * The rules are read on every mini call and every generation submit. The migration marker is set
 * once and never cleared, so for a minute after a process read it set, it reads only the rules hash.
 */
// A rolled-back release reads only `ecosystems`.
describe('a saved gate rule', () => {
  it('carries the ecosystems of its base models, whatever the client sent', async () => {
    const saved = await saveGateRule({ ...rules[0], id: 'rule-rollback', ecosystems: [] });
    expect(saved.ecosystems).toEqual(legacyEcosystemsOf(['Pony']));
    expect(saved.ecosystems.length).toBeGreaterThan(0);
  });
});

describe('gate rule reads', () => {
  const callsFor = (fn: { mock: { calls: unknown[][] } }, key: string) =>
    fn.mock.calls.filter(([k]) => k === key).length;
  const ruleIds = (state: Awaited<ReturnType<typeof getGateRuleState>>) =>
    state.known ? state.value.map((r) => r.id).sort() : 'unknown';

  it('reads the migration marker at most once a minute, and the rules on every call', async () => {
    await getGateRuleState();
    const { sysRedis } = redisMock;
    sysRedis.get.mockClear();
    sysRedis.hGetAll.mockClear();

    for (let call = 0; call < 5; call++)
      expect(ruleIds(await getGateRuleState())).toEqual(rules.map((r) => r.id).sort());

    expect(callsFor(sysRedis.get, REDIS_SYS_KEYS.GENERATION.GATE_RULES_MIGRATED)).toBe(0);
    expect(callsFor(sysRedis.hGetAll, REDIS_SYS_KEYS.GENERATION.GATE_RULES)).toBe(5);
  });

  it('an empty rules hash costs the hash and the marker, nothing more', async () => {
    await getGateRuleState();
    const { sysRedis } = redisMock;
    sysRedis.get.mockClear();
    sysRedis.hGetAll.mockClear();
    sysRedis.hGetAll.mockResolvedValue({});

    expect(ruleIds(await getGateRuleState())).toEqual([]);
    expect(callsFor(sysRedis.hGetAll, REDIS_SYS_KEYS.GENERATION.GATE_RULES)).toBe(1);
    expect(callsFor(sysRedis.get, REDIS_SYS_KEYS.GENERATION.GATE_RULES_MIGRATED)).toBe(1);
  });

  describe('after the marker was read set', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // Another process lost the marker and half-copied the legacy list: this process still holds
    // "marker seen", and the hash is non-empty, so only the recheck takes it back to the copy.
    it('re-reads the marker after a minute and finishes a copy another process left half-done', async () => {
      const t0 = Date.UTC(2031, 0, 1);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(t0);
      await getGateRuleState();

      const { sysRedis } = redisMock;
      const half = new Map([[rules[0].id, JSON.stringify(rules[0])]]);
      sysRedis.get.mockResolvedValue(null);
      sysRedis.hGetAll.mockImplementation(async () => Object.fromEntries(half));
      sysRedis.hGet.mockImplementation(async (_key: string, field: string) =>
        field === 'generation:gate-rules' ? JSON.stringify([rules[0], rules[2]]) : null
      );
      sysRedis.hSetNX.mockImplementation(async (_key: string, field: string, value: string) => {
        if (half.has(field)) return 0;
        half.set(field, value);
        return 1;
      });
      sysRedis.set.mockResolvedValue('OK');

      vi.setSystemTime(t0 + 59_000);
      expect(ruleIds(await getGateRuleState())).toEqual(['rule-mod-hidden']);
      vi.setSystemTime(t0 + 61_000);
      expect(ruleIds(await getGateRuleState())).toEqual(['rule-everyone', 'rule-mod-hidden']);
    });
  });

  it('a store that lost its rules and its marker still migrates the legacy list', async () => {
    // This process has already seen the marker set.
    await getGateRuleState();
    const { sysRedis } = redisMock;
    const migrated = new Map<string, string>();
    sysRedis.get.mockResolvedValue(null);
    sysRedis.hGetAll.mockImplementation(async () => Object.fromEntries(migrated));
    sysRedis.hGet.mockImplementation(async (_key: string, field: string) =>
      field === 'generation:gate-rules' ? JSON.stringify([rules[2]]) : null
    );
    sysRedis.hSetNX.mockImplementation(async (_key: string, field: string, value: string) => {
      migrated.set(field, value);
      return 1;
    });
    sysRedis.set.mockResolvedValue('OK');

    expect(ruleIds(await getGateRuleState())).toEqual(['rule-everyone']);
  });
});

// docs/features/self-hosted-generation-toggle.md
describe('the self-hosted toggle', () => {
  it('switches off the self-hosted base models by mode and membership', () => {
    const off = (selfHostedMode: 'enabled' | 'memberOnly' | 'disabled', isMember: boolean) =>
      getSelfHostedDisabledBaseModels({ selfHostedMode, isMember });
    expect(off('memberOnly', false)).toContain('SDXL 1.0');
    expect(off('memberOnly', false)).not.toContain('Grok');
    expect(off('memberOnly', true)).toEqual([]);
    expect(off('disabled', false)).toContain('SDXL 1.0');
    expect(off('disabled', true)).toContain('SDXL 1.0');
    expect(off('enabled', false)).toEqual([]);
    expect(
      getSelfHostedDisabledBaseModels({
        selfHostedMode: 'disabled',
        isMember: true,
        isModerator: true,
      })
    ).toEqual([]);
  });

  // What each generator handler sends: a Comfy (or other in-house) job, or a provider's. Krea 2's
  // FAL tiers share its base model, so the toggle switches them off too.
  it("covers the base models with an in-house job, and no API-only provider's", () => {
    for (const b of ['SDXL 1.0', 'Boogu', 'MageFlow', 'Krea 2', 'Hunyuan Video'])
      expect(selfHostedBaseModels).toContain(b);
    for (const b of ['Ideogram 4.5', 'Grok', 'Wan Video 2.5 T2V', 'Flux.2 D'])
      expect(selfHostedBaseModels).not.toContain(b);
  });

  // A client of the release before base models reads the ecosystem copy, which may cover more.
  // A rule or message saved with base models carries their ecosystem keys for a rollback; one
  // that maps to none would reach the previous release with no target at all.
  it('gives every base model an ecosystem key for a rollback', () => {
    expect(
      data.baseModel.filter((b) => !legacyEcosystemsOf([b.key]).length).map((b) => b.key)
    ).toEqual([]);
  });

  it('names every ecosystem the constants list as self-hosted', () => {
    expect(legacyEcosystemsOf([...selfHostedBaseModels])).toEqual(
      expect.arrayContaining([...SELF_HOSTED_ECOSYSTEM_KEYS])
    );
  });

  it('sends both lists in the config', async () => {
    await redisMock.sysRedis.hSet(
      REDIS_SYS_KEYS.SYSTEM.FEATURES,
      REDIS_SYS_KEYS.GENERATION.STATUS,
      JSON.stringify({ available: true, selfHostedMode: 'memberOnly' })
    );
    const config = await getGenerationConfig({});
    expect(config.selfHostedDisabledBaseModels).toContain('SDXL 1.0');
    expect(config.selfHostedDisabledEcosystems).toContain('SDXL');
  });

  // A server of the release before base models sends only the ecosystem keys.
  it('reads the ecosystem list from an older server', () => {
    // A split family's key reaches only its own base model.
    expect(
      selfHostedDisabledBaseModelsOf({ selfHostedDisabledEcosystems: ['Flux2Klein_9B'] })
    ).toEqual(['Flux.2 Klein 9B']);
    expect(selfHostedDisabledBaseModelsOf({ selfHostedDisabledEcosystems: ['SDXL'] })).toContain(
      'SDXL 1.0'
    );
    expect(
      selfHostedDisabledBaseModelsOf({
        selfHostedDisabledBaseModels: [],
        selfHostedDisabledEcosystems: ['SDXL'],
      })
    ).toEqual([]);
  });
});
