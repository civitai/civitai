import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { delegateGrantReads, type DelegateGrantReads } from '@civitai/db-queries/block-delegate';
import { FLIPT_FEATURE_FLAGS, isFlipt, readFliptBoolean } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { BlockTokenService } from '~/server/services/block-token.service';
import {
  decideDelegateMint,
  DELEGATE_BLOCK_SCOPES,
  DELEGATE_TOKEN_SCOPE,
} from '~/server/services/blocks/delegate-grant.service';
import {
  FORCED_SFW_CEILING,
  forcedSfwViewerLevel,
} from '~/server/services/blocks/dev-scoped-mint.service';
import {
  admitOfflineMint,
  offlineMintRefusals,
  type OfflineMintUser,
} from '~/server/services/blocks/offline-mint-admission';
import {
  CONSENT_SPEND_SCOPE,
  getGrantedScopes,
  partitionByConsent,
} from '~/server/services/blocks/scope-grant.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { resolvePerCallBuzzBudget } from '~/shared/constants/block-scope.constants';
import { PAGE_SLOT_ID } from '~/shared/constants/slot-registry';

/**
 * The delegate mint's body. The app is never named here: it comes from the client's binding, so a
 * body naming another app is refused by the schema, never honoured.
 */
export const delegateRequestSchema = z
  .object({
    delegate: z
      .object({ buzzBudget: z.number().int().positive().max(1_000_000).optional() })
      .strict(),
  })
  .strict();

/** Whether a `/api/v1/block-tokens` body asks for a delegate agent token. */
export function isDelegateMintRequest(body: unknown): boolean {
  return typeof body === 'object' && body !== null && Object.hasOwn(body, 'delegate');
}

/** Per (delegate client, user): a 15-minute token needs a few mints an hour at most. */
const PER_USER_LIMIT = { max: 10, windowSeconds: 60 };
/** Per address, before the credential is known. */
const PER_IP_LIMIT = { max: 120, windowSeconds: 60 };
/** Per delegate client: every user it serves shares one ceiling. */
const PER_CLIENT_LIMIT = { max: 300, windowSeconds: 60 };

export interface DelegateAppBlockMintRow {
  approvedScopes: string[];
  manifest: unknown;
}

export interface DelegateMintDeps {
  appBlocksOn(user: OfflineMintUser, req: NextApiRequest): boolean;
  offlineGrantOn(): Promise<boolean>;
  delegateOn(userId: number): Promise<boolean>;
  reads(): Promise<DelegateGrantReads>;
  appBlockForMint(appBlockId: string): Promise<DelegateAppBlockMintRow | null>;
  grantedScopes(userId: number, appBlockId: string): Promise<Set<string>>;
  viewerLevel(userId: number): Promise<number>;
}

const liveDeps: DelegateMintDeps = {
  appBlocksOn: (user, req) => getFeatureFlags({ user, req }).appBlocks,
  offlineGrantOn: () => isFlipt(FLIPT_FEATURE_FLAGS.OAUTH_OFFLINE_GRANT),
  delegateOn: async (userId) =>
    (await readFliptBoolean(FLIPT_FEATURE_FLAGS.BLOCK_DELEGATE_MINT, String(userId))) === true,
  reads: async () => {
    const { kyselyWrite } = await import('~/server/db/kyselyDb');
    return delegateGrantReads(kyselyWrite);
  },
  appBlockForMint: async (appBlockId) => {
    const { dbWrite } = await import('~/server/db/client');
    // primary: the approved scopes guard a mint; a replica could still show a narrowed or suspended app's old ones.
    return dbWrite.appBlock.findUnique({
      where: { id: appBlockId },
      select: { approvedScopes: true, manifest: true },
    });
  },
  grantedScopes: (userId, appBlockId) => getGrantedScopes({ userId, appBlockId, db: 'write' }),
  viewerLevel: forcedSfwViewerLevel,
};

/**
 * Mint a block token for the one app a delegate agent client is bound to, acting on a user's
 * offline grant. Only a bearer OAuth access token carrying exactly the delegate scope reaches
 * here; a session cookie never does. The token reaches only the seams that admit delegate tokens,
 * and each re-checks the grant per request (`checkDelegateGrantLive`).
 */
export async function handleDelegateMint(
  req: NextApiRequest,
  res: NextApiResponse,
  deps: DelegateMintDeps = liveDeps
): Promise<void> {
  const refusals = offlineMintRefusals(res, 'block-token-delegate-mint', 'Delegate token refused');
  const { refuse } = refusals;

  const parsed = delegateRequestSchema.safeParse(req.body);
  if (!parsed.success) return refuse(400, 'body', {}, 'Invalid request body');

  // Exactly delegate + UserRead: any other OAuth token or API key is refused before it can draw on
  // the delegate limits.
  const admitted = await admitOfflineMint(req, refusals, {
    keyPrefix: 'block-token-delegate',
    tokenScope: DELEGATE_TOKEN_SCOPE,
    sessionOptions: { allowDelegateMint: true },
    limits: { perIp: PER_IP_LIMIT, perClient: PER_CLIENT_LIMIT, perUser: PER_USER_LIMIT },
    rateLimitIds: {
      ip: 'apps.block-token-delegate-mint-ip',
      mint: 'apps.block-token-delegate-mint',
    },
    appBlocksOn: deps.appBlocksOn,
    offlineGrantOn: deps.offlineGrantOn,
  });
  if (!admitted) return;
  const { user, clientId, ids } = admitted;
  if (!(await deps.delegateOn(user.id))) return refuse(403, 'flag', ids);

  const minted = await mintFor(user.id, clientId, parsed.data.delegate.buzzBudget, deps).catch(
    (error: unknown) => {
      logToAxiom({ name: 'block-token-delegate-mint', type: 'error', error: safeError(error) });
      return null;
    }
  );
  if (!minted) return refuse(503, 'unavailable', ids, 'Delegate mint is unavailable');
  if (!minted.ok) return refuse(403, minted.refusal, ids);

  logToAxiom({
    name: 'block-token-delegate-mint',
    type: 'info',
    payload: {
      outcome: 'minted',
      ...ids,
      appBlockId: minted.appBlockId,
      jti: minted.signed.jti,
      buzzBudget: minted.buzzBudget,
    },
  });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    token: minted.signed.token,
    expiresAt: minted.signed.expiresAt,
    appBlockId: minted.appBlockId,
    scopes: minted.scopes,
    buzzBudget: minted.buzzBudget,
  });
}

async function mintFor(
  userId: number,
  clientId: string,
  requestedBudget: number | undefined,
  deps: DelegateMintDeps
) {
  const decision = await decideDelegateMint(
    { userId, clientId, tokenScope: DELEGATE_TOKEN_SCOPE, now: new Date() },
    await deps.reads()
  );
  if (!decision.ok) return decision;
  const { appBlock, headroom } = decision.grant;

  const row = await deps.appBlockForMint(appBlock.id);
  if (!row) return { ok: false as const, refusal: 'app_block' as const };
  // The app's approved scopes, narrowed to what an agent may hold, then to what the user has
  // consented to for this app: the delegate path never creates or widens per-app consent.
  const offered = DELEGATE_BLOCK_SCOPES.filter((scope) => row.approvedScopes.includes(scope));
  const { signable: scopes } = partitionByConsent(
    offered,
    await deps.grantedScopes(userId, appBlock.id)
  );
  if (!scopes.includes(CONSENT_SPEND_SCOPE)) {
    return { ok: false as const, refusal: 'app_consent' as const };
  }

  const manifestBudget = (row.manifest as { page?: { buzzBudgetPerGen?: unknown } } | null)?.page
    ?.buzzBudgetPerGen;
  const buzzBudget = Math.min(
    resolvePerCallBuzzBudget(manifestBudget),
    requestedBudget ?? Number.POSITIVE_INFINITY,
    headroom
  );
  if (!(buzzBudget > 0)) return { ok: false as const, refusal: 'cap' as const };

  const signed = await BlockTokenService.sign({
    userId,
    blockId: appBlock.blockId,
    appId: appBlock.appId,
    appBlockId: appBlock.id,
    // The page instance every viewer of the app uses, so the agent reads and writes the user's
    // own documents for this app; revocation is per grant (`checkDelegateGrantLive`), never per
    // instance.
    blockInstanceId: `page_${appBlock.id}`,
    scopes,
    ctx: { slotId: PAGE_SLOT_ID, entityType: 'none' },
    buzzBudget,
    domain: null,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: await deps.viewerLevel(userId),
    delegate: { clientId },
  });
  return { ok: true as const, signed, appBlockId: appBlock.id, scopes, buzzBudget };
}
