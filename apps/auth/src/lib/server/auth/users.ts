import { randomBytes, randomInt } from 'crypto';
import { isSystemAccountMeta, MODERATION_ACCOUNT_USERNAME, type SessionUser } from '@civitai/auth';
import { resemblesReservedUsername } from '@civitai/shared/username-lookalike';
import { db } from '../db/db';
import { toSessionUser } from './session';
import { logNewAccountMethodSwitch } from './last-method';
import type { NormalizedProfile } from './providers';

// Username assignment — mirrors the main app's NextAuth `events.createUser` / `setUserName`
// (next-auth-options.ts): sanitize a seed (email/name), suffix a random 3-digit int, and retry
// on the unique-constraint collision. New users MUST get a username — a null one breaks main-app
// invariants (profile routes, etc.). We assign it after insert (rather than inserting a raw
// provider username, which can collide and 500 the insert).
const sanitizeSeed = (s: string) => s.split('@')[0].replace(/[^A-Za-z0-9_]/g, '');

const randomSeed = (len: number) =>
  randomBytes(len * 2)
    .toString('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, len);

async function assignUsername(
  userId: number | undefined,
  seeds: Array<string | null | undefined>
): Promise<void> {
  if (userId == null) return;
  const candidates = seeds
    .map((s) => (s ? sanitizeSeed(s.trim()) : ''))
    .filter((s) => s.length > 0);
  candidates.push(`${randomSeed(5)}_`); // always-available fallback, like generateToken(5) + '_'

  for (const base of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const username = `${base}${randomInt(100, 1000)}`;
      // Onboarding would force a rename, but until then the account would pass as the moderation one.
      if (resemblesReservedUsername(username, MODERATION_ACCOUNT_USERNAME)) break;
      try {
        await db.updateTable('User').set({ username }).where('id', '=', userId).execute();
        return;
      } catch {
        // unique-constraint collision — retry with a fresh suffix (then the next seed)
      }
    }
  }
  // Extremely unlikely (the random fallback collided 2×); leave username unset rather than throw.
}

/** Record the scope the provider actually GRANTED on an existing Account (ports legacy `updateAccountScope`).
 *  No-op when no scope came back, so a token response without `scope` never wipes a stored one. */
async function setAccountScope(
  provider: string,
  providerAccountId: string,
  scope: string | null
): Promise<void> {
  if (!scope) return;
  await db
    .updateTable('Account')
    .set({ scope })
    .where('provider', '=', provider)
    .where('providerAccountId', '=', providerAccountId)
    .execute();
}

/** A sign-in resolved to an account nobody may sign in to: a deleted one, or a system account (API-key
 *  only). Neither a magic link to its inbox nor an OAuth identity on its address may open a session
 *  for it or link to it. */
export class AccountSignInRefusedError extends Error {
  constructor() {
    super('This account cannot sign in');
    this.name = 'AccountSignInRefusedError';
  }
}

/** Does this user carry the system-account marker in `User.meta`? */
export async function isSystemAccountUser(userId: number): Promise<boolean> {
  const row = await db
    .selectFrom('User')
    .select('meta')
    .where('id', '=', userId)
    .executeTakeFirst();
  return isSystemAccountMeta(row?.meta);
}

function assertMaySignIn(user: { meta: unknown; deletedAt: Date | string | null }): void {
  if (user.deletedAt || isSystemAccountMeta(user.meta)) throw new AccountSignInRefusedError();
}

/** True if a user already exists for this exact email — used to allow EXISTING users with a `+`-alias email to
 *  sign in while blocking NEW `+`-alias signups (the legacy plus-address anti-abuse gate). */
export async function userExistsByEmail(email: string): Promise<boolean> {
  const row = await db
    .selectFrom('User')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirst();
  return !!row;
}

/** True if this provider identity is already linked — i.e. a RETURNING user, not a signup. */
export async function isLinkedAccount(provider: string, providerAccountId: string) {
  const row = await db
    .selectFrom('Account')
    .select('userId')
    .where('provider', '=', provider)
    .where('providerAccountId', '=', providerAccountId)
    .executeTakeFirst();
  return !!row;
}

// Resolve (or provision) a Civitai user for an upstream OAuth profile, then link the Account.
// Mirrors NextAuth's adapter behavior: match by linked account → verified email → create.
export async function findOrCreateUser(
  provider: string,
  profile: NormalizedProfile,
  scope: string | null = null,
  { lastMethod }: { lastMethod?: string | null } = {}
): Promise<SessionUser> {
  // 1. Already-linked account.
  const linked = await db
    .selectFrom('Account')
    .select('userId')
    .where('provider', '=', provider)
    .where('providerAccountId', '=', profile.providerAccountId)
    .executeTakeFirst();

  if (linked) {
    const user = await db
      .selectFrom('User')
      .select(['meta', 'deletedAt'])
      .where('id', '=', linked.userId)
      .executeTakeFirst();
    if (user) assertMaySignIn(user);
  }

  let userId = linked?.userId;
  // Returning user — record any newly-granted scope (e.g. a Discord re-login that just approved
  // role_connections.write), so the linked-roles flow sees it without a separate connect step.
  if (linked) await setAccountScope(provider, profile.providerAccountId, scope);

  // 2. Otherwise link to an existing user by email — but ONLY if the provider VERIFIED it. This is
  //    the safe analogue of the main app's `allowDangerousEmailAccountLinking` (Google/GitHub):
  //    those providers verify emails, so a 2nd-provider login on the same verified address links to
  //    the existing user (no duplicate) — but we deliberately DON'T link on an UNverified email,
  //    which would be an account-takeover vector. (GitHub private emails are recovered + marked
  //    verified in fetchProfile, so this path covers them too.)
  if (!userId && profile.email && profile.emailVerified) {
    const existing = await db
      .selectFrom('User')
      .select(['id', 'meta', 'deletedAt'])
      .where('email', '=', profile.email)
      .executeTakeFirst();
    if (existing) {
      assertMaySignIn(existing);
      userId = existing.id;
      await db
        .insertInto('Account')
        .values({
          userId,
          type: 'oauth',
          provider,
          providerAccountId: profile.providerAccountId,
          scope,
        })
        .execute();
    }
  }

  // 3. Otherwise create a fresh user + account. Omitted NOT-NULL columns use their DB defaults.
  // username is assigned post-insert (see assignUsername) — never the raw provider handle.
  if (!userId) {
    const created = await db
      .insertInto('User')
      .values({
        // Persist a provider email as the account's canonical (citext-UNIQUE) email ONLY when the provider
        // VERIFIED it. An unverified provider email (e.g. Discord verified:false) is untrustworthy: storing it
        // both squats the victim's unique-email slot AND lets step 2's verified-email link later fold the
        // victim's real login into this account (takeover). Mirrors the emailVerified gate just below.
        email: profile.email && profile.emailVerified ? profile.email : null,
        username: null,
        // Deliberately never persisted: the OAuth provider's name is unverified, user-controlled,
        // and outlives a (soft) account deletion. It still seeds the username below, from the profile.
        // The live NCMEC path (csam.service-new.ts) reads it only as the REPORTER's firstName, so staff
        // accounts created from here on file reports without one — expected; they carry their email.
        name: null,
        // Legacy behavior: never store the provider's avatar — users set their own profile picture, and an
        // unmoderated provider avatar shouldn't be displayed by default.
        image: null,
        emailVerified: profile.email && profile.emailVerified ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    userId = created.id;
    await db
      .insertInto('Account')
      .values({
        userId,
        type: 'oauth',
        provider,
        providerAccountId: profile.providerAccountId,
        scope,
      })
      .execute();
    await assignUsername(userId, [profile.email, profile.name, profile.username]);
    logNewAccountMethodSwitch(lastMethod, provider);
  }

  // Read back via db — read-your-writes (the user may have just been created on primary).
  const row = await db
    .selectFrom('User')
    .selectAll()
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  // Again: the account may have been deleted since it was matched.
  assertMaySignIn(row);

  return toSessionUser(row);
}

export type LinkResult = 'linked' | 'already-linked' | 'conflict';

/**
 * Attach an upstream OAuth provider to an EXISTING user's account — the "Connect" flow on the account page.
 * Unlike findOrCreateUser this NEVER creates a user or establishes a session; it just adds the Account row for
 * the already-signed-in user. Returns 'conflict' when that provider identity is already linked to a DIFFERENT
 * user (the caller surfaces "already connected to another account"), 'already-linked' if it's this same user.
 */
export async function linkAccountToUser(
  userId: number,
  provider: string,
  profile: NormalizedProfile,
  scope: string | null = null
): Promise<LinkResult> {
  const existing = await db
    .selectFrom('Account')
    .select('userId')
    .where('provider', '=', provider)
    .where('providerAccountId', '=', profile.providerAccountId)
    .executeTakeFirst();

  if (existing) {
    if (existing.userId !== userId) return 'conflict';
    // Re-running "Connect" for the same user (e.g. to grant a new scope like Discord role_connections.write).
    await setAccountScope(provider, profile.providerAccountId, scope);
    return 'already-linked';
  }

  await db
    .insertInto('Account')
    .values({
      userId,
      type: 'oauth',
      provider,
      providerAccountId: profile.providerAccountId,
      scope,
    })
    .execute();
  return 'linked';
}

/** A magic link for an address that may only sign in to an account that already has it. */
export class NoAccountForEmailError extends Error {
  constructor() {
    super('No account for this email address');
    this.name = 'NoAccountForEmailError';
  }
}

// Email magic-link sign-in: clicking the verified link proves email ownership, so the user is
// created (or matched) with emailVerified set. `allowCreate: false` matches an existing user only.
export async function findOrCreateUserByEmail(
  email: string,
  {
    allowCreate = true,
    lastMethod,
    onCreate,
  }: {
    allowCreate?: boolean;
    lastMethod?: string | null;
    /** Called once when this call created the account. */
    onCreate?: () => void;
  } = {}
): Promise<SessionUser> {
  const existing = await db
    .selectFrom('User')
    .select(['id', 'meta', 'deletedAt'])
    .where('email', '=', email)
    .executeTakeFirst();
  if (existing) assertMaySignIn(existing);

  let userId = existing?.id;
  if (!userId && !allowCreate) throw new NoAccountForEmailError();
  if (!userId) {
    const created = await db
      .insertInto('User')
      .values({ email, emailVerified: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    userId = created.id;
    await assignUsername(userId, [email]);
    logNewAccountMethodSwitch(lastMethod, 'email');
    onCreate?.();
  } else {
    // Mark verified if it wasn't already.
    await db
      .updateTable('User')
      .set({ emailVerified: new Date() })
      .where('id', '=', userId)
      .where('emailVerified', 'is', null)
      .where('deletedAt', 'is', null)
      .execute();
  }

  const row = await db
    .selectFrom('User')
    .selectAll()
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  // Again: the account may have been deleted since it was matched.
  assertMaySignIn(row);

  return toSessionUser(row);
}
