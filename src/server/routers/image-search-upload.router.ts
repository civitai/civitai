import { usageLimits } from '~/shared/constants/usage-limits';
import { timeSemanticSearch } from '~/server/metrics/semantic-search.metrics';
import { countSearchUpload } from '~/server/metrics/semantic-search.metrics';
import { TRPCError } from '@trpc/server';
import { rateLimit } from '~/server/middleware.trpc';
import {
  imageSearchUploadSearchSchema,
  imageSearchUploadStatusSchema,
  prepareImageSearchUploadSchema,
} from '~/server/schema/semantic-image-search.schema';
import {
  claimSearchUploadSearchSlot,
  claimSearchUploadUserDay,
  getNoSourceRefusalAlerts,
  getSearchUploadStatus,
  withSearchUploadSearch,
  prepareSearchUpload,
  resolveSearchUploadAnchor,
} from '~/server/services/image-search-upload.service';
import { searchSemanticImages } from '~/server/services/semantic-image-search.service';
import { credentialViews } from '~/server/services/oauth/enforce-token-scope';
import {
  guardFlagEnabled,
  isFlagProtected,
  middleware,
  moderatorProcedure,
  protectedProcedure,
  router,
} from '~/server/trpc';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';

const asModeratorOnly = middleware(({ ctx, next }) => {
  if (!credentialViews(ctx).asModerator) throw new TRPCError({ code: 'FORBIDDEN' });
  return next();
});

const imageSearchUploadProcedure = protectedProcedure
  .meta({ blockApiKeys: true })
  .use(isFlagProtected('imageSearchUpload'))
  .use(isFlagProtected('moreLikeThis'))
  // Moderator-only until further gates, whatever the flag says.
  .use(asModeratorOnly);

export const imageSearchUploadRouter = router({
  noSourceRefusalAlerts: moderatorProcedure
    .meta({ blockApiKeys: true })
    .use(asModeratorOnly)
    .query(() => getNoSourceRefusalAlerts()),

  prepare: imageSearchUploadProcedure
    .use(rateLimit(usageLimits('search.image-uploads-ten-minutes', 'search.image-uploads-daily')))
    .input(prepareImageSearchUploadSchema)
    .mutation(({ input, ctx }) =>
      prepareSearchUpload({
        userId: ctx.user.id,
        url: input.uploadUrl,
        source: input.source,
        req: ctx.req,
      })
    ),

  status: imageSearchUploadProcedure
    .use(rateLimit(usageLimits('search.image-upload-status')))
    .input(imageSearchUploadStatusSchema)
    .query(({ input, ctx }) =>
      getSearchUploadStatus({
        userId: ctx.user.id,
        uploadId: input.uploadId,
        isModerator: credentialViews(ctx).asModerator && !!ctx.user.isModerator,
      })
    ),

  search: imageSearchUploadProcedure
    .use(timeSemanticSearch('images'))
    .use(rateLimit(usageLimits('search.image-upload-search')))
    .input(imageSearchUploadSearchSchema)
    .query(async ({ input, ctx }) => {
      // A GET puts the upload URL in the query string, where access logs keep it.
      if (ctx.req.method === 'GET') throw new TRPCError({ code: 'METHOD_NOT_SUPPORTED' });
      // As the feed search refuses it: the resource filter has its own flag.
      if (input.modelVersionIds?.length && !guardFlagEnabled(ctx, 'imageSearchResources'))
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Searching by resource is not available yet',
        });
      return withSearchUploadSearch(ctx.user.id, async () => {
        await claimSearchUploadUserDay({ userId: ctx.user.id, action: 'search', req: ctx.req });
        const views = credentialViews(ctx);
        const uploadAnchor = await resolveSearchUploadAnchor({
          userId: ctx.user.id,
          uploadId: input.uploadId,
          url: input.uploadUrl,
          isModerator: views.asModerator && !!ctx.user.isModerator,
        });
        // After the anchor: an upload that is refused or gone costs no site-wide page.
        await claimSearchUploadSearchSlot(ctx.req);
        const started = Date.now();
        // Besides the upload, the input is the feed's filters; the anchor is the query.
        const { uploadId: _uploadId, uploadUrl: _uploadUrl, ...filters } = input;
        const result = await searchSemanticImages({
          input: filters,
          user: ctx.user,
          ...views,
          domain: getRequestBoardDomainColor(ctx.req),
          track: ctx.track,
          uploadAnchor,
        });
        if (!input.cursor) countSearchUpload('embedded');
        return { ...result, latencyMs: Date.now() - started };
      });
    }),
});
