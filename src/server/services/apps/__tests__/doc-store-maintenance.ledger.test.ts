import { describe, expect, it } from 'vitest';
import { createDocStore, createDocStoreMaintenance } from '~/server/services/apps/doc-store';
import { importersOf } from './import-ledger';

/**
 * Maintenance — review-namespace deletion (`purgeReview`, `listReviewAppIds`), account
 * deletion (`wipeAccount`), app deletion (`purgeApp`) and schema migration (`migrateDocuments`) —
 * runs with settings that reach every `rev:` row of a request, one user's rows in every app, or
 * one app's rows in every namespace, or rewrites documents no viewer wrote, so it lives on its own
 * object, never on the store the block-token routes hold. These cases pin who may obtain it, by
 * parsing every import in src; they fail when the set grows OR shrinks.
 */
describe('document-store maintenance is reachable from its seven callers only', () => {
  it('only the publish-request decision path, the sweep job, the purge module, the schema-migration run, the erase run, the stamp backfill and the mark migration import the maintenance instance', () => {
    expect(importersOf('server/services/apps/doc-store-maintenance.instance')).toEqual([
      'server/jobs/sweep-review-storage.ts',
      'server/services/apps/doc-store-purge.ts',
      // The erase purge (`migrateDocuments`, stamped), which `jobs/run-storage-erasures.ts` drives.
      'server/services/apps/storage-erase-run.service.ts',
      'server/services/apps/storage-mark-migration.service.ts',
      'server/services/apps/storage-migration-run.service.ts',
      // The stamp backfill (`stampUnstampedDocuments`, driven by `jobs/run-storage-stamp-backfill.ts`)
      // and the serve-time approve guard (`hasUnstampedDocuments`).
      'server/services/apps/storage-stamp-backfill.service.ts',
      'server/services/blocks/publish-request.service.ts',
    ]);
  });

  // Every bulk erasure (a user's data in every app, an app's data for every user) goes through
  // `doc-store-purge.ts`: the moderator content wipe (`user.service.ts`), the opt-in on account
  // deletion and the deleted-app reaper.
  it('the account and app erasures reach the store through the purge module only', () => {
    expect(importersOf('server/services/apps/doc-store-purge')).toEqual([
      'server/jobs/reap-deleted-app-storage.ts',
      'server/jobs/remove-deleted-account-app-data.ts',
      'server/services/user.service.ts',
    ]);
  });

  it('only the maintenance instance obtains the factory from the store module', () => {
    expect(importersOf('server/services/apps/doc-store', 'createDocStoreMaintenance')).toEqual([
      'server/services/apps/doc-store-maintenance.instance.ts',
    ]);
  });

  it('the maintenance object is exactly the ten maintenance operations; the viewer store has none', () => {
    const MAINTENANCE = [
      'expireMaintDumps',
      'hasUnstampedDocuments',
      'listMaintRuns',
      'listReviewAppIds',
      'migrateDocuments',
      'purgeApp',
      'purgeDump',
      'purgeReview',
      'stampUnstampedDocuments',
      'wipeAccount',
    ];
    expect(Object.keys(createDocStoreMaintenance({ db: null })).sort()).toEqual(MAINTENANCE);
    const viewer = Object.keys(createDocStore({ db: null }));
    expect(viewer.filter((k) => MAINTENANCE.includes(k))).toEqual([]);
  });
});
