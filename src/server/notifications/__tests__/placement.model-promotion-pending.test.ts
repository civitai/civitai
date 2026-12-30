import { expect, it } from 'vitest';
import { placementNotifications } from '~/server/notifications/placement.notifications';

const TYPE = 'model-promotion-pending';

it('tells the page owner about unanswered model slot requests whose escrow step has started, and honors the opt-out', async () => {
  const query = (await placementNotifications[TYPE].prepareQuery!({
    lastSent: '2026-01-01',
    lastSentDate: new Date('2026-01-01'),
    clickhouse: undefined,
    excludedUserIds: undefined,
  })) as string;
  expect(query).toContain(`p.surface = 'modelPromotion'`);
  expect(query).toContain(`p.status = 'pending'`);
  expect(query).toContain(`p."expiresAt" IS NOT NULL`);
  expect(query).toContain(
    `NOT EXISTS (SELECT 1 FROM "UserNotificationSettings" WHERE "userId" = p."ownerId" AND type = '${TYPE}')`
  );
});

it('opens the promotions review tab', () => {
  const message = placementNotifications[TYPE].prepareMessage({
    type: TYPE,
    details: { placerUsername: 'buyer', modelName: 'Host model', amount: 700 },
  });
  expect(message!.message).toBe(
    'buyer wants to sponsor a slot on your model page "Host model" for 700 Buzz'
  );
  expect(message!.url).toBe('/user/placements?type=promotion&tab=received');
});
