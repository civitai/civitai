import type { AxiomAPIRequest } from '@civitai/next-axiom';
import type { NextApiResponse } from 'next';
import * as z from 'zod';
import { dbRead } from '~/server/db/client';
import { AdminTokenEndpoint } from '~/server/utils/endpoint-helpers';
import { getStoredImageStatus } from '~/server/utils/stored-image-probe';

// POST /api/admin/stored-image-status with a JSON body { "imageIds": [1, 2, 3] }.
const schema = z.object({
  imageIds: z.array(z.number().int().positive().max(2147483647)).min(1).max(25),
});

export default AdminTokenEndpoint(
  'STORED_IMAGE_STATUS_TOKEN',
  async function (req: AxiomAPIRequest, res: NextApiResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const result = schema.safeParse(req.body);
    if (!result.success) return res.status(400).json({ error: result.error.flatten() });

    const { imageIds } = result.data;
    const rows = await dbRead.image.findMany({
      where: { id: { in: imageIds } },
      select: { id: true, url: true },
    });
    const urls = new Map(rows.map(({ id, url }) => [id, url]));
    const images = await Promise.all(
      imageIds.map(async (id) => {
        const url = urls.get(id);
        if (url === undefined) return { id, status: 'unknown', reason: 'image-not-found' };
        return { id, ...(await getStoredImageStatus(url)) };
      })
    );
    return res.status(200).json({ images });
  },
  { audit: 'stored-image-status' }
);
