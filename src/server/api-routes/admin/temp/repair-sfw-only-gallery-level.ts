import * as z from 'zod';
import { dbRead } from '~/server/db/client';
import { bustModelGallerySettings } from '~/server/services/creator-gallery-hidden-users.service';
import { updateModelById } from '~/server/services/model.service';
import { handleEndpointError, WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import {
  isStuck,
  NotStuck,
  repairedGallerySettings,
} from '~/server/utils/sfw-only-gallery-level-repair';
import { booleanString, commaDelimitedNumberArray } from '~/utils/zod-helpers';

/**
 * One-off repair for models whose owner lifted SFW-only before the save path dropped the flag's
 * PG/PG-13 gallery cap (#11861): the cap stayed, hiding R and X. Drops the stored level, as that
 * save now does, so the gallery shows every level again.
 *
 * Named models only. Nothing in a row tells a cap SFW-only left from a PG/PG-13 level the owner
 * chose, so there is no global mode. A model is skipped unless, under the write's lock, it is
 * neither SFW-only, minor nor POI and its level is exactly PG|PG-13.
 *
 * Undo: set `gallerySettings.level` back to 3 through the model's gallery settings.
 *
 *   POST /api/admin/temp/repair-sfw-only-gallery-level?token=$WEBHOOK_TOKEN&modelIds=<id>,<id>
 *   POST /api/admin/temp/repair-sfw-only-gallery-level?token=$WEBHOOK_TOKEN&modelIds=<id>,<id>&dryRun=false
 */

const schema = z.object({
  dryRun: booleanString().default(true),
  modelIds: commaDelimitedNumberArray(z.array(z.number().int().positive()).min(1).max(100)),
});

export default WebhookEndpoint(async (req, res) => {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: z.treeifyError(parsed.error) });
  const { dryRun, modelIds } = parsed.data;

  try {
    const rows = await dbRead.model.findMany({
      where: { id: { in: modelIds } },
      select: { id: true, sfwOnly: true, minor: true, poi: true, gallerySettings: true },
    });
    const stuck = rows.filter(isStuck).map((row) => row.id);
    const skipped = modelIds.filter((id) => !stuck.includes(id));
    if (dryRun) return res.status(200).json({ dryRun, stuck, skipped });

    const repaired: number[] = [];
    for (const id of stuck) {
      try {
        await updateModelById({
          id,
          data: repairedGallerySettings,
        });
        repaired.push(id);
        await bustModelGallerySettings([id]);
      } catch (error) {
        if (!(error instanceof NotStuck)) throw error;
        skipped.push(id);
      }
    }
    return res.status(200).json({ dryRun, repaired, skipped });
  } catch (error) {
    return handleEndpointError(res, error);
  }
});
