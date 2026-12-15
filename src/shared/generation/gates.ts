/**
 * Generation gating — rules model.
 *
 * A `GateRule` is ONE named gate — *who* it applies to (`availableTo`) and *how* a
 * gated item is presented (`presentation`) — with any number of targets
 * (base models / workflows / model-version IDs) attached. It replaces the sparse
 * matrix of per-(target × state) lists with a single normalized shape a mod can
 * author by hand.
 *
 * Two halves, split by where they run:
 *   - `applicableRulesFor(rules, user)` — SERVER side. Filters the stored rules
 *     down to the ones whose audience includes this user (the only per-user
 *     evaluation). The client receives them reduced by `toGateRuleViews`; the
 *     server's `GenerationCtx` keeps them whole.
 *   - `rulesToStates(rules)` — runs in the GRAPH (client + server), on the
 *     already-applicable rules. No user needed: it just folds each rule's
 *     presentation/audience into one effective `GateState` per target.
 *
 * Rules coexist with the self-hosted toggle — the graph nodes merge both
 * sources into one state map via `pickStrongerGate`. See
 * `docs/features/generation-gating-rules-model.md`.
 */

import { z } from 'zod';
import {
  baseModelsOfEcosystem,
  getSurfaceBaseModels,
  getSurfaceGeneratingBaseModels,
  getSurfaceKeyFor,
} from '@civitai/shared/basemodel2';
import { getEcosystem } from '~/shared/constants/basemodel.constants';

// WHO keeps access — everyone else is gated. Positive ("available to") framing,
// matching the legacy allow-list model ("testers have it; others hidden"):
//   - `moderators` → mod-only.
//   - `testers`    → testers + mods (mods always have testing access).
//   - `members`    → members + mods.
//   - `nobody`     → kill-switch, gated for all (mods included).
export const gateAvailableToSchema = z.enum(['moderators', 'testers', 'members', 'nobody']);
export type GateAvailableTo = z.infer<typeof gateAvailableToSchema>;

// HOW a gated item is presented to a gated user. `hidden` is always removed.
// `disabled` keeps a MODEL VERSION selectable so the form can say why, and it is
// refused by `gatedSelectionRefusal`; a disabled base model/workflow still fails
// its node's output refine. `experimental` does NOT gate at all: the item stays
// fully usable and only picks up the "Experimental Build" alert.
// Standalone messaging is NOT a gate — see `shared/generation/messages.ts`.
export const gatePresentationSchema = z.enum(['disabled', 'hidden', 'experimental']);
export type GatePresentation = z.infer<typeof gatePresentationSchema>;

export const gateRuleSchema = z.object({
  id: z.string(),
  /** Mod-facing name, e.g. "Maintenance window", "Premium tier". */
  name: z.string().default(''),
  /** Who keeps access. Not consulted for `experimental`. */
  availableTo: gateAvailableToSchema,
  presentation: gatePresentationSchema,
  /**
   * Extra copy layered on top of the state's standard UI — it never replaces
   * the badge/alert/CTA, only adds context.
   */
  message: z.string().nullish(),
  // attach any number of targets:
  baseModels: z.array(z.string()).default([]),
  /** The older target, read only when `baseModels` is empty (`targetBaseModels`). */
  ecosystems: z.array(z.string()).default([]),
  workflows: z.array(z.string()).default([]),
  modelVersionIds: z.array(z.number().int().positive()).default([]),
});
export type GateRule = z.infer<typeof gateRuleSchema>;

export type GateUserCtx = {
  isModerator: boolean;
  isMember: boolean;
  hasTestingAccess: boolean;
};

/** Whether a rule GATES this user (i.e. they're outside its `availableTo` tier). */
const isGatedFor: Record<GateAvailableTo, (u: GateUserCtx) => boolean> = {
  moderators: (u) => !u.isModerator,
  testers: (u) => !u.hasTestingAccess, // mods always have testing access
  members: (u) => !u.isMember && !u.isModerator, // mods + members keep access
  nobody: () => true, // kill-switch, gated for all
};

/**
 * SERVER: narrow the stored rules to those that gate this user. The `availableTo`
 * tier is the only per-user evaluation, so the granular logic stays on the
 * server and the client/graph receive a ready-to-apply list.
 *
 * `experimental` rules always survive: they grant no access, so there is nobody
 * to exempt — the warning is for everyone who can see the item.
 */
export function applicableRulesFor(rules: GateRule[], user: GateUserCtx): GateRule[] {
  return rules.filter((r) => r.presentation === 'experimental' || isGatedFor[r.availableTo](user));
}

/** The fields of a rule the generator client reads. */
export type GateRuleView = Pick<
  GateRule,
  'availableTo' | 'presentation' | 'message' | 'ecosystems' | 'workflows' | 'modelVersionIds'
> & {
  /** Absent from an earlier release's server, which sent no base models. */
  baseModels?: string[];
};

/** SERVER: the client-rendered form of applicable rules. Hidden items render no message, so none is sent. */
export function toGateRuleViews(rules: GateRule[]): GateRuleView[] {
  return rules.map((r) => ({
    availableTo: r.availableTo,
    presentation: r.presentation,
    message: r.presentation === 'hidden' ? undefined : r.message,
    baseModels: r.baseModels,
    ecosystems: r.ecosystems,
    workflows: r.workflows,
    modelVersionIds: r.modelVersionIds,
  }));
}

/**
 * The effective gate on one item — one of THREE states the client renders.
 * `memberOnly` is its own state, not a flavor of `disabled`: it's only off for
 * non-members (with an upsell), whereas `disabled` is off for the whole gated
 * audience.
 *   - `hidden`     → removed from the picker.
 *   - `disabled`   → still selectable, badged; generation is refused with the
 *                    standard "currently unavailable" copy plus the rule's
 *                    `message`, if any (`gateRefusalText`).
 *   - `memberOnly` → shown greyed and unselectable, the standard members-only UI
 *                    **including the upsell alert + Become-a-member CTA** (same
 *                    as the existing self-hosted memberOnly experience).
 * The state's standard messaging ALWAYS renders. A rule's `message` is OPTIONAL
 * extra copy layered on top — it never replaces the badge/alert/CTA.
 */
export type GateState = 'hidden' | 'disabled' | 'memberOnly';
export type GateResolution = { state: GateState; message?: string };

/**
 * A picker-facing shown-but-disabled entry (hidden items are removed from the
 * list upstream, so they never carry one). Used by both the surface and
 * workflow pickers to badge an item + drive its tooltip/alert copy.
 */
export type GateItemState = { key: string; state: Exclude<GateState, 'hidden'>; message?: string };

/** Per-target maps of value → its single effective gate for this user. */
export type ResolvedGates = {
  baseModels: Map<string, GateResolution>;
  /** Per surface: see `bySurface`. */
  surfaces: Map<string, GateResolution>;
  workflows: Map<string, GateResolution>;
  modelVersionIds: Map<number, GateResolution>;
};

// Precedence when an item is gated by several sources/rules: the more
// restrictive state wins — hidden (gone) > disabled (off for all) > memberOnly
// (off for non-members) — so we never upsell something that's actually down.
const STATE_RANK: Record<GateState, number> = { hidden: 2, disabled: 1, memberOnly: 0 };

/**
 * The stronger of two resolutions (or `b` if there is no `a`). Exported so the
 * graph nodes can fold the legacy lists + self-hosted toggle into the same
 * per-item state map as the rules.
 */
export function pickStrongerGate(a: GateResolution | undefined, b: GateResolution): GateResolution {
  return !a || STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a;
}

/**
 * Merge a legacy "disabled for everyone" list with the rule-resolved states for
 * one target type into the picker split: `hidden` (remove from the list) vs
 * `states` (shown-but-disabled, badged). Shared by the workflow node + picker so
 * client and server agree. The surface side has its own helper because it
 * also folds the self-hosted toggle + compatible filtering.
 */
export function mergeGateStates(
  legacyDisabled: string[] | undefined,
  ruleStates: Map<string, GateResolution>
): { hidden: string[]; states: GateItemState[] } {
  const map = new Map<string, GateResolution>();
  for (const key of legacyDisabled ?? [])
    map.set(key, pickStrongerGate(map.get(key), { state: 'disabled' }));
  for (const [key, res] of ruleStates) map.set(key, pickStrongerGate(map.get(key), res));
  const hidden = [...map].filter(([, r]) => r.state === 'hidden').map(([key]) => key);
  const states = [...map]
    .filter(([, r]) => r.state !== 'hidden')
    .map(([key, r]) => ({ key, state: r.state as GateItemState['state'], message: r.message }));
  return { hidden, states };
}

// `memberOnly` (upsell) only applies to member-restricted rules — you can become
// a member, but you can't buy your way into testing/mod, so those just disable.
const ruleState = (rule: GateRuleView): GateState =>
  rule.presentation === 'hidden'
    ? 'hidden'
    : rule.availableTo === 'members'
    ? 'memberOnly'
    : 'disabled';

/**
 * GRAPH: fold already-applicable rules into one effective gate per target.
 * Assumes `rules` is the output of `applicableRulesFor` (no audience re-check).
 *
 * `experimental` rules are skipped here — they annotate a usable item rather
 * than gate it, so letting them into the state map would grey out or hide the
 * very thing they're meant to keep selectable. Read them with
 * `experimentalTargets` instead.
 */
export function rulesToStates(rules: GateRuleView[]): ResolvedGates {
  const cached = resolvedByRules.get(rules);
  if (cached) return cached;
  const baseModels = new Map<string, GateResolution>();
  const workflows = new Map<string, GateResolution>();
  const modelVersionIds = new Map<number, GateResolution>();

  for (const rule of rules) {
    if (rule.presentation === 'experimental') continue;
    const state = ruleState(rule);
    // A hidden item is never shown, not even in a refusal, so it carries no copy.
    const resolution: GateResolution = {
      state,
      message: state === 'hidden' ? undefined : rule.message ?? undefined,
    };
    for (const b of targetBaseModels(rule))
      baseModels.set(b, pickStrongerGate(baseModels.get(b), resolution));
    for (const w of rule.workflows)
      workflows.set(w, pickStrongerGate(workflows.get(w), resolution));
    for (const id of rule.modelVersionIds)
      modelVersionIds.set(id, pickStrongerGate(modelVersionIds.get(id), resolution));
  }

  const surfaces = surfaceGates(baseModels);
  const resolved = { baseModels, surfaces, workflows, modelVersionIds };
  resolvedByRules.set(rules, resolved);
  return resolved;
}

/** Each surface's gate, from its base models' (see `bySurface`): the weakest of theirs. */
export function surfaceGates(baseModels: Map<string, GateResolution>): Map<string, GateResolution> {
  return bySurface(baseModels, (states) =>
    states.reduce((weakest, r) => (STATE_RANK[r.state] < STATE_RANK[weakest.state] ? r : weakest))
  );
}

/** Each context's rules are folded once: the graph reads them on every pass. */
const resolvedByRules = new WeakMap<GateRuleView[], ResolvedGates>();

/**
 * A rule's base model targets. A rule without `baseModels` (or an earlier server's view of one,
 * which has no such field) is an older one: its ecosystems are read
 * as their base models. A rule with them carries `ecosystems` only for releases that predate
 * `baseModels`, and they are ignored here because they cover each picked base model's siblings too.
 */
export function targetBaseModels(rule: Pick<GateRuleView, 'baseModels' | 'ecosystems'>): string[] {
  return rule.baseModels?.length ? rule.baseModels : rule.ecosystems.flatMap(baseModelsOfEcosystem);
}

/**
 * The `ecosystems` a rule saved with `baseModels` carries for a rollback: a release that reads only
 * `ecosystems` gates each base model's ecosystem, siblings included, so the rule fails closed there.
 * A base model only the catalogue knows (the Turbo builds) takes its surface's key, which is its
 * ecosystem's.
 */
export function legacyEcosystemsOf(baseModels: string[]): string[] {
  return [...new Set(baseModels.flatMap((b) => getEcosystem(b)?.key ?? getSurfaceKeyFor(b) ?? []))];
}

/**
 * Few-step builds whose checkpoints still carry their source's label, so a rule naming the build
 * matches nothing. Delete once step 4's relabel runs (docs/catalogue-integration-plan.md).
 */
export const UNGATEABLE_BASE_MODELS: ReadonlySet<string> = new Set([
  'Anima Turbo',
  'Ernie Turbo',
  'Boogu Turbo',
  'Lens Turbo',
  'MageFlow Turbo',
]);

/**
 * The self-hosted base models a config disables. A server of the release before base models sends
 * only their ecosystem keys.
 */
export function selfHostedDisabledBaseModelsOf(config: {
  selfHostedDisabledBaseModels?: string[];
  selfHostedDisabledEcosystems?: string[];
}): string[] {
  return (
    config.selfHostedDisabledBaseModels ??
    (config.selfHostedDisabledEcosystems ?? []).flatMap(baseModelsOfEcosystem)
  );
}

/**
 * Base model values per surface: a surface is gated when every base model it offers is, with the
 * weakest of their values (`pick`), so gating one base model leaves its surface open.
 */
function bySurface<V>(byBaseModel: Map<string, V>, pick: (values: V[]) => V): Map<string, V> {
  const out = new Map<string, V>();
  for (const surface of new Set([...byBaseModel.keys()].map(getSurfaceKeyFor))) {
    if (!surface) continue;
    const listed = getSurfaceBaseModels(surface);
    const offered = getSurfaceGeneratingBaseModels(surface);
    const members = offered.length ? offered : listed;
    if (members.every((key) => byBaseModel.has(key)))
      out.set(surface, pick(members.map((key) => byBaseModel.get(key)!)));
  }
  return out;
}

export type CanGenerateBlockedTargets = { baseModels: Set<string>; versionIds: Set<number> };

const hiddenKeys = <K>(states: Map<K, GateResolution>) =>
  new Set([...states].filter(([, r]) => r.state === 'hidden').map(([key]) => key));

/**
 * The targets that hard-block `canGenerate`, from already-applicable rules —
 * `hidden` only. A disabled or members-only target stays selectable; its
 * generation requests are refused instead.
 */
export function canGenerateBlockedTargets(rules: GateRuleView[]): CanGenerateBlockedTargets {
  const states = rulesToStates(rules);
  return {
    baseModels: hiddenKeys(states.baseModels),
    versionIds: hiddenKeys(states.modelVersionIds),
  };
}

/**
 * Every target a gating rule names (hidden or disabled; `experimental` never gates), from
 * already-applicable rules. What the orchestrator must ask the permission check about.
 */
export function gatingTargets(rules: GateRuleView[]): CanGenerateBlockedTargets {
  const states = rulesToStates(rules);
  return {
    baseModels: new Set(states.baseModels.keys()),
    versionIds: new Set(states.modelVersionIds.keys()),
  };
}

/** Whether gate targets name this version by id or by its base model. */
export function isTargetedBy(
  resource: { id: number; baseModel: string },
  targets: CanGenerateBlockedTargets
): boolean {
  return targets.versionIds.has(resource.id) || targets.baseModels.has(resource.baseModel);
}

/**
 * Version ids no picker offers. `disabled` is the exception: it stays
 * selectable so the form can say why generation is blocked, which is the whole
 * point of the state.
 */
export function unselectableVersionIds(rules: GateRuleView[]): number[] {
  return [...rulesToStates(rules).modelVersionIds]
    .filter(([, r]) => r.state !== 'disabled')
    .map(([id]) => id);
}

export type GateSubject = 'baseModel' | 'workflow' | 'modelVersion';
export type GateSelection = { baseModel?: string; workflow?: string; versionIds?: number[] };
export type SelectionGate = { subject: GateSubject; state: GateState; message?: string };

/** Every gate the current selection hits, most-restrictive target first. */
export function selectionGates(rules: GateRuleView[], selection: GateSelection): SelectionGate[] {
  const states = rulesToStates(rules);
  const gates: SelectionGate[] = [];
  const add = (subject: GateSubject, gate?: GateResolution) => {
    if (gate) gates.push({ subject, state: gate.state, message: gate.message });
  };
  add('baseModel', selection.baseModel ? states.baseModels.get(selection.baseModel) : undefined);
  add('workflow', selection.workflow ? states.workflows.get(selection.workflow) : undefined);
  for (const id of selection.versionIds ?? []) add('modelVersion', states.modelVersionIds.get(id));
  return gates;
}

const GATE_SUBJECT_NOUN: Record<GateSubject, string> = {
  baseModel: 'This base model',
  workflow: 'This workflow',
  modelVersion: 'This model version',
};

/** What a gated selection tells the user — the rule's own copy layered on top. */
export function gateMessage({ subject, state, message }: SelectionGate): string {
  const base =
    state === 'memberOnly'
      ? `${GATE_SUBJECT_NOUN[subject]} is only available to members.`
      : `${GATE_SUBJECT_NOUN[subject]} is currently unavailable.`;
  return message ? `${base} ${message}` : base;
}

/**
 * The graph nodes' stable refusal text for a gated base model / workflow. API callers (App Blocks
 * apps included) match on these, so the base model one keeps its ecosystem-era wording and a rule's
 * copy is only ever APPENDED to them — see `gateRefusalText`.
 */
export const ECOSYSTEM_UNAVAILABLE = 'Ecosystem is currently unavailable';
export const WORKFLOW_UNAVAILABLE = 'Workflow is currently unavailable';

/**
 * A node refusal: the stable `base` text, then the gating rule's own copy when
 * it has any. Callers pass the `message` of a `GateResolution`, which
 * `rulesToStates` leaves unset for `hidden` — so a hidden rule's message can
 * never reach a refusal, and a shown one only says what this viewer's
 * generator config (`toGateRuleViews`) already carries.
 * Deliberately separate from `gateMessage`, the generator UI's copy, which has a
 * different base text and separator.
 */
export function gateRefusalText(base: string, message?: string): string {
  const extra = message?.trim();
  return extra ? `${base}. ${extra}` : base;
}

/**
 * SERVER: why this selection can't generate, or `undefined`. Called on the parsed
 * selection: the output refines have already rejected a gated selection, so what is
 * left is a `disabled` model version, or a base model a family's computed emits (LTX's
 * effective one, Wan's backend one) that the field's refine never saw. Also called on
 * each checkpoint's own base model (`validateAndEnrichResources`).
 */
export function gatedSelectionRefusal(
  rules: GateRuleView[],
  selection: GateSelection
): string | undefined {
  const [gate] = selectionGates(rules, selection);
  return gate ? gateMessage(gate) : undefined;
}

/**
 * CLIENT: the `disabled` gates on this selection. These block whatIf and the
 * generate button while the item stays selected and selectable; every other
 * state is already kept out of the pickers or refused by the graph.
 */
export function disabledSelectionGates(
  rules: GateRuleView[],
  selection: GateSelection
): SelectionGate[] {
  return selectionGates(rules, selection).filter((gate) => gate.state === 'disabled');
}

/** Target → the rule's optional extra copy for the experimental alert. */
export type ExperimentalTargets = {
  baseModels: Map<string, string | undefined>;
  /** Per surface, as in `ResolvedGates`. */
  surfaces: Map<string, string | undefined>;
  workflows: Map<string, string | undefined>;
  modelVersionIds: Map<number, string | undefined>;
};

/**
 * The targets marked experimental, from already-applicable rules. Nothing is
 * gated by these — the generator form just renders its "Experimental Build"
 * alert when the current selection hits one, for every user who can see the
 * item (`availableTo` is not consulted; see `applicableRulesFor`).
 */
export function experimentalTargets(rules: GateRuleView[]): ExperimentalTargets {
  const baseModels = new Map<string, string | undefined>();
  const workflows = new Map<string, string | undefined>();
  const modelVersionIds = new Map<number, string | undefined>();
  for (const rule of rules) {
    if (rule.presentation !== 'experimental') continue;
    const message = rule.message ?? undefined;
    for (const b of targetBaseModels(rule)) baseModels.set(b, message);
    for (const w of rule.workflows) workflows.set(w, message);
    for (const id of rule.modelVersionIds) modelVersionIds.set(id, message);
  }
  const surfaces = bySurface(baseModels, (messages) => messages.find(Boolean));
  return { baseModels, surfaces, workflows, modelVersionIds };
}
