import { describe, expect, it } from 'vitest';
import { baseModelsOfEcosystem } from '@civitai/shared/basemodel';
import {
  gateTarget,
  gatingRulesFor,
  withoutBaseModels,
  withoutTarget,
} from '../../.claude/skills/generation-gate-rules/gate.mjs';

const rule = (overrides: Record<string, unknown>) => ({
  id: 'r',
  name: 'r',
  availableTo: 'moderators',
  presentation: 'hidden',
  message: null,
  baseModels: [],
  workflows: [],
  modelVersionIds: [],
  ...overrides,
});

/** What `--ecosystem SDXL` saves: the key's base models as the catalogue lists them. */
const SDXL = baseModelsOfEcosystem('SDXL');

describe('the gate-rules skill', () => {
  // launch.mjs prints these as the commands that lift a gate.
  it('lifts a rule by the base model and version it names', () => {
    const own = rule({ id: 'onboard-eco-SDXL', baseModels: SDXL });
    const byHand = rule({
      id: 'x',
      presentation: 'disabled',
      baseModels: ['SDXL 1.0'],
      modelVersionIds: [5],
    });
    const gating = gatingRulesFor([own, byHand], { id: 5, baseModel: 'SDXL 1.0' });
    expect(gating.map((g: { targets: string[] }) => g.targets)).toEqual([
      ['--base-model "SDXL 1.0"'],
      ['--base-model "SDXL 1.0"', '--version 5'],
    ]);
  });

  it('ignores rules that only annotate', () => {
    const experimental = rule({ presentation: 'experimental', baseModels: ['SDXL 1.0'] });
    expect(gatingRulesFor([experimental], { id: 5, baseModel: 'SDXL 1.0' })).toEqual([]);
  });

  it('takes base models out of a rule', () => {
    const before = rule({ baseModels: ['Flux.2 Klein 9B', 'Flux.2 Klein 4B'] });
    expect(withoutBaseModels(before, ['Flux.2 Klein 9B'])).toEqual({
      ...before,
      baseModels: ['Flux.2 Klein 4B'],
    });
  });

  it('saves an ecosystem target as its base models', () => {
    const target = gateTarget({ ecosystem: 'SDXL' });
    expect(target.targets).toEqual({ baseModels: SDXL, modelVersionIds: [] });
    expect(target.ruleId).toBe('onboard-eco-SDXL');
    expect(target.incidentKey).toBe('sdxl');
  });

  it('saves a base model target under an id-safe key', () => {
    const target = gateTarget({ 'base-model': 'Flux.2 Klein 9B' });
    expect(target.targets).toEqual({ baseModels: ['Flux.2 Klein 9B'], modelVersionIds: [] });
    expect(target.ruleId).toBe('onboard-bm-Flux.2-Klein-9B');
  });

  it('refuses an unknown key, a bad version, and more or fewer than one target', () => {
    expect(() => gateTarget({ 'base-model': 'Nope' })).toThrow(/no base model/);
    expect(() => gateTarget({ ecosystem: 'Nope' })).toThrow(/names no base model/);
    expect(() => gateTarget({ version: 'abc' })).toThrow(/positive integer/);
    expect(() => gateTarget({})).toThrow(/exactly one/);
    expect(() => gateTarget({ version: '5', ecosystem: 'SDXL' })).toThrow(/exactly one/);
  });

  // enable deletes a rule only when it gates nothing else: a shared incident rule must survive.
  it("treats a rule as the target's alone only when it gates nothing else", () => {
    const sdxl = gateTarget({ ecosystem: 'SDXL' });
    expect(sdxl.only(rule({ baseModels: SDXL }))).toBe(true);
    expect(sdxl.only(rule({ baseModels: [...SDXL, 'Pony'] }))).toBe(false);
    expect(sdxl.only(rule({ baseModels: SDXL, modelVersionIds: [5] }))).toBe(false);
    const version = gateTarget({ version: '5' });
    expect(version.only(rule({ modelVersionIds: [5] }))).toBe(true);
    expect(version.only(rule({ modelVersionIds: [5, 6] }))).toBe(false);
  });

  it('takes a target out of a hand-set rule', () => {
    const handSet = rule({ baseModels: ['SDXL 1.0', 'Pony'], modelVersionIds: [5] });
    expect(withoutTarget(handSet, gateTarget({ version: '5' }))).toEqual({
      ...handSet,
      modelVersionIds: [],
    });
    expect(withoutTarget(handSet, gateTarget({ 'base-model': 'SDXL 1.0' }))).toEqual({
      ...handSet,
      baseModels: ['Pony'],
    });
  });
});
