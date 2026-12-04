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
}): Promise<void> {
  const { userId, clientId, scope, buzzLimit } = opts;
  const existing = await dbWrite.oauthConsent.findUnique({
    where: { userId_clientId: { userId, clientId } },
    select: { buzzLimit: true },
  });
  await dbWrite.oauthConsent.upsert({
    where: { userId_clientId: { userId, clientId } },
    create: { userId, clientId, scope, buzzLimit: buzzLimit ?? Prisma.DbNull },
    update: { scope, buzzLimit: buzzLimit ?? Prisma.DbNull },
    select: { id: true },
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
