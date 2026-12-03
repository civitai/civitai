import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { runnerMintReads, type RunnerMintReads } from '@civitai/db-queries/recipe-runner';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { BlockTokenService } from '~/server/services/block-token.service';
import {
  FORCED_SFW_CEILING,
  forcedSfwViewerLevel,
} from '~/server/services/blocks/dev-scoped-mint.service';
import {
  admitOfflineMint,
  offlineMintRefusals,
  type OfflineMintUser,
} from '~/server/services/blocks/offline-mint-admission';
import { decideRunnerMint, RUNNER_TOKEN_SCOPE } from '~/server/services/blocks/runner-mint.service';
import { CONSENT_SPEND_SCOPE } from '~/server/services/blocks/scope-grant.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';

export const runnerRequestSchema = z.object({
  runner: z.object({
    authorizationId: z.string().min(1).max(64),
    runKey: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    amount: z.number().int().positive().max(1_000_000),
  }),
});

/** Whether a `/api/v1/block-tokens` body asks for a recipe-runner token. */
export function isRunnerMintRequest(body: unknown): boolean {
  return typeof body === 'object' && body !== null && Object.hasOwn(body, 'runner');
}

/** Per (runner client, user): a run needs one mint, so a burst is a bug or a replay. */
const PER_USER_LIMIT = { max: 10, windowSeconds: 60 };
/** Per address, before the credential is known. Generous: one runner address serves every user. */
const PER_IP_LIMIT = { max: 1200, windowSeconds: 60 };
/** Per runner client: every user it serves shares one ceiling. */
const PER_CLIENT_LIMIT = { max: 600, windowSeconds: 60 };

export interface RunnerMintDeps {
  appBlocksOn(user: OfflineMintUser, req: NextApiRequest): boolean;
  offlineGrantOn(): Promise<boolean>;
  reads(): Promise<RunnerMintReads>;
  viewerLevel(userId: number): Promise<number>;
}

const liveDeps: RunnerMintDeps = {
  appBlocksOn: (user, req) => getFeatureFlags({ user, req }).appBlocks,
  offlineGrantOn: () => isFlipt(FLIPT_FEATURE_FLAGS.OAUTH_OFFLINE_GRANT),
  reads: async () => {
    const { kyselyWrite } = await import('~/server/db/kyselyDb');
    return runnerMintReads(kyselyWrite);
  },
  viewerLevel: forcedSfwViewerLevel,
};

/**
 * Mint a block token for one recipe run, for a runner client acting on a user's offline grant.
 * Only a bearer OAuth access token carrying exactly the runner scope reaches here; a session
 * cookie never does. The token may only submit that run's workflow (`verifyBlockToken`).
 */
export async function handleRunnerMint(
  req: NextApiRequest,
  res: NextApiResponse,
  deps: RunnerMintDeps = liveDeps
): Promise<void> {
  const refusals = offlineMintRefusals(res, 'block-token-runner-mint', 'Runner token refused');
  const { refuse } = refusals;

  const parsed = runnerRequestSchema.safeParse(req.body);
  if (!parsed.success) return refuse(400, 'body', {}, 'Invalid request body');

  const admitted = await admitOfflineMint(req, refusals, {
    keyPrefix: 'block-token-runner',
    tokenScope: RUNNER_TOKEN_SCOPE,
    sessionOptions: { allowRunnerMint: true },
    limits: { perIp: PER_IP_LIMIT, perClient: PER_CLIENT_LIMIT, perUser: PER_USER_LIMIT },
    rateLimitIds: {
      ip: 'apps.block-token-runner-mint-ip',
      mint: 'apps.block-token-runner-mint',
    },
    appBlocksOn: deps.appBlocksOn,
    offlineGrantOn: deps.offlineGrantOn,
  });
  if (!admitted) return;
  const { session, user, clientId, ids } = admitted;

  const decision = await deps
    .reads()
    .then((reads) =>
      decideRunnerMint(
        {
          userId: user.id,
          clientId,
          tokenScope: session.tokenScope,
          request: parsed.data.runner,
          now: new Date(),
        },
        reads
      )
    )
    .catch((error: unknown) => {
      logToAxiom({ name: 'block-token-runner-mint', type: 'error', error: safeError(error) });
      return null;
    });
  if (!decision) return refuse(503, 'unavailable', ids, 'Runner mint is unavailable');
  if (!decision.ok) return refuse(403, decision.refusal, ids);

  const { grant } = decision;
  const signed = await BlockTokenService.sign({
    userId: user.id,
    blockId: grant.appBlock.blockId,
    appId: grant.appBlock.appId,
    appBlockId: grant.appBlock.id,
    blockInstanceId: `rbi_${clientId}`,
    scopes: [CONSENT_SPEND_SCOPE],
    ctx: { entityType: 'none' },
    buzzBudget: grant.buzzBudget,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    viewerBrowsingLevel: await deps.viewerLevel(user.id),
    runner: {
      runId: grant.runId,
      authorizationId: grant.authorizationId,
      runKey: parsed.data.runner.runKey,
    },
  });
  logToAxiom({
    name: 'block-token-runner-mint',
    type: 'info',
    payload: {
      outcome: 'minted',
      runId: grant.runId,
      authorizationId: grant.authorizationId,
      runnerClientId: clientId,
      jti: signed.jti,
    },
  });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    token: signed.token,
    expiresAt: signed.expiresAt,
    runId: grant.runId,
    buzzBudget: grant.buzzBudget,
  });
}
