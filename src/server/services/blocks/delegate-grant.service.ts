import type { RunnerAppBlockRow } from '@civitai/db-queries/recipe-runner';
import { type DelegateGrantReads, delegateGrantReads } from '@civitai/db-queries/block-delegate';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { subjectUserIdOrNull } from '~/server/services/block-token-subject';
import { decideOfflineGrant, periodStart } from '~/server/services/blocks/runner-mint.service';
import type { SimpleBuzzLimit } from '@civitai/auth/buzz-limit';
import { DELEGATE_TOKEN_SCOPE } from '@civitai/auth/token-scope';

// Delegated agent access to one App Block: an agent client, Civitai-owned and bound to one app by a
// `block_delegate_bindings` row, holding a user's offline grant, mints a block token for that app
// alone. The mint decides once; `checkDelegateGrantLive` re-decides the grant on every request the
// token makes, so a disconnect, a suspended binding or the flag going off stops a live token.

export { DELEGATE_TOKEN_SCOPE };

/**
 * The most a delegate block token may carry: storage, budgeted generation, and the viewer's own
 * identity. Never tips, purchases, publishing or settings.
 */
export const DELEGATE_BLOCK_SCOPES: readonly string[] = [
  'apps:storage',
  'ai:write:budgeted',
  'user:read:self',
];

export type DelegateGrantRefusal =
  | 'scope'
  | 'client'
  | 'binding'
  | 'runner_bound'
  | 'app_block'
  | 'consent'
  | 'cap';

export interface DelegateGrant {
  appBlock: RunnerAppBlockRow;
  cap: number;
  capPeriod: SimpleBuzzLimit['period'];
  /** What remains of the cap in its rolling period, plus any `credit`. */
  headroom: number;
}

export type DelegateGrantDecision =
  | { ok: true; grant: DelegateGrant }
  | { ok: false; refusal: DelegateGrantRefusal };

/**
 * Whether a delegate client may mint for this user, and for which app. Every check fails closed.
 * A client with a runner binding is refused, so one consent's offline cap is never metered by two
 * ledgers.
 */
export async function decideDelegateMint(
  input: {
    userId: number;
    clientId: string;
    tokenScope: bigint;
    now: Date;
    /** Spend inside the cap's period that this request replaces, so it is not counted twice. */
    credit?: (periodStart: Date) => Promise<number>;
  },
  reads: DelegateGrantReads
): Promise<DelegateGrantDecision> {
  const refuse = (refusal: DelegateGrantRefusal): DelegateGrantDecision => ({
    ok: false,
    refusal,
  });
  const { userId, clientId, now } = input;

  const base = await decideOfflineGrant(
    { userId, clientId, tokenScope: input.tokenScope, expectedScope: DELEGATE_TOKEN_SCOPE },
    reads,
    async () => ((await reads.hasRunnerBinding(clientId)) ? ('runner_bound' as const) : null)
  );
  if (!base.ok) return refuse(base.refusal);
  const { appBlock, cap, capPeriod } = base;

  const since = periodStart(capPeriod, now);
  const credit = input.credit ? await input.credit(since) : 0;
  const headroom = cap - (await reads.capUsed(userId, clientId, since)) + credit;
  if (!(headroom > 0)) return refuse('cap');

  return { ok: true, grant: { appBlock, cap, capPeriod, headroom } };
}

/** The per-user BLOCK_DELEGATE_MINT flag. Null from `readFliptBoolean` (unreadable) refuses too. */
export async function isDelegateFlagOn(userId: number): Promise<boolean> {
  return (await readFliptBoolean(FLIPT_FEATURE_FLAGS.BLOCK_DELEGATE_MINT, String(userId))) === true;
}

export type DelegateLiveRefusal = 'flag' | 'binding' | 'consent' | 'unavailable';

export interface DelegateLiveDeps {
  flagOn(userId: number): Promise<boolean>;
  reads(): Promise<Pick<DelegateGrantReads, 'binding' | 'consent'>>;
}

const liveDeps: DelegateLiveDeps = {
  flagOn: isDelegateFlagOn,
  reads: async () => {
    const { kyselyWrite } = await import('~/server/db/kyselyDb');
    return delegateGrantReads(kyselyWrite);
  },
};

/**
 * Re-decide a delegate token's grant for this request: the flag is on for its user, its binding is
 * active and still names the token's app, and the user's consent row is still offline-granted.
 * Reads the durable consent row every time (a disconnect deletes it; a declined offline grant
 * nulls `offlineGrantedAt`). Any read error refuses. Null when the grant is live.
 */
export async function checkDelegateGrantLive(
  claims: DelegateLiveClaims & { jti: string },
  deps: DelegateLiveDeps = liveDeps
): Promise<DelegateLiveRefusal | null> {
  const refusal = await decideLive(claims, deps).catch((error: unknown) => {
    logToAxiom({ name: 'block-delegate-request', type: 'error', error: safeError(error) });
    return 'unavailable' as const;
  });
  if (refusal) {
    logToAxiom({
      name: 'block-delegate-request',
      type: 'info',
      payload: {
        outcome: 'refused',
        reason: refusal,
        clientId: claims.delegateClientId,
        appBlockId: claims.appBlockId,
        jti: claims.jti,
      },
    });
  }
  return refusal;
}

/** Not `BlockTokenClaims`: the middleware imports this file. */
interface DelegateLiveClaims {
  sub: string;
  appBlockId?: string;
  delegateClientId?: string;
}

async function decideLive(
  claims: DelegateLiveClaims,
  deps: DelegateLiveDeps
): Promise<DelegateLiveRefusal | null> {
  const clientId = claims.delegateClientId;
  const userId = subjectUserIdOrNull(claims.sub);
  if (!clientId || userId == null) return 'binding';
  if (!(await deps.flagOn(userId))) return 'flag';
  const reads = await deps.reads();
  const [binding, consent] = await Promise.all([
    reads.binding(clientId),
    reads.consent(userId, clientId),
  ]);
  if (!binding || binding.status !== 'active' || binding.appBlockId !== claims.appBlockId) {
    return 'binding';
  }
  if (!consent || consent.offlineGrantedAt == null) return 'consent';
  return null;
}
