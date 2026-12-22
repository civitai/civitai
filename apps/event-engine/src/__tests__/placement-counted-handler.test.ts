import { expect, test } from 'vitest';
import { getOutboxHandlers } from '@/handlers/outbox/index';
import { PLACEMENT_COUNTED } from '@/handlers/outbox/placement';

type Add = {
  entityType: string;
  entityId: number;
  at?: Date;
  as: number;
  metric: string;
  value: number;
};

function recorder() {
  const adds: Add[] = [];
  const actions = {
    forMetric: (entityType: string, entityId: number, at?: Date) => ({
      as: (as: number) => ({
        add: (metric: string, value: number) => {
          adds.push({ entityType, entityId, at, as, metric, value });
        },
      }),
    }),
  };
  return { adds, actions };
}

const AT = '2026-12-15T21:00:00.000Z';
const details = { placerId: 20, amount: 300, at: AT, placementIds: [1, 2] };

async function run(rowDetails: unknown) {
  const { adds, actions } = recorder();
  // Through the registry, as `outboxHandler` looks it up: an unregistered handler is a row the
  // engine drains without counting.
  const handlers = getOutboxHandlers('Image', PLACEMENT_COUNTED);
  expect(handlers).toHaveLength(1);
  for (const handler of handlers) {
    await handler.process({
      event: PLACEMENT_COUNTED,
      entityType: 'Image',
      entityId: 10,
      details: rowDetails,
      actions,
    } as never);
  }
  return adds;
}

test('adds the group amount to the image tippedAmount, as the placer, at the site timestamp', async () => {
  expect(await run(details)).toEqual([
    {
      entityType: 'Image',
      entityId: 10,
      at: new Date(AT),
      as: 20,
      metric: 'tippedAmount',
      value: 300,
    },
  ]);
});

test('reads details delivered as JSON text, as CDC sends a jsonb column', async () => {
  expect(await run(JSON.stringify(details))).toEqual([
    {
      entityType: 'Image',
      entityId: 10,
      at: new Date(AT),
      as: 20,
      metric: 'tippedAmount',
      value: 300,
    },
  ]);
});

test.each([
  ['missing details', null],
  ['unparseable text', '{not json'],
  ['no placer', { ...details, placerId: undefined }],
  ['zero amount', { ...details, amount: 0 }],
  ['bad timestamp', { ...details, at: 'yesterday-ish' }],
])(
  'refuses %s without emitting, so the row is kept for the poller to park',
  async (_, rowDetails) => {
    const { adds, actions } = recorder();
    const [handler] = getOutboxHandlers('Image', PLACEMENT_COUNTED);
    await expect(
      handler.process({
        event: PLACEMENT_COUNTED,
        entityType: 'Image',
        entityId: 10,
        details: rowDetails,
        actions,
      } as never)
    ).rejects.toBeInstanceOf(TypeError);
    expect(adds).toEqual([]);
  }
);
