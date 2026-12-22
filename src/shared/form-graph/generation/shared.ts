import { z } from 'zod';
import { cachedFactory, defFamily, defineGraph, rootScope, type Scope } from 'form-graph';
import {
  getDefaultBaseModel,
  getSurfaceGeneratingBaseModels,
  getSurfaceKeyFor,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import { getSurfaceStates, resolveCompatibleBaseModel } from './surface-gates';
import { ECOSYSTEM_UNAVAILABLE, gateRefusalText } from '~/shared/generation/gates';
import { getDefaultBaseModelForWorkflow } from '~/shared/generation/config/workflow-availability';

import type { GenerationCtx } from '~/shared/generation/context';

import {
  MAX_NEGATIVE_PROMPT_LENGTH,
  MAX_PROMPT_LENGTH,
  SNIPPETS,
  snippetsSchema,
  resourcesDef,
  sliderDef,
  textDef,
  type ImageEntry,
  type ResourceData,
  type SnippetsValue,
} from './defs';

/** Where the shared image/video text block is stored; `migrate-text-block.ts` moves older records here. */
export const TEXT_BLOCK_SCOPE = rootScope('text');

/** A text def's `refine` for a required field: refuses an empty or whitespace-only value. */
export const nonBlank = (message: string) => (output: z.ZodString) =>
  output.refine((v) => v.trim().length > 0, { message });

/** What the root resolved before dispatching to a per-output-type hub. */
export type RootCtx = GenerationCtx & {
  workflow: string;
  output: 'image' | 'video' | 'audio' | 'model3d';
  input: 'text' | 'image' | 'video';
};

/** Hub facts every family reads: what the outer graphs already resolved. */
export type HubCtx = { workflow: string; surface: string; baseModel: string };

/** Everything upstream of a family graph: the generation ctx plus hub ctx. */
export type FamilyExt = GenerationCtx & HubCtx;

/**
 * The tail every video family shares — trigger words, snippets, prompt, negative
 * prompt. It is an ordinary graph: its `Ext` names what it needs from
 * whatever mounts it, so `.use(textBlock)` satisfies those from the parent's
 * fields (model/resources/images) plus the parent's ext.
 *
 * Merge order is load-bearing (triggerWords → snippets → editors): the editors read
 * the first two off ctx.
 */
export type TextBlockNeeds = FamilyExt & {
  model?: ResourceData;
  resources?: ResourceData[];
  images?: ImageEntry[];
};

/**
 * `snippets.targets` registration: every text editor a graph has gets an empty target
 * slice. The editor set is static per graph, so it is baked into the value rather than
 * converged on — no evaluation-order dependence.
 *
 * It has to be baked on BOTH paths. `coerce` covers trusted `set()` writes only — the
 * lib says so — so with `coerce` alone a parse that SUPPLIED a snippets value kept
 * whatever targets the caller sent and registered no editors at all. Pinned by
 * `snippets-targets.test.ts`.
 */
const withTargets = (value: SnippetsValue, names: readonly string[]): SnippetsValue => {
  const targets = { ...(value.targets ?? {}) };
  let changed = false;
  for (const name of names) {
    if (!(name in targets)) {
      targets[name] = [];
      changed = true;
    }
  }
  return changed ? { ...value, targets } : value;
};

/**
 * The tail is parameterised because the families differ on the negative
 * prompt: LTX and most Wan versions always have one, Wan 2.1 has none, and
 * Wan 2.7 drops it on edit-video. `negativePrompt` takes a boolean or a
 * predicate over the ext.
 */
export function makeTextBlock(
  opts: {
    negativePrompt?: boolean | ((ext: TextBlockNeeds) => boolean);
    /**
     * Whether the negative prompt is a TEXT EDITOR —
     * live triggerWords + a snippets slice in meta — or a plain node with
     * neither (wan 2.7's `negativePromptNode()`).
     */
    negativePromptIsEditor?: boolean;
    /**
     * Whether that editor also REGISTERS itself in `snippets.targets`.
     * Defaults to `negativePromptIsEditor`. zimage Base is the one editor that must
     * NOT register — targets stay `{ prompt }` alone, pinned by `snippets-targets.test.ts`.
     */
    negativePromptRegistersTarget?: boolean;
    /** hi-dream-o1 has no snippets key at all. */
    snippets?: boolean;
    /** wan-image caps its negative editor at 500 chars, not the shared 6000. */
    negativePromptMaxLength?: number;
    /** grok requires a prompt on every workflow, staged images included. */
    promptAlwaysRequired?: boolean;
  } = {}
) {
  const {
    negativePrompt = true,
    negativePromptIsEditor = true,
    negativePromptRegistersTarget = negativePromptIsEditor,
    snippets: hasSnippets = true,
    negativePromptMaxLength = MAX_NEGATIVE_PROMPT_LENGTH,
    promptAlwaysRequired = false,
  } = opts;
  const hasNegative = (ext: TextBlockNeeds) =>
    typeof negativePrompt === 'function' ? negativePrompt(ext) : negativePrompt;
  // The editor set drives snippets.targets registration; a graph without a
  // negative prompt must not register one.
  const editorsFor = (ext: TextBlockNeeds) =>
    hasNegative(ext) && negativePromptRegistersTarget
      ? (['prompt', 'negativePrompt'] as const)
      : (['prompt'] as const);
  // One input schema per editor set, so the store sees a stable identity across passes.
  const snippetsInputFor = defFamily((withNegative: boolean) =>
    snippetsSchema
      .optional()
      .transform((v) =>
        v
          ? withTargets(
              v,
              withNegative ? (['prompt', 'negativePrompt'] as const) : (['prompt'] as const)
            )
          : v
      )
  );

  return (
    // One text block for every image and video family, at its own `text` address. Not the bare
    // key: a scoped `prompt` with nothing stored falls back to the bare key and writing it deletes
    // that entry, so other families' prompts would inherit, then erase, this one.
    defineGraph<TextBlockNeeds>({ scope: () => TEXT_BLOCK_SCOPE })
      .computed('triggerWords', ({ _ext }) => {
        const resources = _ext.resources ?? [];
        const all = _ext.model ? [_ext.model, ...resources] : resources;
        return all.flatMap((r) => r.trainedWords ?? []);
      })
      .field('snippets', ({ _ext }) =>
        hasSnippets && _ext.flags?.wildcards
          ? {
              ...SNIPPETS,
              default: withTargets(SNIPPETS.default as SnippetsValue, editorsFor(_ext)),
              input: snippetsInputFor(editorsFor(_ext).length === 2),
              coerce: (raw: unknown) => withTargets(raw as SnippetsValue, editorsFor(_ext)),
            }
          : null
      )
      // The editors read triggerWords/snippets from the BAG — they are this
      // graph's own fields, declared above. Meta is the text-field contract:
      // the snippets slice's PRESENCE doubles as the wildcards feature flag.
      .field('prompt', ({ triggerWords, snippets, _ext }) => {
        const required = promptAlwaysRequired || !_ext.images?.length;
        return {
          ...textDef('prompt'),
          refine: required ? nonBlank('Prompt is required') : undefined,
          meta: {
            required,
            maxLength: MAX_PROMPT_LENGTH,
            targetKey: 'prompt',
            snippets: snippets ? snippets.targets?.['prompt'] ?? [] : undefined,
            triggerWords,
          },
        };
      })
      .field('negativePrompt', ({ triggerWords, snippets, _ext }) => {
        if (!hasNegative(_ext)) return null;
        const base = textDef('negativePrompt', negativePromptMaxLength);
        // a plain (non-editor) negative prompt is not a snippet target and does
        // not track trigger words
        return {
          ...base,
          meta: {
            required: false,
            maxLength: negativePromptMaxLength,
            targetKey: 'negativePrompt',
            snippets:
              negativePromptIsEditor && snippets
                ? snippets.targets?.['negativePrompt'] ?? []
                : undefined,
            triggerWords: negativePromptIsEditor ? triggerWords : [],
          },
        };
      })
  );
}

/**
 * The per-family persistence bucket: the surface, so a surface's base models (wan versions, klein
 * variants) share settings across switches. Family graphs attach it with
 * `defineGraph({ scope: familyScope })`.
 */
export function familyScope(ext: { surface: string }): Scope {
  return ext.surface;
}

/**
 * The turbo-variant refinement: ecosystems that ship distilled and base
 * builds with different slider ranges store cfgScale/steps per MODEL VERSION,
 * so switching variants doesn't clamp values one-way.
 */
export function perModelScope(ext: { model?: unknown }): Scope | undefined {
  const id = modelIdOf(ext.model);
  // a RELATIVE segment: appended to the family bucket the graph inherits,
  // yielding a ['surface', 'model.id'] address; no model -> inherit as-is
  return id != null ? [id] : undefined;
}

/**
 * Runtime-checked narrowing for a family's derived discriminator emit: the value is one of the
 * family's served keys, typed as their literal union so `GenerationData` discriminates per arm.
 * The fallback can only fire if an unserved key reached the family — the hub dispatch prevents it.
 */
export function narrowKey<const E extends readonly string[]>(served: E, value: string): E[number] {
  return (served.includes(value) ? value : served[0]) as E[number];
}

/**
 * A model's version id from either shape it takes in ctx: the STORE keeps the
 * raw input (a bare number from remix/deep-link), parse normalizes to an
 * object — mode picks and scopes must read both.
 */
export function modelIdOf(model: unknown): number | undefined {
  if (typeof model === 'number') return model;
  if (model && typeof model === 'object') return (model as { id?: number }).id;
  return undefined;
}

/** The standard family resources field: this base model, the ctx limit. */
export const familyResources = ({ _ext }: { _ext: FamilyExt }) =>
  resourcesDef({ baseModel: _ext.baseModel, limit: _ext.limits.maxResources });

/** {@link familyResources} under a provider's own per-request cap. */
export const familyResourcesCapped =
  (cap: number) =>
  ({ _ext }: { _ext: FamilyExt }) =>
    resourcesDef({ baseModel: _ext.baseModel, limit: Math.min(_ext.limits.maxResources, cap) });

/**
 * A slider remembered per MODEL VERSION (the turbo-variant refinement) — the
 * one shape every distilled/base family repeats for cfgScale/steps.
 */
export function perModelSlider(opts: Parameters<typeof sliderDef>[0]) {
  return ({ _ext }: { _ext: { baseModel: string; model?: unknown } }) => ({
    ...sliderDef(opts),
    scope: perModelScope(_ext),
  });
}

/**
 * Version-id → mode lookup, input-tolerant (bare number or object). One
 * builder for the graphs AND the handlers, so the client graph and the server
 * handler cannot drift on which ids map to which mode.
 */
export function versionModeOf<M extends string>(
  ids: Record<M, number>,
  fallback: NoInfer<M> | ((ext: { workflow: string }) => NoInfer<M>)
): (model: unknown, ext?: { workflow: string }) => M {
  const byId = new Map<number, M>(
    (Object.entries(ids) as [M, number][]).map(([mode, id]) => [id, mode])
  );
  return (model, ext) => {
    const id = modelIdOf(model);
    const hit = id != null ? byId.get(id) : undefined;
    if (hit) return hit;
    return typeof fallback === 'function' ? fallback(ext ?? { workflow: '' }) : fallback;
  };
}

/** The common case: prompt + negative prompt. */
export const textBlock = makeTextBlock();
export const promptOnlyTextBlock = makeTextBlock({ negativePrompt: false });

/**
 * The per-output hubs' `baseModel` field schemas, memoized on what they actually depend on — the
 * workflow and the usable surfaces (`correct` redirects into them), and the gated base models (the
 * input drops hidden ones, the output refuses both). Unmemoized these rebuilt every pass, the
 * single hottest schema on the keystroke path. Meta and the default stay per-pass in `baseModelDef`.
 */
const baseModelFieldSchemas = cachedFactory(function baseModelFieldSchemas(
  workflow: string,
  hiddenBaseModels: readonly string[],
  disabledBaseModels: readonly { key: string; message?: string }[],
  usableSurfaces: readonly string[]
) {
  const hidden = new Set(hiddenBaseModels);
  const refusals = new Map<string, string>(hiddenBaseModels.map((b) => [b, ECOSYSTEM_UNAVAILABLE]));
  for (const { key, message } of disabledBaseModels)
    refusals.set(key, gateRefusalText(ECOSYSTEM_UNAVAILABLE, message));
  return {
    input: z
      .string()
      .optional()
      .transform((v) => {
        const baseModel = resolveBaseModel(v);
        // Hidden values are dropped at the boundary so a stale stored value falls back to the
        // default; disabled/memberOnly are kept so the picker can explain them, and refused on
        // output. A base model on no surface falls to the default too.
        if (!baseModel || hidden.has(baseModel) || !getSurfaceKeyFor(baseModel)) return undefined;
        return baseModel;
      }),
    output: refusals.size
      ? z.string().superRefine((v, ctx) => {
          const refusal = refusals.get(v);
          if (refusal) ctx.addIssue({ code: 'custom', message: refusal });
        })
      : z.string(),
    // On the field, not an effect keyed on `workflow`: a one-shot parse that omits `workflow` must
    // still be corrected.
    correct: (value: string) => {
      const baseModel = resolveBaseModel(value);
      // A trusted write naming no base model (a handoff link) would leave the branch no arm.
      const target = baseModel
        ? resolveCompatibleBaseModel(workflow, baseModel, usableSurfaces)
        : resolveBaseModel(usableSurfaces[0]);
      // A surface stays open while any of its base models is, so a pick can land on a hidden one.
      const open = target && hidden.has(target) ? openBaseModelOf(target, hidden) : target;
      if (!open || open === value) return undefined;
      return { value: open, reason: 'base_model_workflow_unavailable' };
    },
  };
});

/** The first base model outside `gated` on the surface of `value`: its default, then the others. */
function openBaseModelOf(value: string, gated: ReadonlySet<string>): string | undefined {
  const surface = getSurfaceKeyFor(value);
  if (!surface) return undefined;
  return [resolveBaseModel(surface), ...getSurfaceGeneratingBaseModels(surface)].find(
    (b) => b && !gated.has(b)
  );
}

/**
 * A hub's selection: a base model, from the surfaces the workflow offers, stored per output type.
 * It opens on the output type's default base model (`getDefaultBaseModel`) where the workflow
 * offers it. The hub branches on its surface (`surfaceDef`), derived from it.
 */
export function baseModelDef(ext: RootCtx, mediaType: RootCtx['output']) {
  const preferred = getSurfaceKeyFor(getDefaultBaseModel(mediaType)) ?? '';
  const {
    compatibleSurfaces,
    hiddenSurfaces,
    surfaceStates,
    hiddenBaseModels,
    disabledBaseModels,
  } = getSurfaceStates(ext.workflow, ext);
  const disabledSet = new Set(surfaceStates.map((e) => e.key));
  const usableSurfaces = disabledSet.size
    ? compatibleSurfaces.filter((key) => !disabledSet.has(key))
    : compatibleSurfaces;
  // Nothing offered: keep the workflow's own default, gated or not, so the selection stays a surface
  // this hub mounts and the output refuses it with a reason instead of another output's default.
  const defaultSurface = usableSurfaces.includes(preferred)
    ? preferred
    : usableSurfaces[0] ??
      compatibleSurfaces[0] ??
      getSurfaceKeyFor(getDefaultBaseModelForWorkflow(ext.workflow)) ??
      preferred;
  return {
    ...baseModelFieldSchemas(ext.workflow, hiddenBaseModels, disabledBaseModels, usableSurfaces),
    default:
      openBaseModelOf(
        defaultSurface,
        new Set([...hiddenBaseModels, ...disabledBaseModels.map((b) => b.key)])
      ) ?? resolveBaseModel(defaultSurface),
    scope: mediaType,
    meta: { compatibleSurfaces, hiddenSurfaces, surfaceStates, mediaType },
  };
}

const SURFACE_INPUT = z.string().optional();
const SURFACE_OUTPUT = z.string();

/**
 * The surface a hub branches on, derived from `baseModel`. A field, not a computed, so a family's
 * own derived `surface` can still take over the wire key. Store writes and adopted defaults skip
 * validation, so `correct` is what keeps it on the selection.
 */
export const surfaceDef = ({ baseModel }: { baseModel?: string }) => {
  const surface = getSurfaceKeyFor(baseModel) ?? '';
  return {
    input: SURFACE_INPUT,
    output: SURFACE_OUTPUT,
    default: surface,
    correct: (value: string | undefined) =>
      value === surface ? undefined : { value: surface, reason: 'surface_from_base_model' },
  };
};
