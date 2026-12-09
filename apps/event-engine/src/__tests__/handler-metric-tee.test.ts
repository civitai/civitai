import { describe, expect, test } from 'vitest';
import { teeHandlerInsertsEnabled } from '@/config';
import { createHandlerMetricTee } from '@/services/handler-metric-tee';
import { EventProcessor } from '@/services/event-processor';
import type { MetricEventRow } from '@/services/secondary-metric-tee';

const ROWS: MetricEventRow[] = [
  {
    entityType: 'Model',
    entityId: 7,
    userId: 0,
    metricType: 'earnedAmount',
    metricValue: 12,
    createdAt: new Date(Date.UTC(2026, 10, 2, 3, 4, 5)),
  },
];

function recordingSink() {
  const got: MetricEventRow[][] = [];
  return { got, enqueue: (rows: MetricEventRow[]) => void got.push(rows) };
}

describe('METRICS_TEE_HANDLER_INSERTS', () => {
  test('is on only when exactly "true"', () => {
    expect(teeHandlerInsertsEnabled({})).toBe(false);
    expect(teeHandlerInsertsEnabled({ METRICS_TEE_HANDLER_INSERTS: '' })).toBe(false);
    expect(teeHandlerInsertsEnabled({ METRICS_TEE_HANDLER_INSERTS: '1' })).toBe(false);
    expect(teeHandlerInsertsEnabled({ METRICS_TEE_HANDLER_INSERTS: 'TRUE' })).toBe(false);
    expect(teeHandlerInsertsEnabled({ METRICS_TEE_HANDLER_INSERTS: 'true' })).toBe(true);
  });
});

describe('createHandlerMetricTee', () => {
  test('is absent when the switch is off, even with a tee', () => {
    const sink = recordingSink();
    expect(createHandlerMetricTee(false, sink)).toBeUndefined();
    expect(sink.got).toEqual([]);
  });

  test('is absent when there is no tee, even with the switch on', () => {
    expect(createHandlerMetricTee(true, null)).toBeUndefined();
    expect(createHandlerMetricTee(true, undefined)).toBeUndefined();
  });

  test('forwards the same row objects to the tee', () => {
    const sink = recordingSink();
    createHandlerMetricTee(true, sink)!(ROWS);
    expect(sink.got).toHaveLength(1);
    expect(sink.got[0]).toBe(ROWS);
  });

  test('never throws, even if the tee does', () => {
    const tee = createHandlerMetricTee(true, {
      enqueue: () => {
        throw new Error('boom');
      },
    });
    expect(() => tee!(ROWS)).not.toThrow();
  });
});

describe('handler context', () => {
  function contextOf(teeMetricRows: unknown) {
    const proc = Object.create(EventProcessor.prototype) as EventProcessor;
    Object.assign(proc, { teeMetricRows });
    const build = (
      proc as unknown as { createHandlerContext(p: object, meta: object): Record<string, unknown> }
    ).createHandlerContext.bind(proc);
    return build({ id: 1 }, { topic: 't', partition: 0, offset: '0' });
  }

  test('carries no teeMetricRows when handler rows are not teed', () => {
    expect(contextOf(undefined)).not.toHaveProperty('teeMetricRows');
  });

  test('carries the processor tee when handler rows are teed', () => {
    const tee = () => undefined;
    expect(contextOf(tee).teeMetricRows).toBe(tee);
  });
});
