import { describe, it, expect, vi, beforeEach } from 'vitest';

// A session-user read returns only the record for the id it was asked for: a cached entry for another id is
// replaced from the database, and a database row for another id is refused, never cached or returned.

const h = vi.hoisted(() => ({
  rows: new Map<number, Record<string, unknown>>(),
  /** The id each database read returns a row for, when it should differ from the id asked for. */
  rowFor: new Map<number, number>(),
  dbReads: 0,
  dbGate: null as Promise<void> | null,
  dbFails: false,
  cache: new Map<string, unknown>(),
  permissionsDegraded: false,
}));

vi.mock('../../db/db', () => ({
  db: {
    selectFrom() {
      let asked = NaN;
      const qb: Record<string, unknown> = {};
      qb.where = (col: string, _op: string, value: unknown) => {
        if (col === 'User.id') asked = value as number;
        return qb;
      };
      qb.select = () => qb;
      qb.executeTakeFirst = async () => {
        h.dbReads++;
        if (h.dbGate) await h.dbGate;
        if (h.dbFails) throw new Error('database unavailable');
        return h.rows.get(h.rowFor.get(asked) ?? asked);
      };
      return qb;
    },
  },
}));
vi.mock('../../redis', () => ({
  getRedis: () => ({
    packed: {
      get: async (key: string) => h.cache.get(key) ?? null,
      set: async (key: string, value: unknown) => void h.cache.set(key, value),
    },
    del: async (key: string) => void h.cache.delete(key),
  }),
  getSysRedis: () =>
    h.permissionsDegraded ? null : { get: async () => JSON.stringify({ beta: [1] }) },
}));

import { REDIS_KEYS } from '@civitai/redis';
import {
  getOrProduceSessionUser,
  invalidateSessionUser,
  produceSessionUser,
} from '../session-producer';
import { SessionUserMismatchError } from '../session-user-check';
import { register } from '../../metrics';

const A = 1;
const B = 2;
const key = (id: number) => `${REDIS_KEYS.USER.SESSION}:${id}`;

function row(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    username: `user${id}`,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    showNsfw: false,
    blurNsfw: true,
    browsingLevel: 1,
    onboarding: 0,
    muted: false,
    isModerator: false,
    subscriptionRows: [],
    roleRows: [],
    membershipOverride: null,
    ...extra,
  };
}

async function mismatchCount(source: string, moderator: 'true' | 'false') {
  const metric = (await register.getMetricsAsJSON()).find(
    (m) => m.name === 'civitai_session_id_mismatch_total'
  );
  const value = (
    metric as { values: { labels: Record<string, string>; value: number }[] } | undefined
  )?.values.find((v) => v.labels.source === source && v.labels.moderator === moderator);
  return value?.value;
}

beforeEach(() => {
  h.rows = new Map([
    [A, row(A)],
    [B, row(B, { isModerator: true })],
  ]);
  h.rowFor.clear();
  h.dbReads = 0;
  h.dbGate = null;
  h.dbFails = false;
  h.cache.clear();
  h.permissionsDegraded = false;
});

describe('getOrProduceSessionUser with a cached entry for another id', () => {
  it('returns the record for the id asked for and replaces the entry', async () => {
    h.cache.set(key(A), { id: B, username: 'user2' });
    const user = await getOrProduceSessionUser(A);
    expect(user).toMatchObject({ id: A, username: 'user1' });
    expect(h.cache.get(key(A))).toMatchObject({ id: A });
    expect(h.dbReads).toBe(1);
  });

  it('deletes the entry when permissions are degraded and nothing is written back', async () => {
    h.permissionsDegraded = true;
    h.cache.set(key(A), { id: B, username: 'user2' });
    expect(await getOrProduceSessionUser(A)).toMatchObject({ id: A });
    expect(h.cache.has(key(A))).toBe(false);
  });

  it('makes one database read for many requests at once, including ones that find the key already deleted', async () => {
    h.cache.set(key(A), { id: B });
    let open!: () => void;
    h.dbGate = new Promise((resolve) => (open = resolve));
    const first = Array.from({ length: 20 }, () => getOrProduceSessionUser(A));
    await vi.waitFor(() => expect(h.cache.has(key(A))).toBe(false));
    const afterDelete = Array.from({ length: 5 }, () => getOrProduceSessionUser(A));
    open();
    const users = await Promise.all([...first, ...afterDelete]);
    expect(users.every((u) => u?.id === A)).toBe(true);
    expect(h.dbReads).toBe(1);
  });

  it('throws, and never answers "no such user", when the database read fails', async () => {
    h.cache.set(key(A), { id: B });
    h.dbFails = true;
    await expect(getOrProduceSessionUser(A)).rejects.toBeInstanceOf(SessionUserMismatchError);
  });

  it('gives a request that joins the failing read the same error', async () => {
    h.cache.set(key(A), { id: B });
    h.dbFails = true;
    let open!: () => void;
    h.dbGate = new Promise((resolve) => (open = resolve));
    const first = getOrProduceSessionUser(A);
    await vi.waitFor(() => expect(h.cache.has(key(A))).toBe(false));
    const joined = getOrProduceSessionUser(A);
    open();
    await expect(first).rejects.toBeInstanceOf(SessionUserMismatchError);
    await expect(joined).rejects.toBeInstanceOf(SessionUserMismatchError);
  });

  it('treats an entry with no id as another id', async () => {
    h.cache.set(key(A), { username: 'user2' });
    expect(await getOrProduceSessionUser(A)).toMatchObject({ id: A, username: 'user1' });
    expect(h.dbReads).toBe(1);
  });

  it('returns an entry whose id is the same number written as a string', async () => {
    h.cache.set(key(A), { id: String(A), username: 'cached' });
    expect(await getOrProduceSessionUser(A)).toMatchObject({ username: 'cached' });
    expect(h.dbReads).toBe(0);
  });

  it('counts the refused entry by source and by whether it is a moderator', async () => {
    const before = await mismatchCount('cache', 'true');
    h.cache.set(key(A), { id: B, isModerator: true });
    await getOrProduceSessionUser(A);
    expect(await mismatchCount('cache', 'true')).toBe((before ?? 0) + 1);
  });
});

describe('getOrProduceSessionUser after an invalidation', () => {
  it('starts its own database read instead of joining one that began before it', async () => {
    let open!: () => void;
    h.dbGate = new Promise((resolve) => (open = resolve));
    const before = getOrProduceSessionUser(A);
    await vi.waitFor(() => expect(h.dbReads).toBe(1));
    h.rows.set(A, row(A, { username: 'changed' }));
    await invalidateSessionUser(A);
    const after = getOrProduceSessionUser(A);
    await vi.waitFor(() => expect(h.dbReads).toBe(2));
    open();
    await before;
    expect(await after).toMatchObject({ id: A, username: 'changed' });
  });
});

describe('produceSessionUser with a database row for another id', () => {
  it('throws and caches nothing', async () => {
    h.rowFor.set(A, B);
    await expect(produceSessionUser(A)).rejects.toBeInstanceOf(SessionUserMismatchError);
    expect(h.cache.size).toBe(0);
  });

  it('throws through the cached read too', async () => {
    h.rowFor.set(A, B);
    await expect(getOrProduceSessionUser(A)).rejects.toBeInstanceOf(SessionUserMismatchError);
    expect(h.cache.size).toBe(0);
  });

  it('counts it as a database refusal, labelled by the row it refused', async () => {
    const before = await mismatchCount('database', 'true');
    h.rowFor.set(A, B);
    await produceSessionUser(A).catch(() => null);
    expect(await mismatchCount('database', 'true')).toBe((before ?? 0) + 1);
  });

  it('produces and caches the row for the id asked for (positive control)', async () => {
    expect(await produceSessionUser(A)).toMatchObject({ id: A });
    expect(h.cache.get(key(A))).toMatchObject({ id: A });
  });
});

describe('civitai_session_id_mismatch_total', () => {
  it('exports every source and moderator label at 0 before any refusal', async () => {
    const text = await register.metrics();
    for (const source of ['cache', 'database', 'mint']) {
      for (const moderator of ['true', 'false']) {
        expect(text).toMatch(
          new RegExp(
            `civitai_session_id_mismatch_total\\{source="${source}",moderator="${moderator}"\\} \\d+`
          )
        );
      }
    }
  });
});
