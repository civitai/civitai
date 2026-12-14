import { createJob, getJobDate } from './job';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { webhookProcessors } from '~/server/webhooks/utils.webhooks';
import { buildWebhookRequest, createWebhookDeliverer } from '~/server/webhooks/deliver-webhook';
import type { Task } from '~/server/utils/concurrency-helpers';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { safeRequest } from '@civitai/shared/safe-fetch';

export const sendWebhooksJob = createJob('send-webhooks', '*/1 * * * *', async () => {
  const [lastSent, setLastSent] = await getJobDate('last-sent-webhooks');

  const registeredWebhooks = await dbWrite.webhook.findMany({
    where: { active: true },
    select: { id: true, notifyOn: true, url: true },
  });

  const prepTime: Record<string, number> = {};
  const sendingTime: Record<string, number> = {};
  const { deliver, refusedWebhookIds } = createWebhookDeliverer({
    send: safeRequest,
    onRefused: ({ webhookId, code, reason }) =>
      logToAxiom({
        type: 'warning',
        name: 'send-webhooks-refused-target',
        message: 'Webhook delivery skipped: target is not a public http(s) address',
        payload: { webhookId, code, reason },
      }),
  });
  const tasks: Array<Task> = [];
  if (registeredWebhooks.length > 0) {
    // Enqueue webhook requests
    for (const [type, { getData }] of Object.entries(webhookProcessors)) {
      const start = Date.now();
      const data = await getData?.({ lastSent, prisma: dbWrite });
      if (!data) continue;
      for (const webhook of registeredWebhooks) {
        if (!webhook.notifyOn.includes(type)) continue;

        for (const item of data) {
          const request = buildWebhookRequest(webhook.url, type, item);
          tasks.push(async () => {
            const sendStart = Date.now();
            if (!(await deliver(webhook.id, request))) return;
            sendingTime[type] ??= 0;
            sendingTime[type] += Date.now() - sendStart;
          });
        }
      }
      prepTime[type] = Date.now() - start;
    }
  }

  // Update the last sent time
  // --------------------------------------------
  await setLastSent();

  // Send webhooks
  // --------------------------------------------
  await limitConcurrency(tasks, 10);

  return {
    prepTime,
    sendingTime,
    refusedWebhookIds: [...refusedWebhookIds],
  };
});
