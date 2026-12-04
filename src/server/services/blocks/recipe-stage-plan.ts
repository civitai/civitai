// Recipe runner, recipe bindings: what a recipe may declare and propose, checked before any stage spends.
// Import-free apart from `workflow-graph` (itself import-free), so the same checks run in the browser demo.
//
// A recipe-run is up to `maxStages` stages. Each stage is one workflow the runner builds: the steps the
// recipe proposed at the stage before, then the recipe's own wasm step. The recipe's output is
// `{v:1, next:{steps}}` or `{v:1, verdict}`. The runner checks every proposal against the recipe's
// declared manifest (which the user consented to) before it submits anything, and fails the run on any
// miss: it never trims a proposal and continues.

import {
  WORKFLOW_ARGUMENTS_REF,
  WORKFLOW_RESERVED_STEP_NAME,
  collectBlockStepTypes,
  isRepeatStepType,
} from '~/server/services/blocks/workflow-graph';

/**
 * The step types a recipe may propose in V0 (Moderation Lead ruling, 2026-12-04): the registry's LLM text
 * step only, under its `textOutput` posture. Moderation classifiers (xGuard, shieldstral,
 * promptModeration) stay out: letting recipe authors call them hands them an oracle on our labels.
 * Widening needs a new ruling, and a new step type means a new manifest, so a new consent.
 */
export const RECIPE_RUNNER_STEP_ALLOWLIST: readonly string[] = ['chatCompletion'];

/** Runner ceilings. 7 proposed steps + the recipe's own step = `WORKFLOW_MAX_STEPS` (8). */
export const RECIPE_MAX_STAGES = 4;
export const RECIPE_MAX_STEPS_PER_STAGE = 7;

/** The name of the runner-built recipe step in every stage; a proposal may not take it. */
export const RECIPE_STEP_NAME = 'recipe';

export type RecipeRunnerManifest = {
  v: 1;
  /** Step `$type`s the recipe may propose; a subset of `RECIPE_RUNNER_STEP_ALLOWLIST`. */
  steps: string[];
  /** Provider model ids a `chatCompletion` step may name (its `model` is never an AIR). */
  models: string[];
  /** Model AIRs a step may name. Empty in V0: no allowed step takes one. */
  resources: string[];
  maxStages: number;
  maxStepsPerStage: number;
};

export type RecipeProposedStep = { $type: string; name: string; input: unknown };

/** Run failure codes, logged with codes only (never the recipe's output). */
export type RecipeRunFailCode =
  | 'manifest_invalid'
  | 'plan_invalid'
  | 'plan_out_of_manifest'
  | 'stage_limit'
  | 'scan_incomplete';

export type ManifestResult =
  | { ok: true; manifest: RecipeRunnerManifest }
  | { ok: false; code: 'manifest_invalid'; problems: string[] };

export type RecipeOutput =
  | { kind: 'next'; steps: RecipeProposedStep[] }
  | { kind: 'verdict'; verdict: Record<string, unknown> };

export type OutputResult =
  | { ok: true; output: RecipeOutput }
  | { ok: false; code: 'plan_invalid'; problems: string[] };

export type ProposalResult =
  | { ok: true }
  | { ok: false; code: 'plan_out_of_manifest' | 'stage_limit'; problems: string[] };

const STEP_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** Report placeholders. V0 is text reports only: no vision model is registered for the LLM step. */
const REPORT_PLACEHOLDER_KEY = '$report';
const REPORT_PLACEHOLDER_KINDS: ReadonlySet<string> = new Set(['text']);
/** Keys whose value names a model or resource; a `$ref` or placeholder there is refused. */
const MODEL_KEYS: ReadonlySet<string> = new Set([
  'model',
  'models',
  'resource',
  'resources',
  'air',
]);
/**
 * A literal that a fetcher could follow. The recipe never writes report content or URLs: the runner
 * substitutes the report itself, so any of these in a proposal fails the run.
 */
const URL_LIKE = /(?:\b[a-z][a-z0-9+.-]{1,15}:\/\/|\bdata:|\bwww\.|\bjavascript:|\bblob:)/i;
const INPUT_DEPTH_MAX = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function uniqueStrings(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v.length > 0))
    return null;
  return new Set(value).size === value.length ? (value as string[]) : null;
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Reads the `runner` manifest from a recipe@v2 definition. Strict: an unknown key, a step type outside
 * the runner allowlist, a ceiling past the runner's, or a non-empty `resources` in V0 refuses it, and so
 * refuses the consent.
 */
export function parseRecipeManifest(raw: unknown): ManifestResult {
  const problems: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, code: 'manifest_invalid', problems: ['not_object'] };
  const allowedKeys = ['v', 'steps', 'models', 'resources', 'maxStages', 'maxStepsPerStage'];
  for (const key of Object.keys(raw))
    if (!allowedKeys.includes(key)) problems.push(`unknown_key:${key}`);
  if (raw.v !== 1) problems.push('version');
  const steps = uniqueStrings(raw.steps);
  if (!steps || steps.length === 0) problems.push('steps');
  else
    for (const type of steps)
      if (!RECIPE_RUNNER_STEP_ALLOWLIST.includes(type)) problems.push(`step_not_allowed:${type}`);
  const models = uniqueStrings(raw.models ?? []);
  if (!models) problems.push('models');
  else for (const model of models) if (!MODEL_ID_PATTERN.test(model)) problems.push('model_id');
  if (steps?.includes('chatCompletion') && models?.length === 0) problems.push('models_empty');
  const resources = uniqueStrings(raw.resources ?? []);
  if (!resources || resources.length > 0) problems.push('resources_v0');
  if (!intIn(raw.maxStages, 1, RECIPE_MAX_STAGES)) problems.push('maxStages');
  if (!intIn(raw.maxStepsPerStage, 1, RECIPE_MAX_STEPS_PER_STAGE))
    problems.push('maxStepsPerStage');
  if (problems.length > 0) return { ok: false, code: 'manifest_invalid', problems };
  return {
    ok: true,
    manifest: {
      v: 1,
      steps: steps as string[],
      models: models as string[],
      resources: [],
      maxStages: raw.maxStages as number,
      maxStepsPerStage: raw.maxStepsPerStage as number,
    },
  };
}

/** Reads the recipe step's `parsed` output: `{v:1, next:{steps}}` or `{v:1, verdict}`, nothing else. */
export function parseRecipeOutput(parsed: unknown): OutputResult {
  const invalid = (problem: string): OutputResult => ({
    ok: false,
    code: 'plan_invalid',
    problems: [problem],
  });
  if (!isPlainObject(parsed)) return invalid('not_object');
  if (parsed.v !== 1) return invalid('version');
  const hasNext = 'next' in parsed;
  const hasVerdict = 'verdict' in parsed;
  if (hasNext === hasVerdict) return invalid('next_xor_verdict');
  if (Object.keys(parsed).some((key) => key !== 'v' && key !== 'next' && key !== 'verdict'))
    return invalid('unknown_key');
  if (hasVerdict) {
    if (!isPlainObject(parsed.verdict)) return invalid('verdict_shape');
    return { ok: true, output: { kind: 'verdict', verdict: parsed.verdict } };
  }
  const next = parsed.next;
  if (!isPlainObject(next) || !Array.isArray(next.steps) || Object.keys(next).length !== 1)
    return invalid('next_shape');
  const steps: RecipeProposedStep[] = [];
  for (const step of next.steps) {
    if (!isPlainObject(step) || typeof step.$type !== 'string' || typeof step.name !== 'string')
      return invalid('step_shape');
    if (Object.keys(step).some((key) => key !== '$type' && key !== 'name' && key !== 'input'))
      return invalid('step_key');
    steps.push({ $type: step.$type, name: step.name, input: step.input });
  }
  return { ok: true, output: { kind: 'next', steps } };
}

function isReportPlaceholder(value: Record<string, unknown>): boolean {
  return REPORT_PLACEHOLDER_KEY in value;
}

/**
 * Walks one proposed step's input. Placeholders are still unresolved here, so nothing the reported user
 * wrote can make a proposal pass or fail.
 */
function inputProblems(input: unknown, stepNames: ReadonlySet<string>, problems: string[]): void {
  const walk = (value: unknown, key: string | null, depth: number): void => {
    if (depth > INPUT_DEPTH_MAX) {
      problems.push('input_depth');
      return;
    }
    if (typeof value === 'string') {
      if (URL_LIKE.test(value)) problems.push('literal_url');
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;
    if (isReportPlaceholder(value)) {
      const kind = value[REPORT_PLACEHOLDER_KEY];
      if (Object.keys(value).length !== 1 || typeof kind !== 'string')
        problems.push('placeholder_shape');
      else if (!REPORT_PLACEHOLDER_KINDS.has(kind)) problems.push(`placeholder_kind:${kind}`);
      if (key !== null && MODEL_KEYS.has(key)) problems.push('placeholder_at_model');
      return;
    }
    if ('$ref' in value) {
      if (key !== null && MODEL_KEYS.has(key)) problems.push('ref_at_model');
      if (value.$ref === WORKFLOW_ARGUMENTS_REF) problems.push('arguments');
      else if (typeof value.$ref !== 'string' || !stepNames.has(value.$ref))
        problems.push('ref_unknown');
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (childKey === '$ref') continue;
      walk(child, childKey, depth + 1);
    }
  };
  walk(input, null, 0);
}

/**
 * Checks the steps a recipe proposed at stage `stage` (0-based) for stage `stage + 1`, against the
 * manifest the user consented to. Fail closed: any miss refuses the whole proposal, and the run fails
 * with the returned code. Run on the proposal with placeholders unresolved, before substitution.
 */
export function checkStageProposal(
  manifest: RecipeRunnerManifest,
  stage: number,
  steps: readonly RecipeProposedStep[]
): ProposalResult {
  if (stage + 1 >= manifest.maxStages)
    return {
      ok: false,
      code: 'stage_limit',
      problems: [`stage_${stage + 1}_of_${manifest.maxStages}`],
    };
  const problems: string[] = [];
  if (steps.length === 0) problems.push('no_steps');
  if (steps.length > Math.min(manifest.maxStepsPerStage, RECIPE_MAX_STEPS_PER_STAGE))
    problems.push('too_many_steps');
  const names = new Set<string>();
  for (const step of steps) {
    if (
      !STEP_NAME_PATTERN.test(step.name) ||
      step.name === RECIPE_STEP_NAME ||
      step.name === WORKFLOW_RESERVED_STEP_NAME ||
      names.has(step.name)
    )
      problems.push('step_name');
    names.add(step.name);
  }
  for (const step of steps) {
    if (isRepeatStepType(step.$type)) {
      problems.push('repeat');
      continue;
    }
    const types = collectBlockStepTypes(step.$type, step.input);
    if (!types) {
      problems.push('step_unreadable');
      continue;
    }
    for (const type of types)
      if (!manifest.steps.includes(type) || !RECIPE_RUNNER_STEP_ALLOWLIST.includes(type))
        problems.push(`step_type:${type}`);
    if (step.$type === 'chatCompletion') {
      const model = isPlainObject(step.input) ? step.input.model : undefined;
      if (typeof model !== 'string') problems.push('model_missing');
      else if (!manifest.models.includes(model)) problems.push('model_not_in_manifest');
    }
    // Earlier steps of this stage only: a step may read a sibling's output, never its own or a later one.
    const before = new Set(steps.slice(0, steps.indexOf(step)).map((s) => s.name));
    inputProblems(step.input, before, problems);
  }
  if (problems.length > 0) return { ok: false, code: 'plan_out_of_manifest', problems };
  return { ok: true };
}

export type RecipeReport = { text: string };

/**
 * Substitutes the report into checked steps. Returns the built steps and the paths it wrote, which the
 * submit-time resource walker skips, so a report whose text is a bare link or a model token cannot force
 * a refusal after an earlier stage was paid.
 */
export function substituteReport(
  steps: readonly RecipeProposedStep[],
  report: RecipeReport
): { steps: RecipeProposedStep[]; substitutedPaths: string[] } {
  const substitutedPaths: string[] = [];
  const replace = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => replace(item, `${path}[${i}]`));
    if (!isPlainObject(value)) return value;
    if (isReportPlaceholder(value) && value[REPORT_PLACEHOLDER_KEY] === 'text') {
      substitutedPaths.push(path);
      return report.text;
    }
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, replace(v, `${path}.${k}`)])
    );
  };
  return {
    steps: steps.map((step, i) => ({ ...step, input: replace(step.input, `steps[${i}].input`) })),
    substitutedPaths,
  };
}

/**
 * The output scan of a `chatCompletion` step, as the read boundary reports it. The step's posture
 * releases text when a per-label scan errors; the recipe path refuses that (Moderation Lead,
 * 2026-12-04): such an output fails the run `scan_incomplete`, so no verdict rests on unscanned text.
 */
export type ChatScanOutcome = 'passed' | 'withheld' | 'released_on_error';

export function scanOutcomeFailure(outcome: ChatScanOutcome): 'scan_incomplete' | null {
  return outcome === 'passed' ? null : 'scan_incomplete';
}

/** Stage k's run key is `<base>#s<k>`; the mint derives parent and stage from it, never the caller. */
const STAGE_KEY = /^(.+)#s(0|[1-9][0-9]?)$/;

export function stageRunKey(base: string, stage: number): string {
  return `${base}#s${stage}`;
}

export function parseStageRunKey(runKey: string): { base: string; stage: number } | null {
  const match = STAGE_KEY.exec(runKey);
  if (!match || match[1].includes('#s')) return null;
  return { base: match[1], stage: Number(match[2]) };
}
