import client from 'prom-client';

// Credentialed `GET /api/v1/model-versions/mini/[id]` responses, by what the credential resolved
// to, which principal it is, and whether the `moderation` block was included. Every label comes
// from a fixed set (`credentialKind` and the principal ladder in the route), so a caller cannot
// add series. Replaces the per-call `mini-moderation-caller` log event.
//
// 🔴 Same invariant as `http-errors.ts`: import only from the request webpack graph, which is the
// registry `/api/metrics` scrapes.

export type MiniModerationCallerResolvedAs =
  | 'session'
  | 'api-key'
  | 'oauth'
  | 'orchestrator'
  | 'unrecognized';
export type MiniModerationCallerPrincipal = 'moderator' | 'orchestrator-token' | 'owner' | 'other';

declare global {
  // eslint-disable-next-line no-var
  var __civitaiMiniModerationCallerCounter: client.Counter<string> | undefined;
}

const miniModerationCallerCounter: client.Counter<string> =
  globalThis.__civitaiMiniModerationCallerCounter ??
  (globalThis.__civitaiMiniModerationCallerCounter = new client.Counter({
    name: 'civitai_mini_moderation_caller_total',
    help: 'Credentialed model-version mini responses, by resolved_as (credential kind), principal and moderation_included. UNSAMPLED.',
    labelNames: ['resolved_as', 'principal', 'moderation_included'],
  }));

/** Never throws. */
export function countMiniModerationCaller(
  resolvedAs: MiniModerationCallerResolvedAs,
  principal: MiniModerationCallerPrincipal,
  moderationIncluded: boolean
) {
  try {
    miniModerationCallerCounter.inc({
      resolved_as: resolvedAs,
      principal,
      moderation_included: moderationIncluded ? 'true' : 'false',
    });
  } catch {
    // metrics never fail a request
  }
}
