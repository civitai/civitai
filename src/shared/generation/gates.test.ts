import { describe, expect, it } from 'vitest';
import { getSurfaceGeneratingBaseModels, getSurfaces } from '@civitai/shared/basemodel2';
import type { GateRule } from './gates';
import {
  applicableRulesFor,
  canGenerateBlockedTargets,
  disabledSelectionGates,
  experimentalTargets,
  gatedSelectionRefusal,
  legacyEcosystemsOf,
  mergeGateStates,
  rulesToStates,
  targetBaseModels,
  unselectableVersionIds,
  UNGATEABLE_BASE_MODELS,
} from './gates';
import { FEW_STEP_BUILDS } from '~/shared/form-graph/generation/few-step-builds';

const rule = (overrides: Partial<GateRule>): GateRule => ({
  id: 'r1',
  name: 'test',
  availableTo: 'nobody',
  presentation: 'disabled',
  message: undefined,
  baseModels: [],
  ecosystems: [],
  workflows: [],
  modelVersionIds: [],
  ...overrides,
});

describe('experimental rules', () => {
  const experimental = rule({
    presentation: 'experimental',
    ecosystems: ['Flux1'],
    workflows: ['txt2img'],
    modelVersionIds: [123],
  });

  it('gates nothing — no target reaches the state map', () => {
    const states = rulesToStates([experimental]);
    expect(states.surfaces.get('Flux1')).toBeUndefined();
    expect(states.workflows.get('txt2img')).toBeUndefined();
    expect(states.modelVersionIds.get(123)).toBeUndefined();
  });

  it('leaves the picker split empty, so nothing is hidden or badged', () => {
    const { hidden, states } = mergeGateStates(undefined, rulesToStates([experimental]).workflows);
    expect(hidden).toEqual([]);
    expect(states).toEqual([]);
  });

  it('collects its targets with the rule message', () => {
    const targets = experimentalTargets([{ ...experimental, message: 'still cooking' }]);
    expect(targets.surfaces.get('Flux1')).toBe('still cooking');
    expect(targets.workflows.get('txt2img')).toBe('still cooking');
    expect(targets.modelVersionIds.get(123)).toBe('still cooking');
  });

  it('does not weaken a real gate on the same target', () => {
    const states = rulesToStates([
      experimental,
      rule({ id: 'r2', presentation: 'hidden', ecosystems: ['Flux1'] }),
    ]);
    expect(states.surfaces.get('Flux1')?.state).toBe('hidden');
  });

  it('is ignored by experimentalTargets when the rule is a real gate', () => {
    const targets = experimentalTargets([rule({ presentation: 'hidden', ecosystems: ['Flux1'] })]);
    expect(targets.surfaces.size).toBe(0);
  });

  // `availableTo` names who keeps ACCESS, and experimental grants none — so it
  // has no exempt tier. A mod/member/tester must still get the warning even
  // though a gate rule with the same `availableTo` would skip them.
  it.each([
    ['moderators', { isModerator: true, isMember: true, hasTestingAccess: true }],
    ['members', { isModerator: false, isMember: true, hasTestingAccess: false }],
    ['testers', { isModerator: false, isMember: false, hasTestingAccess: true }],
  ] as const)('survives applicableRulesFor for the %s tier', (availableTo, user) => {
    const rules = [
      { ...experimental, availableTo },
      rule({ id: 'r2', availableTo, presentation: 'disabled', ecosystems: ['Flux1'] }),
    ];

    const applicable = applicableRulesFor(rules, user);

    expect(applicable.map((r) => r.id)).toEqual(['r1']); // the gate dropped, the warning didn't
    expect(experimentalTargets(applicable).surfaces.has('Flux1')).toBe(true);
  });
});

describe('base model targets', () => {
  it("read an older rule's ecosystem as every base model of it", () => {
    const { baseModels } = rulesToStates([rule({ presentation: 'hidden', ecosystems: ['SDXL'] })]);
    expect(baseModels.has('SDXL 1.0')).toBe(true);
    expect(baseModels.has('SDXL Lightning')).toBe(true);
    expect(baseModels.has('Pony')).toBe(false);
  });

  it('gate one base model of a split family, leaving its siblings open', () => {
    const { baseModels, surfaces } = rulesToStates([
      rule({ presentation: 'hidden', ecosystems: ['Flux2Klein_9B'] }),
    ]);
    expect([...baseModels.keys()]).toEqual(['Flux.2 Klein 9B']);
    expect(baseModels.get('Flux.2 Klein 9B')?.state).toBe('hidden');
    expect(baseModels.has('Flux.2 Klein 4B')).toBe(false);
    expect(surfaces.has('Flux2Klein')).toBe(false);
  });

  // The editor writes each base model's ecosystem key alongside, for a rollback. Read here, they
  // would gate every sibling of the picked base model.
  it("ignore a rule's ecosystems once it names base models", () => {
    const { baseModels } = rulesToStates([
      rule({ presentation: 'hidden', baseModels: ['SDXL Lightning'], ecosystems: ['SDXL'] }),
    ]);
    expect([...baseModels.keys()]).toEqual(['SDXL Lightning']);
  });

  // What a rolled-back release reads: without these the rule would gate nothing there.
  it("carry each base model's ecosystem key for a release without base model targets", () => {
    expect(legacyEcosystemsOf(['SDXL Lightning', 'SDXL 1.0'])).toEqual(['SDXL']);
    expect(legacyEcosystemsOf(['Flux.2 Klein 9B'])).toEqual(['Flux2Klein_9B']);
    // A rule holding only that key, as an older release saves it, reads back to the base model.
    const unmapped = getSurfaces()
      .flatMap((s) => getSurfaceGeneratingBaseModels(s.key))
      .filter((b) => !targetBaseModels({ ecosystems: legacyEcosystemsOf([b]) }).includes(b));
    expect(unmapped).toEqual([]);
  });

  it('gate a surface only when every base model it offers is gated', () => {
    const one = rulesToStates([rule({ presentation: 'hidden', baseModels: ['SDXL Lightning'] })]);
    expect(one.surfaces.has('SDXL')).toBe(false);
    const all = rulesToStates([rule({ presentation: 'disabled', ecosystems: ['SDXL'] })]);
    expect(all.surfaces.get('SDXL')?.state).toBe('disabled');
  });
});

describe('canGenerateBlockedTargets', () => {
  it('blocks hidden base models and versions', () => {
    const blocked = canGenerateBlockedTargets([
      rule({ presentation: 'hidden', baseModels: ['Flux.1 D'], modelVersionIds: [123] }),
    ]);
    expect([...blocked.baseModels]).toEqual(['Flux.1 D']);
    expect([...blocked.versionIds]).toEqual([123]);
  });

  it('leaves disabled and members-only targets selectable', () => {
    const blocked = canGenerateBlockedTargets([
      rule({ presentation: 'disabled', ecosystems: ['SDXL'], modelVersionIds: [123] }),
      rule({ id: 'r2', presentation: 'disabled', availableTo: 'members', modelVersionIds: [456] }),
    ]);
    expect(blocked.baseModels.size + blocked.versionIds.size).toBe(0);
  });

  it('blocks nothing for an experimental rule', () => {
    const blocked = canGenerateBlockedTargets([
      rule({ presentation: 'experimental', ecosystems: ['Flux1'], modelVersionIds: [123] }),
    ]);
    expect(blocked.baseModels.size).toBe(0);
    expect(blocked.versionIds.size).toBe(0);
  });
});

// The whole point of `disabled`: the pickers keep offering it, so the form can
// say why generation is blocked instead of the item vanishing.
describe('unselectableVersionIds', () => {
  it('keeps a disabled version in the pickers and removes every other gated state', () => {
    const ids = unselectableVersionIds([
      rule({ presentation: 'disabled', modelVersionIds: [1] }),
      rule({ id: 'r2', presentation: 'hidden', modelVersionIds: [2] }),
      rule({ id: 'r3', presentation: 'disabled', availableTo: 'members', modelVersionIds: [3] }),
    ]);

    expect(ids).not.toContain(1);
    expect(ids).toEqual(expect.arrayContaining([2, 3]));
  });

  it('removes nothing for an experimental rule', () => {
    expect(
      unselectableVersionIds([rule({ presentation: 'experimental', modelVersionIds: [1] })])
    ).toEqual([]);
  });
});

describe('gatedSelectionRefusal', () => {
  it('refuses a disabled version, with the rule message appended', () => {
    const rules = [
      rule({ presentation: 'disabled', modelVersionIds: [123], message: 'Back Monday.' }),
    ];
    expect(gatedSelectionRefusal(rules, { versionIds: [5, 123] })).toBe(
      'This model version is currently unavailable. Back Monday.'
    );
  });

  it('refuses a disabled base model and workflow in their own words', () => {
    const rules = [
      rule({ presentation: 'disabled', baseModels: ['Flux.1 D'] }),
      rule({ id: 'r2', presentation: 'disabled', workflows: ['txt2img'] }),
    ];

    expect(gatedSelectionRefusal(rules, { baseModel: 'Flux.1 D' })).toBe(
      'This base model is currently unavailable.'
    );
    expect(gatedSelectionRefusal(rules, { workflow: 'txt2img' })).toBe(
      'This workflow is currently unavailable.'
    );
  });

  it("refuses a hidden version without the rule's message", () => {
    const rules = [
      rule({ presentation: 'hidden', modelVersionIds: [123], message: 'Launches Friday.' }),
    ];
    expect(gatedSelectionRefusal(rules, { versionIds: [123] })).toBe(
      'This model version is currently unavailable.'
    );
  });

  it('refuses a members-only target with the members copy', () => {
    const rules = [
      rule({ presentation: 'disabled', availableTo: 'members', modelVersionIds: [123] }),
    ];
    expect(gatedSelectionRefusal(rules, { versionIds: [123] })).toBe(
      'This model version is only available to members.'
    );
  });

  it('passes a selection no gating rule targets', () => {
    const rules = [
      rule({ presentation: 'disabled', modelVersionIds: [999] }),
      rule({ id: 'r2', presentation: 'experimental', modelVersionIds: [123] }),
    ];
    expect(
      gatedSelectionRefusal(rules, {
        baseModel: 'SDXL 1.0',
        workflow: 'txt2img',
        versionIds: [123],
      })
    ).toBeUndefined();
  });
});

describe('disabledSelectionGates', () => {
  // The client blocks whatIf + submit on these alone: every other gated state
  // is either absent from the pickers or refused by the graph.
  it('reports only the disabled targets', () => {
    const gates = disabledSelectionGates(
      [
        rule({ presentation: 'disabled', baseModels: ['Flux.1 D'] }),
        rule({ id: 'r2', presentation: 'disabled', availableTo: 'members', modelVersionIds: [1] }),
        rule({ id: 'r3', presentation: 'hidden', workflows: ['txt2img'] }),
      ],
      { baseModel: 'Flux.1 D', workflow: 'txt2img', versionIds: [1] }
    );

    expect(gates).toEqual([{ subject: 'baseModel', state: 'disabled', message: undefined }]);
  });
});

describe('UNGATEABLE_BASE_MODELS', () => {
  // A stale name would leave a build listed as a target that no submit selects.
  it('names only few-step builds', () => {
    const builds = new Set(FEW_STEP_BUILDS.map((b) => b.name));
    expect([...UNGATEABLE_BASE_MODELS].filter((b) => !builds.has(b))).toEqual([]);
  });
});
