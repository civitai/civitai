import { z } from 'zod';
import { cachedFactory, defFamily, defineGraph, rootScope, type Scope } from 'form-graph';
import { ecosystemByKey, getEcosystemGroupByKey } from '~/shared/constants/basemodel.constants';
import { resolveBaseModel } from '@civitai/shared/basemodel2';
import { familyKeyFor } from './base-model';
import { getEcosystemStates, resolveCompatibleEcosystem } from './ecosystem-gates';
import { ECOSYSTEM_UNAVAILABLE, gateRefusalText } from '~/shared/generation/gates';

import type { GenerationCtx } from '~/shared/generation/context';
import {
  MAX_NEGATIVE_PROMPT_LENGTH,
  SNIPPETS,
  snippetsSchema,
  resourcesDef,
  sliderDef,
  textDef,
  type ImageEntry,
  type ResourceData,
  type SnippetsValue,
} from './defs';

/** What the root resolved before dispatching to a per-output-type hub. */
export type RootCtx = GenerationCtx & {
  workflow: string;
  output: 'image' | 'video' | 'audio' | 'model3d';
  input: 'text' | 'image' | 'video';
};

/** Hub facts every family reads: what the outer graphs already resolved. */
export type HubCtx = { workflow: string; ecosystem: string };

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
    // The text block is stored globally — detach from whatever family
    // bucket this mounts under
    defineGraph<TextBlockNeeds>({ scope: () => rootScope() })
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
          refine: required
            ? (output: z.ZodString) =>
                output.refine((v) => v.trim().length > 0, { message: 'Prompt is required' })
            : undefined,
          meta: {
            required,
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
 * The per-family persistence bucket:
 * grouped ecosystems (wan versions, klein variants) share their group id so
 * settings survive version switches; standalone ecosystems get their own key.
 * Family graphs attach it with `defineGraph({ scope: familyScope })`.
 */
export function familyScope(ext: { ecosystem: string }): Scope {
  return getEcosystemGroupByKey(ext.ecosystem)?.id ?? ext.ecosystem;
}

/**
 * The turbo-variant refinement: ecosystems that ship distilled and base
 * builds with different slider ranges store cfgScale/steps per MODEL VERSION,
 * so switching variants doesn't clamp values one-way.
 */
export function perModelScope(ext: { model?: unknown }): Scope | undefined {
  const id = modelIdOf(ext.model);
  // a RELATIVE segment: appended to the family bucket the graph inherits,
  // yielding an ['ecosystem', 'model.id'] address; no model -> inherit as-is
  return id != null ? [id] : undefined;
}

/**
 * Runtime-checked narrowing for a multi-ecosystem family's `effectiveEcosystem`
 * emit: the value is one of the family's served keys, typed as their literal
 * union so `GenerationData` discriminates per arm. The fallback can only fire
 * if an unserved ecosystem reached the family — the hub dispatch prevents it.
 */
export function narrowEcosystem<const E extends readonly string[]>(
  served: E,
  value: string
): E[number] {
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

/** The standard family resources field: this ecosystem, the ctx limit. */
export const familyResources = ({ _ext }: { _ext: FamilyExt }) =>
  resourcesDef({ ecosystem: _ext.ecosystem, limit: _ext.limits.maxResources });

/**
 * A slider remembered per MODEL VERSION (the turbo-variant refinement) — the
 * one shape every distilled/base family repeats for cfgScale/steps.
 */
export function perModelSlider(opts: Parameters<typeof sliderDef>[0]) {
  return ({ _ext }: { _ext: { ecosystem: string; model?: unknown } }) => ({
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
 * workflow (`correct` redirects unsupported selections) and the hidden/disabled/usable sets of
 * family keys (the output refuses the first two, `correct` redirects into the third). Unmemoized
 * these rebuilt every pass, the single hottest schema on the keystroke path. Meta and the default
 * stay per-pass in `baseModelDef`.
 */
const baseModelFieldSchemas = cachedFactory(function baseModelFieldSchemas(
  workflow: string,
  hiddenEcosystems: readonly string[],
  disabled: readonly { key: string; message?: string }[],
  usableEcosystems: readonly string[]
) {
  const hiddenSet = new Set(hiddenEcosystems);
  const disabledRefusals = new Map(
    disabled.map((e) => [e.key, gateRefusalText(ECOSYSTEM_UNAVAILABLE, e.message)])
  );
  const familyOf = (v: string) => familyKeyFor(v) ?? '';
  return {
    input: z
      .string()
      .optional()
      .transform((v) => {
        const baseModel = resolveBaseModel(v);
        if (!baseModel) return undefined;
        // Hidden values are dropped at the boundary so a stale stored value falls back to the
        // default; disabled/memberOnly are kept so the picker can explain them, and refused on
        // output. A base model with no arm falls to the default too.
        const family = familyOf(baseModel);
        if (!ecosystemByKey.has(family) || hiddenSet.has(family)) return undefined;
        return baseModel;
      }),
    output:
      hiddenSet.size || disabledRefusals.size
        ? z.string().superRefine((v, ctx) => {
            const family = familyOf(v);
            const refusal = hiddenSet.has(family)
              ? ECOSYSTEM_UNAVAILABLE
              : disabledRefusals.get(family);
            if (refusal) ctx.addIssue({ code: 'custom', message: refusal });
          })
        : z.string(),
    // On the field, not an effect keyed on `workflow`: a one-shot parse that omits `workflow` must
    // still be corrected.
    correct: (value: string) => {
      const baseModel = resolveBaseModel(value) ?? value;
      const family = familyOf(baseModel);
      // A trusted write naming no base model (a handoff link) would leave the branch no arm.
      const target = ecosystemByKey.has(family)
        ? resolveCompatibleEcosystem(workflow, family, usableEcosystems)
        : usableEcosystems[0] ?? family;
      if (target !== family)
        return {
          value: resolveBaseModel(target) ?? baseModel,
          reason: 'ecosystem_workflow_unavailable',
        };
      // A store write skips the input, so an ecosystem key written here is resolved here.
      return baseModel === value
        ? undefined
        : { value: baseModel, reason: 'ecosystem_key_as_base_model' };
    },
  };
});

/**
 * A hub's selection: a base model, chosen from the ecosystems the workflow offers (the constants,
 * until the cutover) and stored per output type. The hub branches on its family key (`ecosystem`),
 * derived from it.
 */
export function baseModelDef(
  ext: RootCtx,
  mediaType: RootCtx['output'],
  { preferred, fallback = preferred }: { preferred: string; fallback?: string }
) {
  const { compatibleEcosystems, hiddenEcosystems, ecosystemStates } = getEcosystemStates(
    ext.workflow,
    ext
  );
  const disabledSet = new Set(ecosystemStates.map((e) => e.key));
  const usableEcosystems = disabledSet.size
    ? compatibleEcosystems.filter((key) => !disabledSet.has(key))
    : compatibleEcosystems;
  const defaultEcosystem = usableEcosystems.includes(preferred)
    ? preferred
    : usableEcosystems[0] ?? compatibleEcosystems[0] ?? fallback;
  return {
    ...baseModelFieldSchemas(ext.workflow, hiddenEcosystems, ecosystemStates, usableEcosystems),
    default: resolveBaseModel(defaultEcosystem),
    scope: mediaType,
    meta: { compatibleEcosystems, hiddenEcosystems, ecosystemStates, mediaType },
  };
}

const FAMILY_INPUT = z.string().optional();
const FAMILY_OUTPUT = z.string();

/**
 * The family key a hub branches on (`ecosystem`), derived from `baseModel`. A field, not a computed,
 * so a family's own derived `ecosystem` can still take over the wire key. Store writes and adopted
 * defaults skip validation, so `correct` is what keeps it on the selection.
 */
export const familyKeyDef = ({ baseModel }: { baseModel?: string }) => {
  const family = familyKeyFor(baseModel) ?? '';
  return {
    input: FAMILY_INPUT,
    output: FAMILY_OUTPUT,
    default: family,
    correct: (value: string | undefined) =>
      value === family ? undefined : { value: family, reason: 'ecosystem_from_base_model' },
  };
};
