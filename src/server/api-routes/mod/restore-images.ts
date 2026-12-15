import { Prisma } from '@prisma/client';
import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { chunk } from 'lodash-es';
import { Tracker } from '~/server/clickhouse/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { handleUnblockImages } from '~/server/services/image.service';
import { liftableByUnblock } from '~/server/common/image-visibility';
import {
  forwardedCsamGrantInBody,
  withheldImageIds,
} from '~/server/services/moderator-withheld.service';
import { WebhookEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';
import { getNsfwLevelDeprecatedReverseMapping } from '~/shared/constants/browsingLevel.constants';

const schema = z.object({
  imageIds: z.array(z.number()),
  userId: z.number().optional(),
  batchSize: z.number().default(50), // Optional batch size for processing
  force: z.boolean().default(false), // Optional force to bypass tag checking
  csamReview: forwardedCsamGrantInBody,
});

// after an image has been deleted, it can be restored which should remove blocking properties and update the nsfwLevel
export default WebhookEndpoint(async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
    const { imageIds, userId, batchSize, force, csamReview } = schema.parse(req.body);

    // primary: the replica can lag a CSAM block, and this split decides what is skipped.
    const found = await dbWrite.image.findMany({
      where: { id: { in: imageIds } },
      select: {
        nsfwLevel: true,
        userId: true,
        id: true,
        blockedFor: true,
        needsReview: true,
        tags: {
          select: {
            tag: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    });

    // Not restored here: a CSAM block or a CSAM review flag is lifted only through the moderator CSAM
    // review, and an image withheld from the moderator is not theirs to restore.
    const withheld = await withheldImageIds(
      found.map((x) => x.id),
      { csamReview }
    );
    const restorable = (x: (typeof found)[number]) => liftableByUnblock(x) && !withheld.has(x.id);
    const skipped = found.filter((x) => !restorable(x)).map((x) => x.id);
    const candidates = found.filter(restorable);
    if (candidates.length === 0) {
      return res.status(200).json({ images: 0, restored: [], skipped });
    }

    // Counted and tracked only as the service restored them: it re-checks each image itself, and one
    // it kept blocked (its owner is deleted, or a rule blocks it) is not restored.
    const restoredIds = new Set<number>();
    const keptIds = new Set<number>();
    for (const chunkIds of chunk(
      candidates.map((x) => x.id),
      batchSize
    )) {
      // The acting moderator logs only a restore out of the minor queue, as a ruling on the flag. Not
      // `moderatorId`: its other rows (a takedown-class review on every restore) were never written here.
      const { restored, kept } = await handleUnblockImages({
        ids: chunkIds,
        csamReview,
        minorRulingModeratorId: userId,
      });
      for (const image of restored) restoredIds.add(image.id);
      for (const image of kept) keptIds.add(image.id);
    }
    // Neither restored nor kept: the service's own write found it withheld or CSAM-marked by then.
    for (const x of candidates)
      if (!restoredIds.has(x.id) && !keptIds.has(x.id)) skipped.push(x.id);
    const images = candidates.filter((x) => restoredIds.has(x.id));
    if (images.length === 0) {
      return res.status(200).json({ images: 0, restored: [], skipped });
    }
    const imageIdsToUpdate = images.map((x) => x.id);

    const imageTags = await dbRead.$queryRaw<{ imageId: number; tag: string }[]>`
      SELECT "imageId", t."name" as "tag"
      FROM "TagsOnImageNew" toi
      JOIN "Tag" t ON toi."tagId" = t."id"
      WHERE toi."imageId" IN (${Prisma.join(imageIdsToUpdate)})
    `;

    const tracker = new Tracker(req, res);
    tracker.images(
      images.map((image) => {
        const tags = imageTags.filter((x) => x.imageId === image.id).map((x) => x.tag);
        return {
          type: 'Restore',
          imageId: image.id,
          ownerId: image.userId,
          nsfw: getNsfwLevelDeprecatedReverseMapping(image.nsfwLevel),
          userId,
          tags,
        };
      })
    );

    return res.status(200).json({
      images: images.length,
      restored: imageIdsToUpdate,
      skipped,
    });
  } catch (e) {
    return handleEndpointError(res, e);
  }
});
