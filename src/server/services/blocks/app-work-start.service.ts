/**
 * App Blocks — "WORK ON THIS APP": building the seed App Assistant creates the team's workspace
 * copy from.
 *
 * `startAppWork` reads the version `resolveWorkTarget` picks (the team's newest submit: a
 * team member's pending version, else the latest approved build), from the bytes that version
 * actually is (`readRequestBundle`: the stored upload, or the repo at the submitted sha, never a
 * branch head), and stages it in the fork seed store the sandbox service downloads from.
 *
 * Built like a fork's seed (`buildSeedZip`: the same exclusions, so no `.env*`, dependencies or
 * build output; the same size caps; deterministic bytes; presigned for 10 minutes on the seed
 * host only; deleted again when a start fails after uploading) with a different manifest rewrite:
 * the app is the SAME app, so its `blockId`, `storage.imports`, `repository` and `bugs` are kept,
 * and only the platform-owned `iframe.src` goes. A manifest whose `blockId` is not the app's slug
 * is refused rather than loaded under the wrong name.
 *
 * 🔴 NOTHING IS WRITTEN: no fork session, no source repo, no database row. The only side effects
 * are the rate-limit counters and the seed object.
 *
 * 🔴 ANYONE OUTSIDE THE TEAM GETS NOT_FOUND with the same message as a missing app, so a pending
 * version's existence never reaches them.
 */

import type { IncomingMessage } from 'http';
import type { NextApiRequest } from 'next';
import { TRPCError } from '@trpc/server';

import { REDIS_KEYS } from '~/server/redis/client';
import { logToAxiom } from '~/server/logging/client';
import {
  buildSeedZip,
  consumeStartWindows,
  FORK_SEED_MAX_BYTES,
  FORK_SEED_MAX_FILES,
  readSeedSourceFiles,
  type ForkSeed,
  type ForkSeedZip,
  type StartWindows,
} from '~/server/services/blocks/app-fork-start.service';
import type {
  AppWorkTarget,
  WorkListingRef,
} from '~/server/services/blocks/app-work-target.service';
import {
  WORK_APP_UNAVAILABLE_MESSAGE,
  WORK_BLOCK_ID_MISMATCH_MESSAGE,
  WORK_BUSY_MESSAGE,
  WORK_SETTING_DISABLED_MESSAGE,
  WORK_SOURCE_UNREADABLE_MESSAGE,
  WORK_START_LIMIT_IDS,
  WORK_TOO_LARGE_MESSAGE,
  WORK_UNAVAILABLE_HERE_MESSAGE,
  workRateLimitedMessage,
} from '~/shared/constants/app-work.constants';
import { deleteIframeSrc, sourceFingerprint } from '~/shared/utils/app-source-fingerprint';
import { CacheTTL } from '~/server/common/constants';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import type { SessionUser } from '~/types/session';

const WORK_START_WINDOWS: StartWindows = {
  limitIds: WORK_START_LIMIT_IDS,
  label: 'consumeWorkStart',
  keyBase: REDIS_KEYS.BLOCKS.WORK_RATE_LIMIT,
  rateLimitedMessage: workRateLimitedMessage,
  busyMessage: WORK_BUSY_MESSAGE,
};

/**
 * The work seed's archive from the version's files: {@link buildSeedZip} with the manifest kept
 * as the team wrote it except the platform-owned `iframe.src`. Refuses (PRECONDITION_FAILED) a
 * manifest whose `blockId` is not `slug`.
 */
export function buildWorkSeedZip(
  entries: Array<{ path: string; content: Buffer }>,
  slug: string
): Promise<ForkSeedZip> {
  return buildSeedZip(
    entries,
    (manifest) => {
      if (manifest.blockId !== slug) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: WORK_BLOCK_ID_MISMATCH_MESSAGE,
        });
      }
      deleteIframeSrc(manifest);
    },
    WORK_SOURCE_UNREADABLE_MESSAGE
  );
}

/** The seed object's key: under the seed store's lifecycle prefix, one folder per user and app. */
export function workSeedKey(userId: number, slug: string, sha256: string): string {
  return `fork-seeds/work-${userId}-${slug}/${sha256}.zip`;
}

export type WorkStartResult = Pick<
  AppWorkTarget,
  'slug' | 'appName' | 'version' | 'state' | 'notice' | 'publishRequestId'
> & { seed: ForkSeed };

export type StartAppWorkInput = {
  user: SessionUser;
  /** The listing, by id (an entry point) or slug (the App Assistant page's `?work=`). */
  listing: WorkListingRef;
  /** The request, for the App Assistant feature gate. */
  req?: NextApiRequest | IncomingMessage;
};

/**
 * Build and stage the "Work on this app" seed of the listing for `user`.
 *
 * Refuses, in order (each with its exact message, pinned by the tests):
 *   - an account App Assistant refuses, or a user without App Assistant → FORBIDDEN, App
 *     Assistant's own message;
 *   - the `app-blocks-work-on-app` rollout flag off → FORBIDDEN;
 *   - no seed store in this environment → PRECONDITION_FAILED;
 *   - no target for this user (not on the team, missing, off-site, nothing to load) → NOT_FOUND;
 *   - over the per-user rate limit → TOO_MANY_REQUESTS (SERVICE_UNAVAILABLE when the counter
 *     cannot be read);
 *   - a version too large, without a manifest, or whose manifest names another app →
 *     PRECONDITION_FAILED.
 */
export async function startAppWork(input: StartAppWorkInput): Promise<WorkStartResult> {
  const { user } = input;

  const { getAppAssistantRefusal } = await import(
    '~/server/services/app-assistant/app-assistant.service'
  );
  const refusal = await getAppAssistantRefusal({ user, req: input.req });
  if (refusal) throw new TRPCError({ code: 'FORBIDDEN', message: refusal.error });

  const { isAppBlocksWorkEnabled } = await import('~/server/services/app-blocks-flag');
  if (!(await isAppBlocksWorkEnabled({ user }))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: WORK_SETTING_DISABLED_MESSAGE });
  }

  const { forkSeedStoreConfig, stageForkSeed, deleteForkSeed, isAcceptableSeedUrl } = await import(
    '~/utils/fork-seed-s3'
  );
  const store = forkSeedStoreConfig();
  if (!store) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: WORK_UNAVAILABLE_HERE_MESSAGE });
  }

  const [{ dbRead }, { resolveWorkTarget }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/services/blocks/app-work-target.service'),
  ]);
  const target = await resolveWorkTarget(dbRead, { ...input.listing, userId: user.id });
  if (!target) {
    throw new TRPCError({ code: 'NOT_FOUND', message: WORK_APP_UNAVAILABLE_MESSAGE });
  }

  await consumeStartWindows(user, WORK_START_WINDOWS);

  let uploadedKey: string | null = null;
  try {
    const request = await dbRead.appBlockPublishRequest.findUnique({
      where: { id: target.publishRequestId },
      select: { id: true, slug: true, bundleKey: true, forgejoCommitSha: true },
    });
    if (!request) {
      throw new TRPCError({ code: 'NOT_FOUND', message: WORK_APP_UNAVAILABLE_MESSAGE });
    }
    const { readRequestBundle } = await import('./publish-request.service');
    const bundle = await readRequestBundle(request);
    const seedZip = await buildWorkSeedZip(
      await readSeedSourceFiles(bundle, WORK_TOO_LARGE_MESSAGE),
      target.slug
    );
    if (seedZip.buffer.length > FORK_SEED_MAX_BYTES || seedZip.files.length > FORK_SEED_MAX_FILES) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: WORK_TOO_LARGE_MESSAGE });
    }

    const key = workSeedKey(user.id, target.slug, seedZip.sha256);
    uploadedKey = key;
    const url = await stageForkSeed(key, seedZip.buffer);
    if (!isAcceptableSeedUrl(url, store.endpoint)) {
      // A URL the sandbox service would refuse (another host): refused here, as for a fork.
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: WORK_UNAVAILABLE_HERE_MESSAGE });
    }
    return {
      slug: target.slug,
      appName: target.appName,
      version: target.version,
      state: target.state,
      notice: target.notice,
      publishRequestId: target.publishRequestId,
      seed: { url, sha256: seedZip.sha256, bytes: seedZip.buffer.length },
    };
  } catch (err) {
    // The seed object, if it was uploaded: nothing will ever download it.
    if (uploadedKey) await deleteForkSeed(uploadedKey);
    if (err instanceof TRPCError) throw err;
    logToAxiom({
      name: 'app-work-start-failed',
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: WORK_SOURCE_UNREADABLE_MESSAGE });
  }
}

/**
 * The source fingerprint (`sourceFingerprint`) of the version "Work on this app" would load, for
 * the App Assistant page's drift check on a `?work=` arrival: `null` for anyone without a target
 * (the same answer as `getWorkTarget`), with the flag off, or when App Assistant refuses them.
 * Cached by publish-request id, whose bytes never change.
 */
export async function getWorkFingerprint(
  input: StartAppWorkInput
): Promise<{ publishRequestId: string; fingerprint: string } | null> {
  const { user } = input;
  const { isAppBlocksWorkEnabled } = await import('~/server/services/app-blocks-flag');
  if (!(await isAppBlocksWorkEnabled({ user }))) return null;
  const { getAppAssistantRefusal } = await import(
    '~/server/services/app-assistant/app-assistant.service'
  );
  if (await getAppAssistantRefusal({ user, req: input.req })) return null;
  const [{ dbRead }, { resolveWorkTarget }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/services/blocks/app-work-target.service'),
  ]);
  const target = await resolveWorkTarget(dbRead, { ...input.listing, userId: user.id });
  if (!target) return null;
  const fingerprint = await fetchThroughCache(
    `${REDIS_KEYS.BLOCKS.WORK_FINGERPRINT}:${target.publishRequestId}`,
    async () => {
      const request = await dbRead.appBlockPublishRequest.findUnique({
        where: { id: target.publishRequestId },
        select: { id: true, slug: true, bundleKey: true, forgejoCommitSha: true },
      });
      if (!request)
        throw new TRPCError({ code: 'NOT_FOUND', message: WORK_APP_UNAVAILABLE_MESSAGE });
      const { readRequestBundle } = await import('./publish-request.service');
      const files = await readSeedSourceFiles(
        await readRequestBundle(request),
        WORK_TOO_LARGE_MESSAGE
      );
      return sourceFingerprint(files);
    },
    { ttl: CacheTTL.day }
  );
  return { publishRequestId: target.publishRequestId, fingerprint };
}
