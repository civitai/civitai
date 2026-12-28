import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { offSiteReader, populateNotificationDetails } from '~/server/notifications/detail-fetchers';
import { getPushTitle } from '~/server/notifications/push.constants';
import { getNotificationMessage } from '~/server/notifications/utils.notifications';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';

// Called by the apps/notifications push dispatcher, once per fanned-out notification row. The
// processor registry (prepareMessage) and the read-time detail enrichment both live only in this
// app, so push title/body/url can't be rendered inside the worker.
const schema = z.object({
  notifications: z
    .array(
      z.object({
        type: z.string(),
        details: z.record(z.string(), z.any()),
        // The recipients' saved settings.
        browsingLevel: z.number().int().nullish(),
        showNsfw: z.boolean().nullish(),
        isModerator: z.boolean().nullish(),
      })
    )
    .max(100),
});

export default WebhookEndpoint(async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });

  const bare: BareNotification[] = parsed.data.notifications.map((n, i) => ({
    id: i,
    type: n.type,
    details: n.details,
  }));
  // One enrichment per level the entries resolve to, not one per entry.
  const byLevel = new Map<
    number,
    { reader: ReturnType<typeof offSiteReader>; items: typeof bare }
  >();
  parsed.data.notifications.forEach((entry, i) => {
    const reader = offSiteReader(entry);
    const group = byLevel.get(reader.browsingLevel) ?? { reader, items: [] };
    group.items.push(bare[i]);
    byLevel.set(reader.browsingLevel, group);
  });
  await Promise.all(
    [...byLevel.values()].map(({ reader, items }) => populateNotificationDetails(items, reader))
  );

  const results = bare.map((n) => {
    const prepared = getNotificationMessage(n);
    if (!prepared?.message) return null;
    return {
      title: getPushTitle(n.type, n.details),
      body: prepared.message,
      url: prepared.url ?? null,
    };
  });

  return res.status(200).json({ results });
});
