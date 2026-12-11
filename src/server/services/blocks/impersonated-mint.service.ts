import { env } from '~/env/server';
import { isImpersonationCut } from '~/server/auth/impersonation-cut';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { trackModActivity } from '~/server/services/moderator.service';
import { getGrantedScopes } from '~/server/services/blocks/scope-grant.service';
import type { SignBlockTokenInput } from '~/server/services/block-token.service';
import type { Session } from '~/types/session';

export type Impersonation = NonNullable<SignBlockTokenInput['impersonation']>;

/** The session's impersonation, or null when it carries none or a part of it is missing or over. */
export function sessionImpersonation(
  session: Pick<Session, 'impersonatedBy' | 'impExp' | 'impId'> | null | undefined,
  now = Date.now()
): Impersonation | null {
  const impersonatedBy = session?.impersonatedBy;
  const impExp = session?.impExp;
  const impId = session?.impId;
  if (!Number.isSafeInteger(impersonatedBy) || (impersonatedBy as number) <= 0) return null;
  if (typeof impExp !== 'number' || !(impExp > now)) return null;
  if (typeof impId !== 'string' || impId === '') return null;
  return { impersonatedBy: impersonatedBy as number, impExp, impId };
}

/**
 * Whether an impersonated session may open this app as `userId`: the brake is on for the
 * moderator, and the app is first-party or the user already holds a current grant or install.
 * Anything unreadable refuses.
 */
export async function admitImpersonatedMint(args: {
  impersonation: Impersonation;
  userId: number;
  appBlockId: string;
}): Promise<boolean> {
  const moderatorId = String(args.impersonation.impersonatedBy);
  const brake = await readFliptBoolean(FLIPT_FEATURE_FLAGS.APP_BLOCKS_IMPERSONATION, moderatorId, {
    userId: moderatorId,
  });
  if (brake !== true) return false;

  // primary: a check guarding a credential mint; an uninstall just written must refuse.
  const block = await dbWrite.appBlock.findUnique({
    where: { id: args.appBlockId },
    select: { app: { select: { userId: true } } },
  });
  if (!block) return false;
  if (env.STAFF_ACT_AS_ACCOUNTS.includes(block.app.userId)) return true;

  const granted = await getGrantedScopes({
    userId: args.userId,
    appBlockId: args.appBlockId,
    db: 'write',
  });
  if (granted.size > 0) return true;
  // primary: a check guarding a credential mint; an uninstall just written must refuse.
  const install = await dbWrite.blockUserSubscription.findFirst({
    where: { userId: args.userId, appBlockId: args.appBlockId, enabled: true },
    select: { id: true },
  });
  return install !== null;
}

/**
 * The impersonation was ended at or after `startedAtMs`, when the mint's request began. A token
 * signed after an exit it raced carries a later `iat` than the cut, so verification alone would
 * let it live; checked after signing, a cut either lands here or lands after the token's `iat`.
 */
export function mintRacedImpersonationCut(
  impersonation: Impersonation,
  userId: number,
  startedAtMs: number
): Promise<boolean> {
  return isImpersonationCut({
    moderatorId: impersonation.impersonatedBy,
    userId,
    iat: Math.floor(startedAtMs / 1000),
  });
}

/** Writes the mint's audit row; false when no row was written, which refuses the mint. */
export async function recordImpersonatedMint(args: {
  impersonation: Impersonation;
  userId: number;
  appBlockId: string;
  appId: string;
  blockInstanceId: string;
  scopes: string[];
  jti: string;
  expiresAt: string;
  path: 'page' | 'private_run';
  staffActAs: boolean;
}): Promise<boolean> {
  try {
    const rows = await trackModActivity(args.impersonation.impersonatedBy, {
      entityType: 'impersonate',
      activity: 'app-token',
      entityId: args.userId,
      details: {
        appBlockId: args.appBlockId,
        appId: args.appId,
        blockInstanceId: args.blockInstanceId,
        scopes: args.scopes.join(' '),
        jti: args.jti,
        expiresAt: args.expiresAt,
        path: args.path,
        impId: args.impersonation.impId,
        staffActAs: String(args.staffActAs),
      },
    });
    return rows === 1;
  } catch {
    return false;
  }
}
