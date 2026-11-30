import { describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/** The backfill flag as Flipt answers it: true, false, or null (unreadable). */
const flag = vi.hoisted(() => ({ value: null as boolean | null, reads: [] as unknown[][] }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  readFliptBoolean: async (...args: unknown[]) => {
    flag.reads.push(args);
    return flag.value;
  },
}));
import type { StampUnstampedResult } from '~/server/services/apps/doc-store';
import {
  DocStoreError,
  DocStoreMigrationPendingError,
} from '~/server/services/apps/doc-store.types';
import type { StampBackfillRun } from '~/server/services/apps/storage-stamp-backfill.service';
import {
  advanceStampBackfillRun,
  assertServeTimeStamped,
  createStampInference,
  isStampBackfillOn,
  UNSTAMPED_UNREADABLE_REFUSAL,
} from '~/server/services/apps/storage-stamp-backfill.service';
import type { ApprovedManifest } from '~/server/services/apps/storage-schema-majors';

/**
 * The stamp backfill's rule (`createStampInference`), the serve-time approve guard
 * (`assertServeTimeStamped`) and the run loop over a scripted store. The store operation runs on
 * PGlite in `doc-store.serve-time.pglite.test.ts`; the run table in
 * `storage-stamp-backfill.sql.test.ts`. Majors are pairwise distinct (1, 2, 3) and times distinct.
 */

const closed = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  properties,
});
const cardsAt = (schema: unknown, migrations?: unknown[]) => ({
  storage: {
    collections: {
      cards: { visibility: 'private', schema, ...(migrations ? { migrations } : {}) },
      notes: { visibility: 'private' },
    },
  },
});
// cards: @1 {name} → @2 {title} (rename, approved Oct 10 10:00) → @3 adds a required `state`
// (default, approved Oct 20 10:00). notes never changes (@1).
const at = (day: number, h = 0, m = 0) => new Date(Date.UTC(2026, 9, day, h, m));
const HISTORY: ApprovedManifest[] = [
  { id: 'pubreq_v1', manifest: cardsAt(closed({ name: {} })), reviewedAt: at(1, 10) },
  {
    id: 'pubreq_v2',
    manifest: cardsAt(closed({ title: {} }), [{ op: 'rename', from: '/name', to: '/title' }]),
    reviewedAt: at(10, 10),
  },
  {
    id: 'pubreq_v3',
    manifest: cardsAt({ ...closed({ title: {}, state: {} }), required: ['state'] }, [
      { op: 'default', path: '/state', value: 'draft' },
    ]),
    reviewedAt: at(20, 10),
  },
];

describe('createStampInference', () => {
  const infer = createStampInference({ approved: HISTORY, collection: 'cards' });

  it('🔴 the major of the latest approval reviewed at or before the last write', () => {
    expect(infer(at(5))).toEqual({ major: 1 });
    expect(infer(at(15))).toEqual({ major: 2 });
    expect(infer(at(25))).toEqual({ major: 3 });
    // At the review instant itself the new major is enforced.
    expect(infer(at(10, 10))).toEqual({ major: 2 });
  });

  it('🔴 a write within 15 minutes before an approval is left unstamped; just outside, it is stamped', () => {
    expect(infer(at(10, 9, 46))).toEqual({ skip: 'approval_window' });
    expect(infer(at(10, 9, 45))).toEqual({ skip: 'approval_window' });
    expect(infer(at(10, 9, 44))).toEqual({ major: 1 });
    expect(infer(at(20, 9, 59))).toEqual({ skip: 'approval_window' });
  });

  it('no approval at or before the write, or the collection not declared there: unstamped', () => {
    expect(infer(at(1, 0))).toEqual({ skip: 'no_major' });
    expect(createStampInference({ approved: HISTORY, collection: 'ghosts' })(at(15))).toEqual({
      skip: 'no_major',
    });
  });

  it('keeps each collection apart', () => {
    expect(createStampInference({ approved: HISTORY, collection: 'notes' })(at(25))).toEqual({
      major: 1,
    });
  });
});

describe('assertServeTimeStamped (the serve-time approve guard)', () => {
  it('🔴 refuses while a migrated collection holds an unstamped document, naming each', async () => {
    const hasUnstamped = vi.fn(async (_app: string, c: string) => c !== 'notes');
    await expect(
      assertServeTimeStamped({
        appBlockId: 'ab_GUARD_1',
        collections: ['posts', 'cards', 'notes'],
        hasUnstamped,
      })
    ).rejects.toThrow(
      "App Storage cannot migrate this version yet: storage.collections.cards, storage.collections.posts still hold documents with no recorded schema version, which this version's migration would not reach. Nothing was changed; the platform is recording their versions, so approve again later."
    );
    expect(hasUnstamped.mock.calls.map(([app, c]) => `${app}/${c}`)).toEqual([
      'ab_GUARD_1/cards',
      'ab_GUARD_1/notes',
      'ab_GUARD_1/posts',
    ]);
  });

  it('🔴 fails closed: a count that cannot be read refuses', async () => {
    await expect(
      assertServeTimeStamped({
        appBlockId: 'ab_GUARD_2',
        collections: ['cards'],
        hasUnstamped: async () => {
          throw new Error('appdata unreachable');
        },
      })
    ).rejects.toThrow(UNSTAMPED_UNREADABLE_REFUSAL);
  });

  it('passes when every migrated collection is stamped, and reads nothing for no plan', async () => {
    const hasUnstamped = vi.fn(async () => false);
    await expect(
      assertServeTimeStamped({ appBlockId: 'ab_GUARD_3', collections: ['cards'], hasUnstamped })
    ).resolves.toBeUndefined();
    await assertServeTimeStamped({ appBlockId: 'ab_GUARD_3', collections: [], hasUnstamped });
    expect(hasUnstamped).toHaveBeenCalledTimes(1);
  });
});

const run = (over: Partial<StampBackfillRun> = {}): StampBackfillRun => ({
  appBlockId: 'ab_STAMP_7',
  collection: 'cards',
  status: 'running',
  cursor: null,
  scanned: 0,
  stamped: 0,
  skipped: 0,
  raced: 0,
  failures: [],
  lastError: null,
  attempts: 0,
  claimToken: 'claim-1',
  ...over,
});

const page = (over: Partial<StampUnstampedResult>): StampUnstampedResult => ({
  scanned: 0,
  stamped: 0,
  skipped: 0,
  raced: 0,
  failures: [],
  next: null,
  ...over,
});

function scripted(pages: (StampUnstampedResult | Error)[]) {
  const decided: unknown[] = [];
  const calls: unknown[] = [];
  const store = {
    stampUnstampedDocuments: vi.fn(
      async (
        app: string,
        collection: string,
        decide: (doc: { scopeUid: number; key: string; updatedAt: Date }) => unknown,
        opts: unknown
      ) => {
        calls.push([app, collection, opts]);
        // The decision handed over is the inference over the history read for the app.
        decided.push(decide({ scopeUid: 0, key: 'k', updatedAt: at(15) }));
        const next = pages.shift();
        if (!next) throw new Error('no more pages scripted');
        if (next instanceof Error) throw next;
        return next;
      }
    ),
  };
  return { store, calls, decided };
}

describe('advanceStampBackfillRun', () => {
  const readApproved = vi.fn(async () => HISTORY);

  it('🔴 pages to the end with the inferred stamps, then completes; skips make it completed_with_skips', async () => {
    const { store, calls, decided } = scripted([
      page({ scanned: 2, stamped: 2, next: { scopeUid: 0, key: 'b' } }),
      page({
        scanned: 2,
        stamped: 1,
        skipped: 1,
        failures: [{ scopeUid: 0, key: 'd', code: 'approval_window' }],
      }),
    ]);
    const persisted: [string, boolean][] = [];
    const left = await advanceStampBackfillRun(run(), {
      store,
      isOn: async () => true,
      readApproved,
      persist: async (r, done) => void persisted.push([r.status, done]),
    });
    expect(calls).toEqual([
      ['ab_STAMP_7', 'cards', { after: null, limit: 100 }],
      ['ab_STAMP_7', 'cards', { after: { scopeUid: 0, key: 'b' }, limit: 100 }],
    ]);
    expect(decided).toEqual([{ major: 2 }, { major: 2 }]);
    expect(persisted).toEqual([
      ['running', false],
      ['completed_with_skips', true],
    ]);
    expect(left).toMatchObject({
      scanned: 4,
      stamped: 3,
      skipped: 1,
      failures: [{ scopeUid: 0, key: 'd', code: 'approval_window' }],
    });
  });

  it('🔴 flag off or unreadable: paused before any page, pending where it stopped', async () => {
    const { store, calls } = scripted([]);
    const left = await advanceStampBackfillRun(run({ cursor: { scopeUid: 3, key: 'q' } }), {
      store,
      isOn: async () => false,
      readApproved,
      persist: async () => undefined,
    });
    expect(calls).toEqual([]);
    expect(left).toMatchObject({
      status: 'pending',
      cursor: { scopeUid: 3, key: 'q' },
      lastError: 'paused: app-blocks-storage-stamp-backfill is off or unreadable',
    });
  });

  it('a transient store state or the missing column waits without an attempt; any other failure counts one', async () => {
    for (const err of [
      new DocStoreError('service_unavailable', 'down'),
      new DocStoreMigrationPendingError('m.sql', 'no column'),
    ]) {
      const { store } = scripted([err]);
      const left = await advanceStampBackfillRun(run(), {
        store,
        isOn: async () => true,
        readApproved,
        persist: async () => undefined,
      });
      expect([left.status, left.attempts]).toEqual(['pending', 0]);
    }
    const { store } = scripted([new Error('boom')]);
    const left = await advanceStampBackfillRun(run({ attempts: 4 }), {
      store,
      isOn: async () => true,
      readApproved,
      persist: async () => undefined,
    });
    expect([left.status, left.attempts, left.lastError]).toEqual([
      'failed',
      5,
      'gave up after 5 failed attempts: boom',
    ]);
  });
});

describe('isStampBackfillOn', () => {
  it('🔴 fail-closed: only a readable true runs the backfill, for that app', async () => {
    const answers: boolean[] = [];
    for (const value of [true, false, null]) {
      flag.value = value;
      answers.push(await isStampBackfillOn('ab_FLAG_9'));
    }
    expect(answers).toEqual([true, false, false]);
    expect(flag.reads[0]).toEqual(['app-blocks-storage-stamp-backfill', 'ab_FLAG_9']);
  });
});
