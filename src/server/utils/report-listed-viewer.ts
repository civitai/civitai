import type { Context } from '~/server/createContext';
import { credentialViews } from '~/server/auth/full-user-credential';

/**
 * Whether this request may see images listed on a report: the held-media viewer
 * (src/pages/api/mod/held-media), a moderator holding the csamReports grant, on a session or a
 * full-access key. A scoped key or an app token never does.
 */
export const seesReportListed = (
  ctx: Pick<Context, 'user' | 'features' | 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'>
) => credentialViews(ctx).asModerator && !!ctx.features?.csamReports;

/**
 * `seesReportListed`, and the uploader's own report-listed images on a session or a full-access
 * key only.
 */
export const reportListedViewerOf = (
  ctx: Pick<Context, 'user' | 'features' | 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'>
) => ({
  seesReportListed: seesReportListed(ctx),
  ownerSeesReportListed: credentialViews(ctx).asOwner,
});
