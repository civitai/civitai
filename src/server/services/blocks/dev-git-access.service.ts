/**
 * App Blocks Phase 3 (git-push self-service) — per-user Forgejo identity.
 *
 * The first time a developer asks for git access to one of their apps we LAZILY
 * provision them a scoped Forgejo identity + token, persisted in
 * `app_dev_forgejo_identity` (1:1 with the civitai userId). Subsequent requests
 * read the stored token; we NEVER re-mint (Forgejo can't recover a user's
 * password, so the DB row is the source of truth for the token).
 *
 * Isolation: the Forgejo user is `restricted:true` (no ambient access) and is
 * granted `write` ONLY on its own civitai-apps/<slug> repo(s) by the router
 * (addCollaborator). A push parks a pending review request and can NEVER deploy
 * without mod approval — the no-trust-on-push gate is unchanged.
 *
 * The Forgejo handle is `dev-${userId}` (numeric → always a valid, unique,
 * stable Forgejo username — the civitai username can carry invalid chars or
 * collide, and can be changed by the user). The email is non-routable
 * (`dev-${userId}@apps.civitai.invalid`) — Forgejo requires a unique email but
 * we never send to it.
 *
 * The stored token (the user's Forgejo PAT, scope `write:repository`) is
 * AES-256-GCM encrypted at rest keyed on NEXTAUTH_SECRET (see encryptToken).
 *
 * dbRead/dbWrite are statically imported (the app-wide convention — 262 call
 * sites vs 3 using the dynamic form). This module is itself only ever
 * dynamic-imported by its consumer (blocks.router's getMyAppRepo), so there's no
 * load-time-side-effect concern to avoid; importing the real client also gives
 * readIdentity proper Prisma types (a hand-rolled `{ findUnique: … }` param shape
 * is not structurally assignable from PrismaClient and broke the prod tsc build).
 * The heavier Forgejo client + env are still imported lazily inside the function.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { dbRead, dbWrite } from '~/server/db/client';

// gitea-1.22 fine-grained token scope for repo write (implies read). The dev
// only ever pushes to their own repo, so write:repository is the full ceiling.
const FORGEJO_TOKEN_SCOPES = ['write:repository'];
const FORGEJO_TOKEN_NAME = 'civitai-git-push';

const GCM_ALGORITHM = 'aes-256-gcm';

/**
 * Derive a stable 32-byte AES key from NEXTAUTH_SECRET. NEXTAUTH_SECRET is an
 * existing always-present server secret (also keys key-generator's secret hash
 * + civ-token). SHA-256 normalises whatever its length is to the 32 bytes
 * aes-256 needs.
 */
function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/**
 * AES-256-GCM encrypt a token to a single self-describing string:
 *   <iv-hex>:<authTag-hex>:<ciphertext-hex>
 * GCM (over the CBC the legacy key-generator helper uses) gives us tamper
 * detection — a corrupted/forged ciphertext fails decryptToken loudly rather
 * than yielding a silently-wrong token.
 */
function encryptToken(plaintext: string, secret: string): string {
  const key = deriveKey(secret);
  const iv = randomBytes(12); // 96-bit nonce — the GCM-recommended size.
  const cipher = createCipheriv(GCM_ALGORITHM, new Uint8Array(key), new Uint8Array(iv));
  const enc = Buffer.concat([
    new Uint8Array(cipher.update(plaintext, 'utf8')),
    new Uint8Array(cipher.final()),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptToken(packed: string, secret: string): string {
  const [ivHex, tagHex, dataHex] = packed.split(':');
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error('app_dev_forgejo_identity: malformed encrypted token');
  }
  const key = deriveKey(secret);
  const decipher = createDecipheriv(
    GCM_ALGORITHM,
    new Uint8Array(key),
    new Uint8Array(Buffer.from(ivHex, 'hex'))
  );
  decipher.setAuthTag(new Uint8Array(Buffer.from(tagHex, 'hex')));
  const dec = Buffer.concat([
    new Uint8Array(decipher.update(new Uint8Array(Buffer.from(dataHex, 'hex')))),
    new Uint8Array(decipher.final()),
  ]);
  return dec.toString('utf8');
}

/** The deterministic Forgejo handle for a civitai user. */
export function forgejoUsernameForUser(userId: number): string {
  return `dev-${userId}`;
}

/** The civitai user behind a `dev-<userId>` handle; null for any other account (e.g. the service account). */
export function userIdForForgejoUsername(username: string | undefined): number | null {
  const m = username?.match(/^dev-(\d+)$/);
  return m ? Number(m[1]) : null;
}

export type ForgejoIdentity = { forgejoUsername: string; token: string };

type IdentityRow = {
  forgejoUsername: string;
  forgejoTokenEncrypted: string;
  createdAt: Date;
};

async function readIdentity(userId: number): Promise<IdentityRow | null> {
  return (await dbRead.appDevForgejoIdentity.findUnique({
    where: { userId },
    select: { forgejoUsername: true, forgejoTokenEncrypted: true, createdAt: true },
  })) as IdentityRow | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// How long a non-owner waits for the owner to land the token before giving up.
// Covers the owner's create-user + mint-token Forgejo round-trips (~1s) with
// generous headroom; a timeout surfaces as a retryable error, not a wedge.
const PROVISION_WAIT_TRIES = 25;
const PROVISION_WAIT_MS = 200;

// A placeholder (empty-token) claim row this old is treated as ABANDONED — the
// owner died hard (pod kill) between the claim and the token write, so its
// catch-rollback never ran. Must comfortably exceed PROVISION_WAIT (~5s) +
// realistic provisioning latency so a slow-but-live owner is never stolen from.
const STALE_CLAIM_MS = 60_000;

/**
 * Read-or-provision the caller's Forgejo identity, returning their decrypted
 * push token. Concurrency-safe via a DB CLAIM (no advisory locks, so it's
 * correct under transaction-pooling pgbouncer):
 *
 *   - HIT: a COMPLETE row (non-empty token) exists → decrypt + return, no
 *     Forgejo calls.
 *   - CLAIM: insert a placeholder row (empty token). The (userId) PK lets
 *     exactly ONE concurrent caller win the insert and become the provisioning
 *     owner; the rest get P2002 and WAIT for the owner's token to land.
 *   - OWNER: create the restricted Forgejo user, mint a `write:repository`
 *     token (through the internal token minter when FORGEJO_TOKEN_MINTER_URL and
 *     FORGEJO_TOKEN_MINTER_SECRET are set, otherwise HTTP-Basic-authed as that
 *     user with its creation password), and UPDATE the claim row with the
 *     encrypted token. On any failure, the claim row is rolled back so the next
 *     attempt re-provisions cleanly (no wedged empty row).
 *
 * Edge — "Forgejo user exists but we hold a fresh claim" (a true orphan: a prior
 * provision half-failed leaving a Forgejo user but no DB row): createForgejoUser
 * returns `created:false`/`password:null` (the password is unrecoverable). We
 * delete + recreate the Forgejo user to control a fresh password, then mint.
 * The minter path recreates too: no password is needed there, but the orphan
 * may still hold tokens (one of them under our token name, which blocks a mint).
 * This is now SAFE under concurrency because we hold the claim — no other caller
 * can be minting against the same Forgejo user. The deleted user owns no repos
 * (it's only ever a collaborator on platform-owned civitai-apps/<slug>), so the
 * purge never touches app code.
 */
export async function ensureForgejoIdentity(userId: number): Promise<ForgejoIdentity> {
  const { env } = await import('~/env/server');

  const secret = env.NEXTAUTH_SECRET;
  if (!secret) throw new Error('NEXTAUTH_SECRET not configured — cannot encrypt Forgejo token');

  const forgejoUsername = forgejoUsernameForUser(userId);

  // Fast path: a COMPLETE identity already exists (non-empty token).
  const fast = await readIdentity(userId);
  if (fast && fast.forgejoTokenEncrypted) {
    return {
      forgejoUsername: fast.forgejoUsername,
      token: decryptToken(fast.forgejoTokenEncrypted, secret),
    };
  }

  // Claim provisioning by inserting a placeholder (empty-token) row.
  let owner = false;
  try {
    await dbWrite.appDevForgejoIdentity.create({
      data: { userId, forgejoUsername, forgejoTokenEncrypted: '' },
    });
    owner = true;
  } catch (err) {
    if ((err as { code?: unknown })?.code !== 'P2002') throw err;
  }

  if (!owner) {
    // Someone else owns provisioning (or a complete row appeared between the
    // fast path and the claim). Wait a bounded time for the token to land —
    // OR, if the claim row is ABANDONED (empty token + older than the stale
    // threshold: an owner that died mid-provision so its rollback never ran),
    // atomically reclaim it and become the owner ourselves, so the user can
    // never be permanently wedged behind a dead claim.
    for (let i = 0; i < PROVISION_WAIT_TRIES; i++) {
      const row = await readIdentity(userId);
      if (row && row.forgejoTokenEncrypted) {
        return {
          forgejoUsername: row.forgejoUsername,
          token: decryptToken(row.forgejoTokenEncrypted, secret),
        };
      }
      if (
        row &&
        !row.forgejoTokenEncrypted &&
        Date.now() - row.createdAt.getTime() > STALE_CLAIM_MS
      ) {
        // Reclaim the abandoned claim. Guard on a RANGE (still empty + still
        // older than the threshold), NOT exact createdAt equality — Postgres
        // timestamptz(6) keeps microseconds but Prisma reads a millisecond Date,
        // so an equality match would spuriously fail. The range + the row lock
        // serialize concurrent reclaimers: the first updateMany bumps createdAt
        // to now; a competing one re-evaluates the predicate post-commit (no
        // longer < threshold) → count 0. Exactly one reclaimer wins.
        const reclaimed = await dbWrite.appDevForgejoIdentity.updateMany({
          where: {
            userId,
            forgejoTokenEncrypted: '',
            createdAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) },
          },
          data: { createdAt: new Date() },
        });
        if (reclaimed.count === 1) {
          owner = true;
          break;
        }
      }
      await sleep(PROVISION_WAIT_MS);
    }
    if (!owner) {
      throw new Error('Forgejo identity provisioning is taking too long — please retry');
    }
  }

  // We own provisioning. Create the user + mint the token + fill in the claim.
  // Any failure rolls back the claim so a retry can re-provision cleanly.
  try {
    const {
      createForgejoUser,
      mintForgejoUserToken,
      mintForgejoUserTokenViaMinter,
      isForgejoTokenMinterConfigured,
      deleteForgejoUser,
    } = await import('./forgejo.service');
    // With the token minter configured, the token is minted without the user's
    // password, so the password createForgejoUser returns is not needed (Forgejo's
    // admin create still requires one; it is generated and discarded).
    const useMinter = isForgejoTokenMinterConfigured();
    const email = `dev-${userId}@apps.civitai.invalid`;
    let { password, created } = await createForgejoUser({ username: forgejoUsername, email });
    if (!created || (!useMinter && !password)) {
      // True orphan — safe to recreate: we hold the claim, no concurrent minter.
      // Recreated on the minter path too: it clears any tokens the orphan still
      // holds (including one under FORGEJO_TOKEN_NAME, which would block a mint).
      await deleteForgejoUser(forgejoUsername);
      const recreated = await createForgejoUser({ username: forgejoUsername, email });
      if (!recreated.created || (!useMinter && !recreated.password)) {
        throw new Error(
          `Forgejo user ${forgejoUsername} could not be (re)created with a known password`
        );
      }
      password = recreated.password;
    }

    const token = useMinter
      ? await mintForgejoUserTokenViaMinter({
          username: forgejoUsername,
          name: FORGEJO_TOKEN_NAME,
          scopes: FORGEJO_TOKEN_SCOPES,
        })
      : await mintForgejoUserToken({
          username: forgejoUsername,
          password: password!,
          name: FORGEJO_TOKEN_NAME,
          scopes: FORGEJO_TOKEN_SCOPES,
        });

    // Fill the token ONLY while the row is still our empty claim. If we stalled
    // >STALE_CLAIM_MS and a waiter reclaimed + filled it (against a possibly
    // RECREATED Forgejo user), our token is dead — don't overwrite the winner's
    // good token with it. count 0 → we were superseded: return the winner's
    // stored token instead of persisting a dead one.
    const filled = await dbWrite.appDevForgejoIdentity.updateMany({
      where: { userId, forgejoTokenEncrypted: '' },
      data: { forgejoTokenEncrypted: encryptToken(token, secret) },
    });
    if (filled.count === 1) {
      return { forgejoUsername, token };
    }
    const winner = await readIdentity(userId);
    if (winner && winner.forgejoTokenEncrypted) {
      return {
        forgejoUsername: winner.forgejoUsername,
        token: decryptToken(winner.forgejoTokenEncrypted, secret),
      };
    }
    throw new Error('Forgejo identity provisioning was superseded — please retry');
  } catch (err) {
    // Roll back ONLY a still-empty claim (ours). If a reclaimer already filled
    // the row with a valid token, a blind delete would nuke their good row —
    // deleteMany guarded on the empty token leaves it intact.
    await dbWrite.appDevForgejoIdentity
      .deleteMany({ where: { userId, forgejoTokenEncrypted: '' } })
      .catch(() => {});
    throw err;
  }
}

// Exported for unit tests (encrypt/decrypt round-trip without booting Prisma).
export const __testing = { encryptToken, decryptToken, deriveKey };
