import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { GateRuleView } from './gates';
import type { ModelSubstitutionCollector } from './model-substitution';

export type GenerationCtx = {
  /** User's generation limits based on their tier */
  limits: {
    maxQuantity: number;
    maxResources: number;
    /**
     * Tier-based per-request video quantity for ecosystems that batch multiple
     * outputs in a single job (currently LTXV23). free=1, bronze=2, silver=3,
     * founder/gold=4. See VID_QUANTITY_BY_TIER.
     */
    vidQuantity: number;
  };
  /** User information */
  user: {
    isMember: boolean;
    tier: 'free' | 'founder' | 'bronze' | 'silver' | 'gold';
  };
  /** Feature flags from FeatureFlagsProvider (client) / getFeatureFlags (server) */
  flags?: Partial<FeatureAccess>;
  /**
   * Self-hosted base models disabled for the current user (resolved from the `selfHostedMode`
   * toggle + membership). Also enforced server-side via `buildGenerationContext`.
   */
  selfHostedDisabledBaseModels?: string[];
  /** Self-hosted toggle state for this user's request: memberOnly shows an upsell, otherwise disabled. */
  selfHostedMode?: 'enabled' | 'disabled' | 'memberOnly';
  /**
   * Gate rules that apply to this user (already audience-filtered server side —
   * see `applicableRulesFor`). Ecosystem and workflow nodes refuse a gated value
   * in their own output schema; the model node keeps `disabled` versions
   * selectable, so only those reach `validateInput`'s `gatedSelectionRefusal`.
   */
  gateRules?: GateRuleView[];
  /**
   * Per-REQUEST side channel recording silent checkpoint substitutions the
   * `modelLocked` clamp performs (issue #3520). Purely observational — see
   * `model-substitution.ts` for why the record cannot ride on the parsed value
   * (the model node's output schema strips unknown keys) and why the collector
   * must be attached to a freshly-built context object.
   *
   * ABSENT on the client: only the server's `buildGenerationContext` attaches
   * one, so an in-form parse in the browser records nothing and pays nothing.
   */
  modelSubstitutions?: ModelSubstitutionCollector;
};
