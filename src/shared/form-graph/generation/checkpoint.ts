import { z } from 'zod';
import type { FieldDef } from 'form-graph';
import {
  getGenerationSettings,
  getSurfaceKeyFor,
  isModelLocked,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import { rulesToStates, unselectableVersionIds } from '~/shared/generation/gates';
import type { GenerationCtx } from '~/shared/generation/context';
import {
  getResourceSelectOptions,
  resourceSchema,
  type CheckpointMeta,
  type ResourceData,
} from './defs';
import type { ModelType } from '~/shared/utils/prisma/enums';

export type VersionOption = {
  label: string;
  value: number;
  /** Base model name for this version (a pick moves the selection to it) */
  baseModel?: string;
  /** Child options shown when this option is selected */
  children?: VersionGroup;
  /** Shows a "New" badge on the option until this date. */
  newUntil?: Date;
};

export type VersionGroup = {
  /** Optional label for this level of the selector (e.g., "Precision", "Variant") */
  label?: string;
  /** Available options at this level */
  options: VersionOption[];
};

/** Collect all version IDs from a VersionGroup (including nested children). */
export function getAllVersionIds(group: VersionGroup): Set<number> {
  const ids = new Set<number>();
  function collect(g: VersionGroup) {
    for (const opt of g.options) {
      ids.add(opt.value);
      if (opt.children) collect(opt.children);
    }
  }
  collect(group);
  return ids;
}

/**
 * Returns a copy of `group` with any option whose `value` is in `hiddenIds`
 * removed. Recurses into `children`; a parent option is dropped when all of
 * its children are hidden, and a parent whose own `value` is hidden is
 * rewritten to point at the first remaining child so selecting the parent
 * doesn't land on a gated ID. Returns `undefined` when every option is gated.
 */
export function filterVersionGroup(
  group: VersionGroup,
  hiddenIds: number[]
): VersionGroup | undefined {
  if (hiddenIds.length === 0) return group;
  const options: VersionOption[] = [];
  for (const opt of group.options) {
    if (opt.children) {
      const filteredChildren = filterVersionGroup(opt.children, hiddenIds);
      if (!filteredChildren) continue;
      const value = hiddenIds.includes(opt.value) ? filteredChildren.options[0]!.value : opt.value;
      options.push({ ...opt, value, children: filteredChildren });
    } else if (!hiddenIds.includes(opt.value)) {
      options.push(opt);
    }
  }
  if (options.length === 0) return undefined;
  return { ...group, options };
}

/**
 * The shared checkpoint field. Three things affect the VALUE, and all three are
 * `correct` policies rather than silent rewrites, so each leaves a note the
 * server's substitution metric can read:
 *
 * - the locked substitution — an id outside a model-locked family's visible list
 *   becomes that workflow's default,
 * - the cross-surface reset — a model from another surface becomes this base model's
 *   default,
 * - the default itself (the base model's default version).
 *
 * The base model/workflow-SWITCHING behaviour is not here: those are rules, and
 * they live on the hub and the family graph that mounts this definition.
 */

// Static schema pair — the def object itself is rebuilt per pass (cheap), while
// everything ext-dependent (the locked substitution, the gate-rule exclusions) lives
// in `correct`/`meta`, whose per-pass closure may safely capture the request-scoped
// ext. Never move that into a cached schema: a cached closure would answer every
// later request from the FIRST request's gate rules.
const CHECKPOINT_INPUT = z
  .union([
    z.number().transform((id) => ({ id })),
    z.looseObject({ id: z.number(), baseModel: z.string().optional() }),
  ])
  .optional()
  .transform((val) => {
    if (!val) return undefined;
    if (!('model' in val) || !val.model) {
      return { ...val, model: { type: 'Checkpoint' } };
    }
    return val;
  });
const CHECKPOINT_OUTPUT = resourceSchema.optional();

export function checkpointDef(opts: {
  baseModel: string;
  workflow: string;
  ext: GenerationCtx;
  versions?: VersionGroup;
  defaultModelId?: number;
  modelLocked?: boolean;
  /**
   * Unlocked families make the SURFACE follow a cross-surface model rather than resetting the
   * model to the default. Set this and derive the effective surface from the model in the family
   * (an `emit: 'surface'` computed) instead of correcting the model.
   */
  modelWins?: boolean;
}) {
  const { baseModel, ext, versions, defaultModelId } = opts;
  // Only a surface's default base model names a checkpoint; its siblings start on that one.
  const surfaceDefault = resolveBaseModel(getSurfaceKeyFor(baseModel));
  const baseModelDefault =
    getGenerationSettings(baseModel)?.defaultVersionId ??
    (surfaceDefault ? getGenerationSettings(surfaceDefault)?.defaultVersionId : undefined) ??
    undefined;
  const modelLocked = opts.modelLocked ?? isModelLocked(baseModel);

  // A `disabled` version stays in the picker and is refused at whatIf/submit
  // instead; see `unselectableVersionIds`.
  const ruleVersionIds = unselectableVersionIds(ext.gateRules ?? []);
  const visibleVersions =
    versions && ruleVersionIds.length ? filterVersionGroup(versions, ruleVersionIds) : versions;
  const validVersionIds = visibleVersions ? getAllVersionIds(visibleVersions) : undefined;

  // A default the user is gated from (hidden, disabled or members-only) gives way to the base
  // model's default, then to the first version they can pick, so `correct` never lands them on one
  // they cannot use.
  const gatedVersionIds = rulesToStates(ext.gateRules ?? []).modelVersionIds;
  const requestedDefault = defaultModelId ?? baseModelDefault;
  const modelVersionId =
    requestedDefault !== undefined && gatedVersionIds.has(requestedDefault)
      ? [baseModelDefault, ...(validVersionIds ?? [])].find(
          (id) => id !== undefined && !gatedVersionIds.has(id)
        ) ?? requestedDefault
      : requestedDefault;

  return {
    input: CHECKPOINT_INPUT,
    output: CHECKPOINT_OUTPUT,
    default: modelVersionId
      ? ({ id: modelVersionId, model: { type: 'Checkpoint' } } as ResourceData)
      : undefined,
    meta: (value) => ({
      options: {
        canGenerate: true,
        resources: getResourceSelectOptions(baseModel, ['Checkpoint'] as ModelType[]).map((r) => ({
          ...r,
          partialSupport: [],
        })),
        excludeIds: value ? [value.id] : [],
      },
      modelLocked,
      versions: visibleVersions,
      defaultModelId: modelVersionId,
    }),
    correct: (value) => {
      // An unknown version on a model-locked family swaps to the locked default.
      // The `locked_default` note is the server's only record of that:
      // `substitutionsFromNotes` turns it into the substitution metric, so a caller
      // billed for model A and given model B can find out.
      if (modelLocked && modelVersionId && value && value.id !== modelVersionId) {
        if (!validVersionIds?.has(value.id)) {
          return {
            value: { id: modelVersionId, model: { type: 'Checkpoint' } } as ResourceData,
            reason: 'locked_default',
            detail: { baseModel, requested: value.id },
          };
        }
      }
      // A model from another surface resets to this base model's default. The
      // workflow-version reset is separate and applies only to graphs configured
      // with `workflowVersions` — not the video ones.
      if (opts.modelWins) return undefined;
      if (!value?.baseModel || !modelVersionId) return undefined;
      const modelSurface = getSurfaceKeyFor(value.baseModel);
      if (!modelSurface || modelSurface === getSurfaceKeyFor(baseModel)) return undefined;
      return {
        value: { id: modelVersionId, model: { type: 'Checkpoint' } } as ResourceData,
        reason: 'surface_mismatch',
        detail: { baseModel, modelBaseModel: value.baseModel },
      };
    },
  } satisfies FieldDef<ResourceData | undefined, CheckpointMeta>;
}
