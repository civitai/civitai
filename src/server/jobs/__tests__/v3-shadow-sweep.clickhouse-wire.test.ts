import { TupleParam } from '@clickhouse/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundledClientCopy,
  fakeClickhouse,
} from '~/server/events/points/__tests__/clickhouse-wire';
import { v3ClickHouseSubjectDelete } from '~/server/jobs/v3-shadow-sweep';

// In production the shared ClickHouse client can come from another bundled copy of @clickhouse/client
// than the code building the query. The sweep's delete must send the same params from either copy.
const SUBJECTS = [
  { subjectType: 'image', subjectId: '501' },
  { subjectType: 'article_text', subjectId: "7'" },
];

let fake: Awaited<ReturnType<typeof fakeClickhouse>> | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function sentBy(mod?: Parameters<typeof fakeClickhouse>[0]) {
  fake = await fakeClickhouse(mod);
  await fake.client.command(v3ClickHouseSubjectDelete(SUBJECTS));
  expect(fake.sent).toHaveLength(1);
  return fake.sent[0];
}

describe('the V3 sweep ClickHouse delete through a bundled client', () => {
  it('sends the same params from a second copy of the client as from the app copy', async () => {
    const copy = bundledClientCopy();
    // A real second copy, or this would pass on a TupleParam param too.
    expect(new copy.TupleParam([]) instanceof TupleParam).toBe(false);
    const fromApp = await sentBy();
    await fake?.close();
    fake = undefined;
    const fromCopy = await sentBy(copy);
    expect(fromCopy).toEqual(fromApp);
    expect(fromApp).toEqual({
      subjectTypes: "['image','article_text']",
      subjectIds: "['501','7\\'']",
    });
  });
});
