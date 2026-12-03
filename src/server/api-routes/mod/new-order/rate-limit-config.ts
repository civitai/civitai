import type { NextApiRequest, NextApiResponse } from 'next';
import {
  mergeNewOrderConfig,
  newOrderConfigPatchSchema,
} from '@civitai/shared/new-order-config';
import { REDIS_SYS_KEYS, sysRedis } from '~/server/redis/client';
import { ModEndpoint } from '~/server/utils/endpoint-helpers';

export default ModEndpoint(
  async (req: NextApiRequest, res: NextApiResponse) => {
    const key = REDIS_SYS_KEYS.NEW_ORDER.CONFIG;

    if (req.method === 'GET') {
      const config = await sysRedis.packed.get(key);
      return res.status(200).json({ config: config ?? null });
    }

    // PUT: a partial update, validated and merged as the moderator Config page does.
    const parsed = newOrderConfigPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid config', details: parsed.error.format() });
    }

    const merged = mergeNewOrderConfig(await sysRedis.packed.get(key), parsed.data);
    await sysRedis.packed.set(key, merged);

    return res.status(200).json({ config: merged });
  },
  ['GET', 'PUT']
);
