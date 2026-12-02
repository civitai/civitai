import { logToAxiom, safeError } from '~/server/logging/client';
import { SOURCE_MAX_TOTAL_BYTES } from '~/server/services/blocks/app-source-repo.plan';
import { redeemSourceZipTicket } from '~/server/services/blocks/app-source-view.service';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';

/**
 * GET ?ticket=<t> → the zip of an app's published source (the one commit its owner published),
 * streamed from the private source repo. The ticket comes from `appListings.getPublishedSourceDownload`,
 * which applies the store detail's visibility gates and the download rate limit; it is single use
 * and good for a minute, so this route checks nothing else. Larger than the source repo's own cap
 * is cut off rather than served.
 */
// Streamed and capped below, so Next's 4 MB response warning does not apply.
export const config = { api: { responseLimit: false } };

export default PublicEndpoint(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  try {
    const redeemed = await redeemSourceZipTicket(ticket);
    if (!redeemed)
      return res.status(404).json({ error: 'This download link has expired. Try again.' });
    const { getSourceRepoArchive } = await import('~/server/services/blocks/forgejo.service');
    const archive = await getSourceRepoArchive(redeemed.slug, redeemed.sha);
    if (!archive?.body) return res.status(404).json({ error: 'Source not found' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${redeemed.slug}-${redeemed.sha.slice(0, 10)}.zip"`
    );
    res.status(200);
    const reader = archive.body.getReader();
    let sent = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sent += value.byteLength;
      if (sent > SOURCE_MAX_TOTAL_BYTES) {
        await reader.cancel();
        res.destroy();
        return;
      }
      res.write(value);
    }
    res.end();
  } catch (err) {
    logToAxiom({
      type: 'error',
      name: 'app-source-zip',
      message: 'zip failed',
      error: safeError(err),
    });
    if (!res.headersSent) return res.status(503).json({ error: 'Could not prepare the download' });
    res.destroy();
  }
});
