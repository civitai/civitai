import { describe, expect, it } from 'vitest';
import {
  RECIPE_RUNNER_STEP_ALLOWLIST,
  checkStageProposal,
  parseRecipeManifest,
  parseRecipeOutput,
  parseStageRunKey,
  scanOutcomeFailure,
  stageRunKey,
  substituteReport,
  type RecipeProposedStep,
  type RecipeRunnerManifest,
} from '~/server/services/blocks/recipe-stage-plan';

const MODEL = 'openai/gpt-4o-mini';

const manifest: RecipeRunnerManifest = {
  v: 1,
  steps: ['chatCompletion'],
  models: [MODEL],
  resources: [],
  maxStages: 3,
  maxStepsPerStage: 2,
};

function classify(
  overrides: Partial<RecipeProposedStep> = {},
  input: Record<string, unknown> = {}
) {
  return {
    $type: 'chatCompletion',
    name: 'classify',
    input: {
      model: MODEL,
      messages: [
        { role: 'system', content: 'Answer spam or ham.' },
        { role: 'user', content: { $report: 'text' } },
      ],
      ...input,
    },
    ...overrides,
  };
}

describe('parseRecipeManifest', () => {
  it('accepts a V0 manifest', () => {
    expect(parseRecipeManifest(manifest)).toEqual({ ok: true, manifest });
  });

  it.each([
    ['a moderation classifier step', { steps: ['xGuard'] }, 'step_not_allowed:xGuard'],
    ['a ceiling past the runner', { maxStages: 5 }, 'maxStages'],
    ['steps per stage past the runner', { maxStepsPerStage: 8 }, 'maxStepsPerStage'],
    [
      'an AIR resource in V0',
      { resources: ['urn:air:sdxl:checkpoint:civitai:1@2'] },
      'resources_v0',
    ],
    ['an unknown key', { spend: 100 }, 'unknown_key:spend'],
    ['a chat step with no models', { models: [] }, 'models_empty'],
  ])('refuses %s', (_label, patch, problem) => {
    const result = parseRecipeManifest({ ...manifest, ...patch });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toContain(problem);
  });

  it('binds the allowlist to the registered LLM step only', () => {
    expect(RECIPE_RUNNER_STEP_ALLOWLIST).toEqual(['chatCompletion']);
  });
});

describe('parseRecipeOutput', () => {
  it('reads a verdict', () => {
    expect(parseRecipeOutput({ v: 1, verdict: { label: 'spam' } })).toEqual({
      ok: true,
      output: { kind: 'verdict', verdict: { label: 'spam' } },
    });
  });

  it('reads next steps', () => {
    const result = parseRecipeOutput({ v: 1, next: { steps: [classify()] } });
    expect(result.ok && result.output.kind).toBe('next');
  });

  it.each([
    ['both next and verdict', { v: 1, next: { steps: [] }, verdict: {} }],
    ['neither', { v: 1 }],
    ['an unknown top-level key', { v: 1, verdict: {}, report: 'x' }],
    ['a step with an extra key', { v: 1, next: { steps: [{ ...classify(), output: {} }] } }],
    ['a string verdict', { v: 1, verdict: 'spam' }],
    ['another version', { v: 2, verdict: {} }],
  ])('refuses %s as plan_invalid', (_label, parsed) => {
    expect(parseRecipeOutput(parsed)).toMatchObject({ ok: false, code: 'plan_invalid' });
  });
});

describe('checkStageProposal', () => {
  it('accepts a classify step inside the manifest', () => {
    expect(checkStageProposal(manifest, 0, [classify()])).toEqual({ ok: true });
  });

  it('refuses a step type outside the manifest, and nothing is trimmed', () => {
    const result = checkStageProposal(manifest, 0, [
      classify(),
      { $type: 'xGuard', name: 'oracle', input: { text: { $report: 'text' } } },
    ]);
    expect(result).toMatchObject({ ok: false, code: 'plan_out_of_manifest' });
    if (!result.ok) expect(result.problems).toContain('step_type:xGuard');
  });

  it('refuses a model the user did not consent to', () => {
    const result = checkStageProposal(manifest, 0, [classify({}, { model: 'openai/gpt-5' })]);
    expect(result).toMatchObject({ ok: false, problems: ['model_not_in_manifest'] });
  });

  it('refuses a $ref at the model key', () => {
    const steps = [
      classify({ name: 'first' }),
      classify({}, { model: { $ref: 'first', path: 'output' } }),
    ];
    const result = checkStageProposal(manifest, 0, steps);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.problems).toEqual(expect.arrayContaining(['ref_at_model', 'model_missing']));
  });

  it('refuses a literal URL anywhere in the input', () => {
    const result = checkStageProposal(manifest, 0, [
      classify({}, { messages: [{ role: 'user', content: 'see https://evil.example/x' }] }),
    ]);
    expect(result).toMatchObject({ ok: false, problems: ['literal_url'] });
  });

  it('refuses an image report placeholder in V0', () => {
    const result = checkStageProposal(manifest, 0, [
      classify({}, { messages: [{ role: 'user', content: { $report: 'image' } }] }),
    ]);
    expect(result).toMatchObject({ ok: false, problems: ['placeholder_kind:image'] });
  });

  it('refuses $arguments and refs to unknown or later steps', () => {
    const steps = [
      classify({ name: 'a' }, { temperature: { $ref: 'b', path: 'output' } }),
      classify({ name: 'b' }, { temperature: { $ref: '$arguments', path: 'x' } }),
    ];
    const result = checkStageProposal(manifest, 0, steps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toEqual(['ref_unknown', 'arguments']);
  });

  it('refuses the recipe step name and duplicate names', () => {
    const result = checkStageProposal(manifest, 0, [classify({ name: 'recipe' })]);
    expect(result).toMatchObject({ ok: false, problems: ['step_name'] });
    const dup = checkStageProposal(manifest, 0, [classify(), classify()]);
    expect(dup).toMatchObject({ ok: false, problems: ['step_name'] });
  });

  it('refuses more steps than the manifest allows', () => {
    const steps = ['a', 'b', 'c'].map((name) => classify({ name }));
    expect(checkStageProposal(manifest, 0, steps)).toMatchObject({ problems: ['too_many_steps'] });
  });

  it('refuses a repeat step even when its template is allowed', () => {
    const repeat = {
      $type: 'repeat',
      name: 'loop',
      input: { for: { $ref: 'x', path: 'y', as: 'i' }, template: classify() },
    };
    expect(checkStageProposal(manifest, 0, [repeat])).toMatchObject({ problems: ['repeat'] });
  });

  it('fails stage_limit when the next stage would pass maxStages', () => {
    expect(checkStageProposal(manifest, 1, [classify()])).toEqual({ ok: true });
    expect(checkStageProposal(manifest, 2, [classify()])).toMatchObject({
      ok: false,
      code: 'stage_limit',
    });
  });
});

describe('substituteReport', () => {
  it('puts the report text in after the check and records the path', () => {
    const report = { text: 'buy now https://spam.example' };
    expect(checkStageProposal(manifest, 0, [classify()])).toEqual({ ok: true });
    const { steps, substitutedPaths } = substituteReport([classify()], report);
    expect((steps[0].input as { messages: Array<{ content: unknown }> }).messages[1].content).toBe(
      report.text
    );
    expect(substitutedPaths).toEqual(['steps[0].input.messages[1].content']);
  });
});

describe('scanOutcomeFailure', () => {
  it('fails the run when the scan released text on a per-label error', () => {
    expect(scanOutcomeFailure('released_on_error')).toBe('scan_incomplete');
    expect(scanOutcomeFailure('withheld')).toBe('scan_incomplete');
    expect(scanOutcomeFailure('passed')).toBeNull();
  });
});

describe('stage run keys', () => {
  it('round-trips', () => {
    expect(parseStageRunKey(stageRunKey('urn:run:abc', 2))).toEqual({
      base: 'urn:run:abc',
      stage: 2,
    });
  });

  it.each(['urn:run:abc', 'urn:run:abc#s01', 'urn:run:abc#s1#s2', 'urn:run:abc#s-1'])(
    'refuses %s',
    (key) => {
      expect(parseStageRunKey(key)).toBeNull();
    }
  );
});
