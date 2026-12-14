import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { Tracker } from '~/server/clickhouse/client';
import { dbWrite } from '~/server/db/client';
import { upsertPartnerRunStrategies } from '~/server/services/partner-run-strategy';
import { PartnerEndpoint } from '~/server/utils/endpoint-helpers';
import type { Partner } from '~/shared/utils/prisma/models';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb',
    },
  },
};

const schema = z
  .object({
    modelVersionId: z.preprocess((val) => Number(val), z.number()),
    runUrl: z.url().optional(),
  })
  .array();

export default PartnerEndpoint(
  async function handler(req: NextApiRequest, res: NextApiResponse, partner: Partner) {
    const results = schema.safeParse(req.body);
    if (!results.success) return res.status(420).json({ error: `Invalid supported model format` });
    const method = req.method as 'POST' | 'PUT' | 'DELETE';

    // Clear previous entries
    if (method === 'DELETE') {
      const modelVersionIds = results.data.map((x) => x.modelVersionId);
      await dbWrite.runStrategy.deleteMany({
        where: { partnerId: partner.id, modelVersionId: { in: modelVersionIds } },
      });
    } else if (method === 'POST')
      await dbWrite.runStrategy.deleteMany({ where: { partnerId: partner.id } });

    if (method !== 'DELETE') {
      const entries = results.data.flatMap(({ modelVersionId, runUrl }) =>
        runUrl != null ? [{ modelVersionId, runUrl }] : []
      );
      await upsertPartnerRunStrategies(dbWrite, partner.id, entries);
    }

    const track = new Tracker(req, res);
    track.partnerEvent({
      type: 'Update',
      partnerId: partner.id,
    });

    res.status(200).json({
      success: true,
      entryCount: results.data.length,
    });
  },
  ['POST', 'PUT', 'DELETE']
);
