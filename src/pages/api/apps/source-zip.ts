import { streamSourceZip } from '~/server/services/blocks/app-source-view.service';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';

/**
 * GET ?ticket=<t> → the zip of an app's published source (`streamSourceZip`). The ticket comes from
 * `appListings.getPublishedSourceDownload`, which applies the store detail's visibility gate and
 * the download rate limit; it is single use and good for a minute.
 */

// Streamed and capped in `streamSourceZip`, so Next's 4 MB response warning does not apply.
export const config = { api: { responseLimit: false } };

export default PublicEndpoint(async (req, res) => {
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  await streamSourceZip(ticket, res);
});
