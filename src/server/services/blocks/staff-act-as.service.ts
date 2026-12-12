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

/** An unset or malformed allowlist is empty, so the pair is refused. */
export function isStaffActAsPair(moderatorId: number, userId: number): boolean {
  return (
    env.STAFF_ACT_AS_MODERATORS.includes(moderatorId) && env.STAFF_ACT_AS_ACCOUNTS.includes(userId)
  );
}

/** The impersonation brake is on for the moderator. Unreadable is off. */
export async function isImpersonationBrakeOn(moderatorId: number): Promise<boolean> {
  const id = String(moderatorId);
  return (
    (await readFliptBoolean(FLIPT_FEATURE_FLAGS.APP_BLOCKS_IMPERSONATION, id, { userId: id })) ===
    true
  );
}

/**
 * The moderator may still act as this account now: the pair is allowlisted and the brake reads
 * on. An unreadable flag reads as off (false); null only when the read throws. Callers refuse on
 * anything but true.
 */
export async function isStaffActAsStillAllowed(
  moderatorId: number,
  userId: number
): Promise<boolean | null> {
  if (!isStaffActAsPair(moderatorId, userId)) return false;
  try {
    return await isImpersonationBrakeOn(moderatorId);
  } catch {
    return null;
  }
}

/** The app's owner is this staff account, not merely some staff account. A missing app is not. */
export async function isStaffOwnedApp(appBlockId: string, accountId: number): Promise<boolean> {
  // primary: guards a staff grant and a staff spend; an ownership change must refuse at once.
  const block = await dbWrite.appBlock.findUnique({
    where: { id: appBlockId },
    select: { app: { select: { userId: true } } },
  });
  return !!block && block.app.userId === accountId && env.STAFF_ACT_AS_ACCOUNTS.includes(accountId);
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
 * The staff act-as grant a mint may sign for: the pair is allowlisted, the account owns the app
 * and this impersonation granted it. Null otherwise, and on any read failure.
 */
export async function resolveStaffActAs(
  subject: StaffActAsSubject,
  appBlockId: string
): Promise<StaffActAsGrant | null> {
  if (!isStaffActAsPair(subject.impersonatedBy, subject.userId)) return null;
  try {
    if (!(await isStaffOwnedApp(appBlockId, subject.userId))) return null;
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

type ImpersonatedSession = {
  impersonatedBy?: number | null;
  impExp?: number;
  impId?: string;
  user: { id: number };
};

/** The session's own parts, both allowlists and the brake, or throws `refusedMessage`. */
async function admitStaffSession(
  session: ImpersonatedSession,
  refusedMessage: string,
  now: number
): Promise<StaffActAsSubject> {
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
  if (!(await isImpersonationBrakeOn(impersonatedBy as number))) throw refuse(refusedMessage);
  return {
    impersonatedBy: impersonatedBy as number,
    userId: session.user.id,
    impExp: impExp as number,
    impId: impId as string,
  };
}

/** Reads the session parts, allowlists and brake itself rather than trusting the caller. */
export async function admitStaffActAsGrant(
  session: ImpersonatedSession,
  input: {
    scopes: string[];
    buzzBudgetPerDay?: number | null;
    from?: string;
    storageImports?: unknown;
  },
  refusedMessage: string,
  now = Date.now()
): Promise<StaffActAsSubject & { budget: number }> {
  const subject = await admitStaffSession(session, refusedMessage, now);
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
  return { ...subject, budget };
}

/**
 * The audit row is written first and a missing row refuses; the account's own grant and consent
 * rows are never written.
 */
export async function grantStaffActAs(
  subject: StaffActAsSubject & { budget: number },
  appBlockId: string,
  scopes: string[]
): Promise<{ ok: true; granted: string[]; buzzBudgetPerDay: number }> {
  if (!(await isStaffOwnedApp(appBlockId, subject.userId))) {
    throw refuse('This app is not available to act on while viewing as another user');
  }
  await recordOwnerAction(subject, 'grantScopes', {
    appBlockId,
    scopes: scopes.join(' '),
    budget: String(subject.budget),
  });
  try {
    await writeStaffActAsGrant(subject, appBlockId, { scopes, budget: subject.budget });
  } catch {
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Grant store unavailable' });
  }
  return { ok: true, granted: scopes, buzzBudgetPerDay: subject.budget };
}

/** Writes the owner-action audit row before the action runs; a row that does not land refuses. */
async function recordOwnerAction(
  subject: StaffActAsSubject,
  verb: string,
  details: Record<string, string>
): Promise<void> {
  let rows = 0;
  try {
    rows = await trackModActivity(subject.impersonatedBy, {
      entityType: 'impersonate',
      activity: `impersonated-owner-action:${verb}`,
      entityId: subject.userId,
      details: { ...details, impId: subject.impId },
    });
  } catch {
    rows = 0;
  }
  if (rows !== 1) {
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Audit unavailable' });
  }
}

export type StaffOwnerVerb =
  | 'invite'
  | 'remove'
  | 'updateListing'
  | 'beginListingRevision'
  | 'updateRevisionDraft'
  | 'submitListingRevision';

const LISTING_ID_KEYS = ['appListingId', 'listingId', 'shadowId'] as const;
const OWNER_VERB_LISTING_KEY: Record<StaffOwnerVerb, (typeof LISTING_ID_KEYS)[number]> = {
  invite: 'appListingId',
  remove: 'appListingId',
  updateListing: 'listingId',
  beginListingRevision: 'listingId',
  updateRevisionDraft: 'shadowId',
  submitListingRevision: 'shadowId',
};

/**
 * Admits an owner action from an impersonated session, or throws `refusedMessage`: an allowlisted
 * pair, the brake on, and a listing the acted-as account itself owns. The audit row, naming any
 * collaborator and the repo access it gains or loses, is written before the action.
 */
export async function admitStaffOwnerAction(
  session: ImpersonatedSession,
  verb: StaffOwnerVerb,
  rawInput: unknown,
  refusedMessage: string,
  now = Date.now()
): Promise<void> {
  const subject = await admitStaffSession(session, refusedMessage, now);
  const input = (rawInput ?? {}) as Record<string, unknown>;
  // The gate reads the raw input before the schema strips unknown keys, so it must read the one key
  // the procedure itself uses: a second id key would let the check pass on a decoy listing.
  const key = OWNER_VERB_LISTING_KEY[verb];
  if (LISTING_ID_KEYS.some((k) => k !== key && k in input)) throw refuse(refusedMessage);
  const listingId = input[key];
  if (typeof listingId !== 'string' || listingId === '') throw refuse(refusedMessage);
  const { resolveListingAccess } = await import('~/server/services/blocks/app-access.service');
  // primary: ownership decides an owner action; a lagging replica could miss a transfer.
  const access = await resolveListingAccess(listingId, subject.userId, dbWrite);
  if (access?.role !== 'owner') throw refuse(refusedMessage);
  const target = input.targetUserId;
  await recordOwnerAction(subject, verb, {
    appListingId: listingId,
    ...(typeof target === 'number'
      ? {
          targetUserId: String(target),
          repoAccess: verb === 'invite' ? 'write granted on accept' : 'write revoked',
        }
      : {}),
  });
}

/** The submit gate, before the body is read; `recordStaffSubmitVersion` audits once it is. */
export async function admitStaffSubmitVersion(
  session: ImpersonatedSession,
  refusedMessage: string,
  now = Date.now()
): Promise<StaffActAsSubject> {
  return admitStaffSession(session, refusedMessage, now);
}

/** The bundle hash joins the audit row to the PublishRequest it creates, and so to its app. */
export async function recordStaffSubmitVersion(
  subject: StaffActAsSubject,
  bundleSha256: string
): Promise<void> {
  await recordOwnerAction(subject, 'submit-version', { bundleSha256 });
}
