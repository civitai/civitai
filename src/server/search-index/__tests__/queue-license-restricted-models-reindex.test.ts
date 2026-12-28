import { describe, expect, it } from 'vitest';
import {
  reindexBaseModels,
  routeSchema,
} from '~/server/api-routes/admin/temp/queue-license-restricted-models-reindex';

describe('queue-license-restricted-models-reindex', () => {
  it('targets the base model named, which the default set no longer holds', () => {
    const { baseModel } = routeSchema.parse({ baseModel: 'Qwen 2.1' });
    expect(reindexBaseModels(baseModel)).toEqual(['Qwen 2.1']);
  });

  it('without one, targets the restricted set (control)', () => {
    const { baseModel } = routeSchema.parse({});
    expect(reindexBaseModels(baseModel)).toContain('Ideogram 4.0');
    expect(reindexBaseModels(baseModel)).not.toContain('Qwen 2.1');
  });

  it('refuses a name that is not a base model', () => {
    expect(routeSchema.safeParse({ baseModel: 'Qwen 9' }).success).toBe(false);
  });
});
