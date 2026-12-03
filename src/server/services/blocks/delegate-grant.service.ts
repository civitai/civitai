import { isRunnerClient, type RunnerAppBlockRow } from '@civitai/db-queries/recipe-runner';
import { type DelegateGrantReads, delegateGrantReads } from '@civitai/db-queries/block-delegate';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { subjectUserIdOrNull } from '~/server/services/block-token-subject';
import { periodStart, SYSTEM_CLIENT_OWNER_ID } from '~/server/services/blocks/runner-mint.service';
import { SIMPLE_BUZZ_LIMIT_PERIODS } from '@civitai/auth/buzz-limit';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Delegated agent access to one App Block: an agent client, Civitai-owned and bound to one app by a
// `block_delegate_bindings` row, holding a user's offline grant, mints a block token for that app
// alone. The mint decides once; `checkDelegateGrantLive` re-decides the grant on every request the
// token makes, so a disconnect, a suspended binding or the flag going off stops a live token.

/** The exact scope a delegate client's access token carries. */
export const DELEGATE_TOKEN_SCOPE = TokenScope.BlockDelegate | TokenScope.UserRead;

/**
 * The most a delegate block token may carry: storage, budgeted generation, and the viewer's own
 * identity. Never tips, purchases, publishing or settings.
 */
export const DELEGATE_BLOCK_SCOPES: readonly string[] = [
  'apps:storage',
  'ai:write:budgeted',
  'user:read:self',
];

type Period = (typeof SIMPLE_BUZZ_LIMIT_PERIODS)[number];
export function isCapPeriod(v: unknown): v is Period {
  return (SIMPLE_BUZZ_LIMIT_PERIODS as readonly unknown[]).includes(v);
}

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
  capPeriod: Period;
  /** What remains of the cap in its rolling period. */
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
  input: { userId: number; clientId: string; tokenScope: bigint; now: Date },
  reads: DelegateGrantReads
): Promise<DelegateGrantDecision> {
  const refuse = (refusal: DelegateGrantRefusal): DelegateGrantDecision => ({
    ok: false,
    refusal,
  });
  const { userId, clientId, now } = input;

  if (input.tokenScope !== DELEGATE_TOKEN_SCOPE) return refuse('scope');
  if (!isRunnerClient(await reads.client(clientId), SYSTEM_CLIENT_OWNER_ID))
    return refuse('client');

  const binding = await reads.binding(clientId);
  if (!binding || binding.status !== 'active') return refuse('binding');
  if (await reads.hasRunnerBinding(clientId)) return refuse('runner_bound');
  const appBlock = await reads.appBlock(binding.appBlockId);
  if (!appBlock || appBlock.status !== 'approved') return refuse('app_block');

  const consent = await reads.consent(userId, clientId);
  if (!consent || consent.offlineGrantedAt == null) return refuse('consent');
  const cap = consent.offlineBuzzLimit;
  const capPeriod = consent.offlineBuzzPeriod;
  if (typeof cap !== 'number' || !(cap > 0) || !isCapPeriod(capPeriod)) return refuse('cap');

  const headroom = cap - (await reads.capUsed(userId, clientId, periodStart(capPeriod, now)));
  if (!(headroom > 0)) return refuse('cap');

  return { ok: true, grant: { appBlock, cap, capPeriod, headroom } };
}

export type DelegateLiveRefusal = 'flag' | 'binding' | 'consent' | 'unavailable';

export interface DelegateLiveDeps {
  flagOn(userId: number): Promise<boolean>;
  reads(): Promise<Pick<DelegateGrantReads, 'binding' | 'consent'>>;
}

const liveDeps: DelegateLiveDeps = {
  // `readFliptBoolean` answers null when the flag cannot be read: that refuses too.
  flagOn: async (userId) =>
    (await readFliptBoolean(FLIPT_FEATURE_FLAGS.BLOCK_DELEGATE_MINT, String(userId))) === true,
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

/** The block-token claims the live check reads (`BlockTokenClaims`, not imported: the middleware imports this file). */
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
