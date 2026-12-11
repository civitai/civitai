import { TRPCError } from '@trpc/server';
import { env } from '~/env/server';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  IMPERSONATION_READ_SCOPES,
  PRIVATE_RUN_BUZZ_CAP,
  STAFF_ACT_AS_SCOPES,
} from '~/shared/constants/block-scope.constants';

/** One impersonation: who is acting, as whom, and the start that binds a grant to it. */
export type StaffActAsSubject = {
  impersonatedBy: number;
  userId: number;
  impExp: number;
  impId: string;
};

export type StaffActAsGrant = { scopes: string[]; budget: number };

/** Both server allowlists admit the pair. An unset or malformed list is empty. */
export function isStaffActAsPair(moderatorId: number, userId: number): boolean {
  return (
    env.STAFF_ACT_AS_MODERATORS.includes(moderatorId) && env.STAFF_ACT_AS_ACCOUNTS.includes(userId)
  );
}

/** The app's owner is a staff account. A missing app is not. */
export async function isStaffOwnedApp(appBlockId: string): Promise<boolean> {
  // primary: guards a staff grant and a staff spend; an ownership change must refuse at once.
  const block = await dbWrite.appBlock.findUnique({
    where: { id: appBlockId },
    select: { app: { select: { userId: true } } },
  });
  return !!block && env.STAFF_ACT_AS_ACCOUNTS.includes(block.app.userId);
}

export function staffActAsGrantKey(
  subject: StaffActAsSubject,
  appBlockId: string
): `${typeof REDIS_KEYS.BLOCKS.STAFF_ACT_AS_GRANT}:${string}` {
  const { impersonatedBy, userId, impExp, impId } = subject;
  return `${REDIS_KEYS.BLOCKS.STAFF_ACT_AS_GRANT}:${impersonatedBy}:${userId}:${impExp}:${impId}:${appBlockId}`;
}

function parseGrant(raw: unknown): StaffActAsGrant | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as Partial<StaffActAsGrant>;
    if (!Array.isArray(value.scopes) || !value.scopes.every((s) => typeof s === 'string')) {
      return null;
    }
    if (!Number.isSafeInteger(value.budget) || (value.budget as number) <= 0) return null;
    return {
      scopes: value.scopes.filter((s) => STAFF_ACT_AS_SCOPES.has(s)),
      budget: value.budget as number,
    };
  } catch {
    return null;
  }
}

/** The grant this impersonation made on the app, or null when there is none or it is unreadable. */
export async function readStaffActAsGrant(
  subject: StaffActAsSubject,
  appBlockId: string,
  now = Date.now()
): Promise<StaffActAsGrant | null> {
  if (!(subject.impExp > now)) return null;
  try {
    return parseGrant(await redis.get(staffActAsGrantKey(subject, appBlockId)));
  } catch {
    return null;
  }
}

/** Stores the grant until the impersonation ends. Throws when the cache is unreachable. */
export async function writeStaffActAsGrant(
  subject: StaffActAsSubject,
  appBlockId: string,
  grant: StaffActAsGrant,
  now = Date.now()
): Promise<void> {
  const ttlSeconds = Math.floor((subject.impExp - now) / 1000);
  if (ttlSeconds <= 0) throw new Error('staff act-as: the impersonation has ended');
  await redis.set(staffActAsGrantKey(subject, appBlockId), JSON.stringify(grant), {
    EX: ttlSeconds,
  });
}

/**
 * The staff act-as grant a mint may sign for: the pair is allowlisted, the app is staff-owned
 * and this impersonation granted it. Null otherwise, and on any read failure.
 */
export async function resolveStaffActAs(
  subject: StaffActAsSubject,
  appBlockId: string
): Promise<StaffActAsGrant | null> {
  if (!isStaffActAsPair(subject.impersonatedBy, subject.userId)) return null;
  try {
    if (!(await isStaffOwnedApp(appBlockId))) return null;
  } catch {
    return null;
  }
  return readStaffActAsGrant(subject, appBlockId);
}

/**
 * An impersonated mint's scopes: the read set, plus, under a staff act-as grant, the granted
 * scopes on the staff list. Everything else is stripped, including a grant the account holds.
 */
export function impersonatedMintScopes(
  scopes: readonly string[],
  staff: StaffActAsGrant | null
): string[] {
  return [...new Set(scopes)].filter(
    (s) =>
      IMPERSONATION_READ_SCOPES.has(s) ||
      (staff !== null && staff.scopes.includes(s) && STAFF_ACT_AS_SCOPES.has(s))
  );
}

const refuse = (message: string, code: 'FORBIDDEN' | 'BAD_REQUEST' = 'FORBIDDEN') =>
  new TRPCError({ code, message, cause: new Error('impersonation_refused') });

/**
 * Admits a grant request from an impersonated session, or throws. The session's own parts,
 * both allowlists and the brake are read here, not trusted from the caller. Only scopes on the
 * staff list, a budget no higher than the moderator's ceiling, and no grant on another app.
 */
export async function admitStaffActAsGrant(
  session: {
    impersonatedBy?: number | null;
    impExp?: number;
    impId?: string;
    user: { id: number };
  },
  input: {
    scopes: string[];
    buzzBudgetPerDay?: number | null;
    from?: string;
    storageImports?: unknown;
  },
  refusedMessage: string,
  now = Date.now()
): Promise<StaffActAsSubject & { budget: number }> {
  const { impersonatedBy, impExp, impId } = session;
  if (
    !Number.isSafeInteger(impersonatedBy) ||
    typeof impExp !== 'number' ||
    !(impExp > now) ||
    typeof impId !== 'string' ||
    impId === '' ||
    !isStaffActAsPair(impersonatedBy as number, session.user.id)
  ) {
    throw refuse(refusedMessage);
  }
  const moderatorId = String(impersonatedBy);
  const brake = await readFliptBoolean(FLIPT_FEATURE_FLAGS.APP_BLOCKS_IMPERSONATION, moderatorId, {
    userId: moderatorId,
  });
  if (brake !== true) throw refuse(refusedMessage);
  if (input.from !== undefined || input.storageImports !== undefined) {
    throw refuse('Grants for another app are not available while viewing as another user');
  }
  if (!input.scopes.every((s) => STAFF_ACT_AS_SCOPES.has(s))) {
    throw refuse('One of these permissions is not available while viewing as another user');
  }
  const budget = input.buzzBudgetPerDay;
  if (typeof budget !== 'number' || budget <= 0 || budget > PRIVATE_RUN_BUZZ_CAP) {
    throw refuse(
      `A daily Buzz budget from 1 to ${PRIVATE_RUN_BUZZ_CAP} is required`,
      'BAD_REQUEST'
    );
  }
  return {
    impersonatedBy: impersonatedBy as number,
    userId: session.user.id,
    impExp,
    impId,
    budget,
  };
}

/**
 * Records an admitted grant: the app must be staff-owned; the audit row is written first and a
 * missing row refuses; then the grant is stored for this impersonation only. The account's own
 * grant and consent rows are never written.
 */
export async function grantStaffActAs(
  subject: StaffActAsSubject & { budget: number },
  appBlockId: string,
  scopes: string[]
): Promise<{ ok: true; granted: string[]; buzzBudgetPerDay: number }> {
  if (!(await isStaffOwnedApp(appBlockId))) {
    throw refuse('This app is not available to act on while viewing as another user');
  }
  let rows = 0;
  try {
    rows = await trackModActivity(subject.impersonatedBy, {
      entityType: 'impersonate',
      activity: 'impersonated-owner-action:grantScopes',
      entityId: subject.userId,
      details: {
        appBlockId,
        scopes: scopes.join(' '),
        budget: String(subject.budget),
        impId: subject.impId,
      },
    });
  } catch {
    rows = 0;
  }
  if (rows !== 1) {
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Audit unavailable' });
  }
  try {
    await writeStaffActAsGrant(subject, appBlockId, { scopes, budget: subject.budget });
  } catch {
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Grant store unavailable' });
  }
  return { ok: true, granted: scopes, buzzBudgetPerDay: subject.budget };
}
