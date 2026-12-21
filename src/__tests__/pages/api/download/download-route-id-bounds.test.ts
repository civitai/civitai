import type { NextApiRequest } from 'next';
import { describe, expect, it, vi } from 'vitest';

// `ModelVersion.id`, `ModelFile.id` and `QuantShare.id` are Postgres int4. An id the column
// cannot hold must be refused by the route's schema (the handler answers that with a 400), never
// handed to the file lookup — there it throws (Prisma's 32-bit check / "value out of range for
// type integer") and comes back a 500. Production saw that 500 for
// `/api/download/models/1198822118153232294273510146`.

import '~/__tests__/mocks/db.mock';
import { parseVersionRequest } from '~/pages/api/download/models/[modelVersionId]';

const parse = (query: Record<string, string>) =>
  parseVersionRequest({ query } as unknown as NextApiRequest, false);

describe('/api/download/models/[modelVersionId] — id bounds', () => {
  it.each([
    ['the oversized id seen in production', '1198822118153232294273510146'],
    ['a 19-digit id seen in production', '2071779989955112961'],
    ['2^31, one past the int4 maximum', '2147483648'],
    ['a fractional id', '12.5'],
    ['a negative id', '-5'],
    ['a non-numeric id', 'abc'],
  ])('refuses %s as a schema error', (_label, modelVersionId) => {
    expect(parse({ modelVersionId })).toMatchObject({ ok: false, reason: 'schema' });
  });

  it.each([
    ['fileId', '2147483648'],
    ['quantId', '2147483648'],
  ])('refuses an out-of-range %s as a schema error', (key, value) => {
    expect(parse({ modelVersionId: '123', [key]: value })).toMatchObject({
      ok: false,
      reason: 'schema',
    });
  });

  it('still answers an empty id as a missing version, not a schema error', () => {
    expect(parse({ modelVersionId: '' })).toEqual({ ok: false, reason: 'missing-version' });
  });

  it.each([
    ['the int4 maximum', '2147483647', 2147483647],
    ['an ordinary id', '123', 123],
  ])('passes %s through to the file lookup', async (_label, modelVersionId, expected) => {
    const request = parse({ modelVersionId });
    if (!request.ok) throw new Error(`expected ok, got ${request.reason}`);

    const gate = vi.fn().mockResolvedValue({ status: 'not-found' });
    await request.pick(gate, undefined);

    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0][0]).toMatchObject({ modelVersionId: expected });
  });
});
