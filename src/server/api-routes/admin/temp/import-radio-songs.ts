/**
 * Imports the radio.civitai.com songs: each song becomes its own draft post, owned by `ownerId`,
 * and is scanned like any upload (its transcript becomes its timed lyrics). Deleted once the import
 * is done and the songs are under their final account.
 *
 * POST /api/admin/temp/import-radio-songs   (`Authorization: Bearer <moderator API key>`)
 *   The caller is the moderator running the import; `ownerId` is the moderator account the posts
 *   go under.
 *   { "action": "import", "ownerId": 123, "songs": [<rows of the radio export>], "dryRun"?: true, "concurrency"?: 2 }
 *     Posts each song as a draft, with its station's genre, its cover and the station credit.
 *     A song already posted for `ownerId` (found by its radio id) is reported `exists`, or
 *     `repaired` when its genre or cover was missing and is now set, so a chunk can be re-sent. A song
 *     another call is importing right now is `skipped` (`in-progress`). Defaults to a dry run. At
 *     most 25 songs per call.
 *   { "action": "publish", "ownerId": 123, "dryRun"?: true, "limit"?: 200 }
 *     Publishes the radio drafts whose song is scanned at PG or PG-13. A song still being scanned
 *     is `pending-scan`, one rated higher, blocked or held for review is `held`; both stay drafts.
 *     A post a moderator or a hold took down is `taken-down` and is never republished. `limit`
 *     caps the publishes per call. Defaults to a dry run.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { sessionClient } from '~/server/auth/session-client';
import { Tracker } from '~/server/clickhouse/client';
import type { ProtectedContext } from '~/server/createContext';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import {
  importRadioSongs,
  publishScannedRadioSongs,
  radioSongSchema,
} from '~/server/services/radio-import.service';
import { resolveClientIpOrNull } from '~/server/utils/client-ip';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { getRequestDomainColor } from '~/server/utils/server-domain';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

const owner = { ownerId: z.number().int().positive(), dryRun: z.boolean().default(true) };
const schema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('import'),
    ...owner,
    songs: z.array(radioSongSchema).min(1).max(25),
    concurrency: z.number().int().min(1).max(4).default(2),
  }),
  z.object({
    action: z.literal('publish'),
    ...owner,
    limit: z.number().int().min(1).max(500).default(200),
  }),
]);

/** The owner's request context, as their own session would build it, for the post services. */
function ownerContext(req: NextApiRequest, res: NextApiResponse, user: SessionUser) {
  return {
    user,
    acceptableOrigin: true,
    features: getFeatureFlagsLazy({ user, req }),
    track: new Tracker(req, res, { user }),
    ip: resolveClientIpOrNull(req) ?? '',
    cache: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0, canCache: true, skip: false },
    res,
    req,
    domain: getRequestDomainColor(req) ?? 'blue',
    signal: new AbortController().signal,
    tokenScope: TokenScope.Full,
  } as unknown as ProtectedContext;
}

const tally = (results: { status: string }[]) =>
  results.reduce<Record<string, number>>((acc, { status }) => {
    acc[status] = (acc[status] ?? 0) + 1;
    return acc;
  }, {});

export default defineModeratorEndpoint('temp.importRadioSongs', {
  method: 'POST',
  summary:
    'Imports the radio.civitai.com songs as draft posts of a moderator account, then publishes them.',
  returns: '{ action, dryRun, byStatus, results }',
  rateLimit: { max: 30, windowSeconds: 60 },
  input: schema,
  // The song rows are the payload; the audit row keeps the action and owner.
  auditExclude: ['songs'],
  async handler(input, { req, res }) {
    const user = (await sessionClient.getSessionUserById(input.ownerId)) as SessionUser | null;
    if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: `no user ${input.ownerId}` });
    // The owner is a moderator account: this endpoint never posts as a member, whoever gets songs.
    if (!user.isModerator)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `user ${input.ownerId} is not a moderator account`,
      });
    const ctx = ownerContext(req, res, user);
    if (!ctx.features.music)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `user ${input.ownerId} cannot post songs`,
      });

    const results =
      input.action === 'import'
        ? await importRadioSongs({
            songs: input.songs,
            ctx,
            dryRun: input.dryRun,
            concurrency: input.concurrency,
          })
        : await publishScannedRadioSongs({ ctx, dryRun: input.dryRun, limit: input.limit });
    return { action: input.action, dryRun: input.dryRun, byStatus: tally(results), results };
  },
});
