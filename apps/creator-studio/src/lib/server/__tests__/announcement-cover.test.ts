import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const world = vi.hoisted(() => ({ rows: [] as Row[] }));

// Answers only the columns the query selects, so a read that stops selecting the block columns fails here.
vi.mock('$lib/server/db', () => {
  const eb = {
    exists: () => ({ as: (alias: string) => `exists as ${alias}` }),
    selectFrom: () => ({ select: () => ({ whereRef: () => ({}) }) }),
  };
  let cols: string[] = [];
  const query = {
    leftJoin: () => query,
    where: () => query,
    select: (pick: (b: typeof eb) => string[]) => {
      cols = pick(eb);
      return query;
    },
    orderBy: () => query,
    limit: () => query,
    execute: async () =>
      world.rows.map((row) =>
        Object.fromEntries(
          cols.map((c) => {
            const [src, alias] = c.split(' as ');
            return [alias ?? src.replace(/^a\./, ''), row[src]];
          })
        )
      ),
  };
  return { dbRead: { selectFrom: () => query } };
});
vi.mock('$lib/server/main-app', () => ({ callMainApp: vi.fn() }));
vi.mock('$lib/server/main-app-flags', () => ({ modFallbackFlagEnabled: vi.fn() }));

import { getMyAnnouncements } from '../announcements';
import { announcementFormSchema, toSaveBody } from '../announcements-schema';

const announcement = (id: number, cover: [string, string | null, string | null] | null): Row => ({
  'a.id': id,
  'a.title': `t${id}`,
  'a.content': 'c',
  'a.domain': ['blue'],
  'i.url': cover?.[0] ?? null,
  'i.ingestion': cover?.[1] ?? null,
  'i.blockedFor': cover?.[2] ?? null,
});

beforeEach(() => {
  world.rows = [
    announcement(1, ['u1', 'Scanned', null]),
    announcement(2, ['u2', 'Blocked', 'AiNotVerified']),
    announcement(3, ['u3', 'Blocked', 'moderated']),
    announcement(4, ['u4', 'Blocked', null]),
    announcement(5, ['u5', 'Scanned', 'TOS']),
    announcement(6, null),
  ];
});

describe('announcement cover', () => {
  it('lists every announcement, with a cover url only where the owner may have the media', async () => {
    const rows = await getMyAnnouncements(7);
    expect(rows.map((r) => [r.id, r.coverUrl])).toEqual([
      [1, 'u1'],
      [2, 'u2'],
      [3, null],
      [4, null],
      [5, null],
      [6, null],
    ]);
  });

  it('sends no cover on a save without a new upload, so the main app keeps the stored one', () => {
    const form = { id: '3', title: 't', content: 'c', domain: 'blue', profileOnly: 'on' };
    expect(toSaveBody(announcementFormSchema.parse(form))).not.toHaveProperty('coverImage');
    const coverKey = crypto.randomUUID();
    expect(toSaveBody(announcementFormSchema.parse({ ...form, coverKey }))).toHaveProperty(
      'coverImage.url',
      coverKey
    );
  });
});
