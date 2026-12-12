import { describe, expect, it } from 'vitest';
import {
  gateTarget,
  gatingRulesFor,
  serverReadsBaseModels,
  widenedOnSave,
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
  ecosystems: [],
  workflows: [],
  modelVersionIds: [],
  ...overrides,
});

describe('the gate-rules skill', () => {
  // launch.mjs prints these as the commands that lift a gate.
  it('lifts a rule on ecosystems by the ecosystem, and one on base models by base model', () => {
    const own = rule({ id: 'onboard-eco-SDXL', ecosystems: ['SDXL'] });
    const byHand = rule({
      id: 'x',
      presentation: 'disabled',
      baseModels: ['SDXL 1.0'],
      modelVersionIds: [5],
    });
    const gating = gatingRulesFor([own, byHand], { id: 5, baseModel: 'SDXL 1.0' });
    expect(gating.map((g: { targets: string[] }) => g.targets)).toEqual([
      ['--ecosystem SDXL'],
      ['--base-model "SDXL 1.0"', '--version 5'],
    ]);
  });

  it('ignores rules that only annotate', () => {
    const experimental = rule({ presentation: 'experimental', ecosystems: ['SDXL'] });
    expect(gatingRulesFor([experimental], { id: 5, baseModel: 'SDXL 1.0' })).toEqual([]);
  });

  it('rewrites the ecosystem copy with the base models it takes out', () => {
    const before = rule({
      baseModels: ['Flux.2 Klein 9B', 'Flux.2 Klein 4B'],
      ecosystems: ['Flux2Klein_9B', 'Flux2Klein_4B'],
    });
    expect(withoutBaseModels(before, ['Flux.2 Klein 9B'])).toEqual({
      ...before,
      baseModels: ['Flux.2 Klein 4B'],
      ecosystems: ['Flux2Klein_4B'],
    });
  });

  it('saves an ecosystem target as the ecosystem, so its later base models are gated too', () => {
    const target = gateTarget({ ecosystem: 'SDXL' });
    expect(target.targets).toEqual({ baseModels: [], ecosystems: ['SDXL'], modelVersionIds: [] });
    expect(target.ruleId).toBe('onboard-eco-SDXL');
    expect(target.incidentKey).toBe('sdxl');
  });

  it('saves a base model target with its ecosystem copy, under an id-safe key', () => {
    const target = gateTarget({ 'base-model': 'Flux.2 Klein 9B' });
    expect(target.targets).toEqual({
      baseModels: ['Flux.2 Klein 9B'],
      ecosystems: ['Flux2Klein_9B'],
      modelVersionIds: [],
    });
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
    expect(sdxl.only(rule({ ecosystems: ['SDXL'] }))).toBe(true);
    expect(sdxl.only(rule({ ecosystems: ['SDXL', 'Pony'] }))).toBe(false);
    expect(sdxl.only(rule({ ecosystems: ['SDXL'], modelVersionIds: [5] }))).toBe(false);
    const version = gateTarget({ version: '5' });
    expect(version.only(rule({ modelVersionIds: [5] }))).toBe(true);
    expect(version.only(rule({ modelVersionIds: [5, 6] }))).toBe(false);
  });

  it('takes a target out of a hand-set rule', () => {
    const handSet = rule({ ecosystems: ['SDXL', 'Pony'], modelVersionIds: [5] });
    const flags = { ecosystem: 'SDXL' };
    expect(withoutTarget(handSet, gateTarget(flags), flags)).toEqual({
      ...handSet,
      ecosystems: ['Pony'],
    });
    const v = { version: '5' };
    expect(withoutTarget(handSet, gateTarget(v), v)).toEqual({ ...handSet, modelVersionIds: [] });
    expect(() =>
      withoutTarget(handSet, gateTarget({ 'base-model': 'SDXL 1.0' }), { 'base-model': 'SDXL 1.0' })
    ).toThrow(/targets ecosystems/);
    const withBaseModels = rule({ baseModels: ['SDXL 1.0', 'Pony'], ecosystems: ['SDXL', 'Pony'] });
    const bm = { 'base-model': 'SDXL 1.0' };
    expect(withoutTarget(withBaseModels, gateTarget(bm), bm)).toMatchObject({
      baseModels: ['Pony'],
      ecosystems: ['Pony'],
    });
  });

  // A server that predates base model targets drops them, so its rules have no list.
  it('tells a server that keeps base model targets from one that drops them', () => {
    expect(serverReadsBaseModels([rule({ baseModels: [] })])).toBe(true);
    const { baseModels: _, ...old } = rule({ ecosystems: ['SDXL'] });
    expect(serverReadsBaseModels([old])).toBe(false);
    expect(serverReadsBaseModels([])).toBe(false);
    const written = rule({ baseModels: ['SDXL 1.0'], ecosystems: ['SDXL'] });
    expect(widenedOnSave(written, old)).toBe(true);
    expect(widenedOnSave(written, written)).toBe(false);
    expect(widenedOnSave(old, old)).toBe(false);
  });
});
