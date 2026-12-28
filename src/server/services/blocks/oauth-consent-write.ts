import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { bustBuzzLimitCache } from '~/server/http/orchestrator/api-key-spend';
import { logToAxiom, safeError } from '~/server/logging/client';
import type { BuzzLimit } from '~/server/schema/api-key.schema';

// Apart from oauth-consent-sync: that service's imports lead back to the App Assistant, which
// writes its consent here (docs/dev/import-cycles.md).

function sameLimit(a: BuzzLimit | null, b: BuzzLimit | null): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function writeOauthConsent(opts: {
  userId: number;
  clientId: string;
  scope: bigint;
  buzzLimit: BuzzLimit | null;
  /**
   * The limit to write, from the one the row holds now. Runs with the row locked, so a concurrent
   * write cannot land between the read and the write. Without it, `buzzLimit` is written as is.
   */
  mergeBuzzLimit?: (existing: BuzzLimit | null) => BuzzLimit | null;
}): Promise<void> {
  const { userId, clientId, scope, mergeBuzzLimit } = opts;
  const { existing, buzzLimit } = await dbWrite.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT 1 FROM "OauthConsent" WHERE "userId" = ${userId} AND "clientId" = ${clientId} FOR UPDATE`;
    const existing = await tx.oauthConsent.findUnique({
      where: { userId_clientId: { userId, clientId } },
      select: { buzzLimit: true, scope: true },
    });
    const current = (existing?.buzzLimit as BuzzLimit | null | undefined) ?? null;
    const buzzLimit = mergeBuzzLimit ? mergeBuzzLimit(current) : opts.buzzLimit;
    // Nothing changes: skip the write, and with it the orchestrator cache bust.
    if (existing && existing.scope === scope && sameLimit(current, buzzLimit))
      return { existing, buzzLimit };
    await tx.oauthConsent.upsert({
      where: { userId_clientId: { userId, clientId } },
      create: { userId, clientId, scope, buzzLimit: buzzLimit ?? Prisma.DbNull },
      update: { scope, buzzLimit: buzzLimit ?? Prisma.DbNull },
      select: { id: true },
    });
    return { existing, buzzLimit };
  });

  if (existing && !sameLimit(existing.buzzLimit as BuzzLimit | null, buzzLimit)) {
    try {
      await bustBuzzLimitCache({ userId, subject: { type: 'oauth', id: clientId } });
    } catch (err) {
      logToAxiom({
        type: 'oauth.bust-cache.failed',
        message: `bust-cache failed for oauth client ${clientId} user ${userId}`,
        error: safeError(err),
      });
    }
  }
}
