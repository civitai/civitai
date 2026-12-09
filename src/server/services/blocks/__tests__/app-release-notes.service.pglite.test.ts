import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { BlocklistType } from '~/server/common/enums';
import {
  carryListingReleaseNotes,
  type ReleaseNotesModelCall,
  ReleaseNotesEditError,
  editReleaseNotes,
  getPublicReleaseNotes,
  getReleaseNotesCheck,
  getReleaseNotesForReview,
  releaseNotesStillGenerating,
  runReleaseNotesCheck,
  runReleaseNotesGeneration,
  saveDeveloperNotes,
  screenDeveloperNotes,
  startReleaseNotesGeneration,
} from '~/server/services/blocks/app-release-notes.service';

/**
 * App release notes against a real Postgres (PGlite) through the generated Prisma client: what
 * the store shows (approved versions only, the developer's notes over the generated ones), what a
 * submit stores and refuses, the moderator edit and its audit row, best-effort generation, and the
 * agent review's release-notes check.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "app_listings" (
    "id" TEXT PRIMARY KEY,
    "slug" TEXT NOT NULL UNIQUE,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "app_block_id" TEXT,
    "revision_of_id" TEXT,
    "tagline" TEXT,
    "description" TEXT,
    "category" TEXT,
    "external_url" TEXT,
    "connect_requested_scopes" INTEGER
  );
  CREATE TABLE "app_block_publish_requests" (
    "id" TEXT PRIMARY KEY,
    "app_block_id" TEXT,
    "slug" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "manifest_diff_summary" JSONB NOT NULL DEFAULT '{"kind":"first-version"}',
    "submitted_at" TIMESTAMPTZ NOT NULL,
    "reviewed_at" TIMESTAMPTZ,
    "submitted_by_user_id" INTEGER NOT NULL DEFAULT 990000777,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE "app_listing_publish_requests" (
    "id" TEXT PRIMARY KEY,
    "app_listing_id" TEXT,
    "slug" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "submitted_at" TIMESTAMPTZ NOT NULL,
    "reviewed_at" TIMESTAMPTZ,
    "submitted_by_user_id" INTEGER NOT NULL DEFAULT 990000777,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE "app_listing_moderation_events" (
    "id" TEXT PRIMARY KEY,
    "app_listing_id" TEXT,
    "slug" TEXT NOT NULL,
    "actor_user_id" INTEGER,
    "report_id" TEXT,
    "action" TEXT NOT NULL,
    "reason" TEXT,
    "detail" TEXT,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE "KeyValue" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL);
`;

// The table under test, as the migration creates it.
const RELEASE_NOTES_TABLE = `
  CREATE TABLE "app_release_notes" (
    "publish_request_id" TEXT NOT NULL,
    "request_kind" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "submitted_by_user_id" INTEGER,
    "developer_notes" TEXT,
    "generated_notes" TEXT,
    "generated_at" TIMESTAMPTZ(6),
    "edited_by_user_id" INTEGER,
    "edited_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "app_release_notes_pkey" PRIMARY KEY ("publish_request_id"),
    CONSTRAINT "app_release_notes_request_kind_check" CHECK ("request_kind" IN ('block', 'listing'))
  );
`;

// Pairwise-distinct ids, versions and texts: no assertion can pass by matching another row.
const MODERATOR = 990000411;
/** The submitter of every fixture request (the request tables' column default). */
const DEVELOPER = 990000777;
const BLOCK = 'ab_rn_0001';
const SLUG = 'notes-alpha';
const LISTING = 'apl_rn_0002';
const OFFSITE = 'apl_rn_off_0003';
const OFFSITE_SLUG = 'notes-offsite-beta';
const SHADOW = 'apl_rn_shadow_0004';

const V1 = 'pubreq_rn_v1_0011';
const V2 = 'pubreq_rn_v2_0012';
const V3 = 'pubreq_rn_v3_0013';
const PENDING = 'pubreq_rn_pending_0014';
const REJECTED = 'pubreq_rn_rejected_0015';
const OFF_APPROVED = 'alpr_rn_approved_0021';
const OFF_PENDING = 'alpr_rn_pending_0022';

const TEXT = {
  v1Developer: 'First public release of the sticker maker.',
  v2Generated: '- Faster sticker export.',
  v3Developer: 'Stickers can now be shared to a collection.',
  v3Generated: '- Adds a share button.',
  pendingDeveloper: 'Unreleased: a secret holiday theme.',
  rejectedGenerated: '- A rejected change nobody approved.',
  offApproved: 'Connect login now remembers you.',
  offPending: 'Pending connect change, not live.',
};

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const db = () => h.prisma as unknown as PrismaClient;
const on = async () => true;
const off = async () => false;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA + RELEASE_NOTES_TABLE);
});
afterAll(() => h?.stop());

beforeEach(async () => {
  redisMock.redis.get.mockImplementation(async (key: string) => {
    if (key.endsWith(`:${BlocklistType.LinkDomain}`))
      return JSON.stringify({ type: BlocklistType.LinkDomain, data: ['blocked-link.example'] });
    if (key.endsWith(`:${BlocklistType.MessagePattern}`))
      return JSON.stringify({ type: BlocklistType.MessagePattern, data: [] });
    return null;
  });
  await h.pg.exec(`
    TRUNCATE "app_listings", "app_block_publish_requests", "app_listing_publish_requests",
      "app_listing_moderation_events", "KeyValue", "app_release_notes";
    INSERT INTO "app_listings" ("id", "slug", "name", "kind", "app_block_id", "revision_of_id",
      "tagline", "external_url") VALUES
      ('${LISTING}', '${SLUG}', 'Notes Alpha', 'onsite', '${BLOCK}', NULL, NULL, NULL),
      ('${OFFSITE}', '${OFFSITE_SLUG}', 'Notes Beta', 'offsite', NULL, NULL, 'Old tagline',
        'https://beta.example/'),
      ('${SHADOW}', 'rev-notes-beta', 'Notes Beta Two', 'offsite', NULL, '${OFFSITE}',
        'New tagline', 'https://beta.example/');
    INSERT INTO "app_block_publish_requests"
      ("id", "app_block_id", "slug", "status", "version", "submitted_at", "reviewed_at") VALUES
      ('${V1}', '${BLOCK}', '${SLUG}', 'approved', '1.0.0', '2026-09-01Z', '2026-09-02Z'),
      ('${V2}', '${BLOCK}', '${SLUG}', 'approved', '1.1.0', '2026-10-01Z', '2026-10-02Z'),
      ('${REJECTED}', '${BLOCK}', '${SLUG}', 'rejected', '1.1.5', '2026-10-15Z', '2026-10-16Z'),
      ('${V3}', '${BLOCK}', '${SLUG}', 'approved', '1.2.0', '2026-11-01Z', '2026-11-02Z'),
      ('${PENDING}', '${BLOCK}', '${SLUG}', 'pending', '1.3.0', '2026-12-01Z', NULL);
    INSERT INTO "app_listing_publish_requests"
      ("id", "app_listing_id", "slug", "status", "submitted_at", "reviewed_at") VALUES
      ('${OFF_APPROVED}', '${OFFSITE}', '${OFFSITE_SLUG}', 'approved', '2026-10-01Z', '2026-10-03Z'),
      ('${OFF_PENDING}', '${SHADOW}', '${OFFSITE_SLUG}', 'pending', '2026-12-02Z', NULL);
    INSERT INTO "app_release_notes"
      ("publish_request_id", "request_kind", "slug", "developer_notes", "generated_notes") VALUES
      ('${V1}', 'block', '${SLUG}', '${TEXT.v1Developer}', NULL),
      ('${V2}', 'block', '${SLUG}', NULL, '${TEXT.v2Generated}'),
      ('${V3}', 'block', '${SLUG}', '${TEXT.v3Developer}', '${TEXT.v3Generated}'),
      ('${PENDING}', 'block', '${SLUG}', '${TEXT.pendingDeveloper}', NULL),
      ('${REJECTED}', 'block', '${SLUG}', NULL, '${TEXT.rejectedGenerated}'),
      ('${OFF_APPROVED}', 'listing', '${OFFSITE_SLUG}', '${TEXT.offApproved}', NULL),
      ('${OFF_PENDING}', 'listing', '${OFFSITE_SLUG}', '${TEXT.offPending}', NULL);
  `);
});

describe('getPublicReleaseNotes (the store page)', () => {
  it("shows the live version's notes, the developer's over the generated, and earlier approved versions newest first", async () => {
    expect(await getPublicReleaseNotes(db(), LISTING, { flagOn: on })).toEqual({
      current: {
        publishRequestId: V3,
        version: '1.2.0',
        approvedAt: '2026-11-02T00:00:00.000Z',
        text: TEXT.v3Developer,
        source: 'developer',
      },
      earlier: [
        {
          publishRequestId: V2,
          version: '1.1.0',
          approvedAt: '2026-10-02T00:00:00.000Z',
          text: TEXT.v2Generated,
          source: 'generated',
        },
        {
          publishRequestId: V1,
          version: '1.0.0',
          approvedAt: '2026-09-02T00:00:00.000Z',
          text: TEXT.v1Developer,
          source: 'developer',
        },
      ],
    });
  });

  it("never shows a pending or rejected version's notes", async () => {
    const shown = JSON.stringify(await getPublicReleaseNotes(db(), LISTING, { flagOn: on }));
    expect(shown).not.toContain(TEXT.pendingDeveloper);
    expect(shown).not.toContain(TEXT.rejectedGenerated);
    expect(shown).not.toContain(PENDING);
    expect(shown).not.toContain(REJECTED);
  });

  it('reads an off-site listing from its own approved requests only', async () => {
    expect(await getPublicReleaseNotes(db(), OFFSITE, { flagOn: on })).toEqual({
      current: {
        publishRequestId: OFF_APPROVED,
        version: null,
        approvedAt: '2026-10-03T00:00:00.000Z',
        text: TEXT.offApproved,
        source: 'developer',
      },
      earlier: [],
    });
  });

  it('lists a version once after a reset to pending is re-approved', async () => {
    // The reset clone of v1.2.0 carries its notes (copyReleaseNotes), then is approved again.
    await h.pg.exec(`
      INSERT INTO "app_block_publish_requests"
        ("id", "app_block_id", "slug", "status", "version", "submitted_at", "reviewed_at") VALUES
        ('pubreq_rn_v3_reset_0016', '${BLOCK}', '${SLUG}', 'approved', '1.2.0', '2026-11-20Z',
         '2026-11-21Z');
    `);
    const { copyReleaseNotes } = await import('~/server/services/blocks/app-release-notes.service');
    await copyReleaseNotes(db(), V3, 'pubreq_rn_v3_reset_0016');
    const notes = await getPublicReleaseNotes(db(), LISTING, { flagOn: on });
    expect(notes?.current).toMatchObject({
      publishRequestId: 'pubreq_rn_v3_reset_0016',
      text: TEXT.v3Developer,
    });
    expect(notes?.earlier.map((e) => e.publishRequestId)).toEqual([V2, V1]);
  });

  it('shows nothing while the flag is off', async () => {
    expect(await getPublicReleaseNotes(db(), LISTING, { flagOn: off })).toBeNull();
  });
});

describe('screenDeveloperNotes + saveDeveloperNotes (a submit)', () => {
  it('stores typed notes, trimmed', async () => {
    const notes = await screenDeveloperNotes('  Adds offline mode.  ', { isModerator: false });
    expect(notes).toBe('Adds offline mode.');
    await saveDeveloperNotes(db(), {
      publishRequestId: 'pubreq_rn_new_0031',
      requestKind: 'block',
      slug: SLUG,
      submittedByUserId: DEVELOPER,
      developerNotes: notes!,
    });
    const review = await getReleaseNotesForReview(db(), 'pubreq_rn_new_0031');
    expect(review.developerNotes).toBe('Adds offline mode.');
    expect(
      (await db().appReleaseNote.findUnique({ where: { publishRequestId: 'pubreq_rn_new_0031' } }))
        ?.submittedByUserId
    ).toBe(DEVELOPER);
    expect(review.generatedNotes).toBeNull();
  });

  it('passes a submit without notes through untouched', async () => {
    expect(await screenDeveloperNotes(undefined, { isModerator: false })).toBeNull();
    expect(await screenDeveloperNotes('   ', { isModerator: false })).toBeNull();
  });

  it('refuses notes that link a blocked domain', async () => {
    await expect(
      screenDeveloperNotes('See https://blocked-link.example/x for details', {
        isModerator: false,
      })
    ).rejects.toThrow(/invalid urls: .*blocked-link\.example/);
  });

  it('refuses notes over the changelog bound', async () => {
    await expect(screenDeveloperNotes('x'.repeat(2001), { isModerator: false })).rejects.toThrow(
      'changelog must be at most 2000 characters'
    );
  });

  // The PGlite socket reports a failed statement as a dropped connection, not Postgres's error
  // code, so the missing table is the code Prisma raises for it (P2021), from a stand-in client.
  it('does not throw while the table is missing: the submit goes on without the notes', async () => {
    const missing = {
      appReleaseNote: {
        upsert: vi.fn(async () => {
          throw Object.assign(new Error('table does not exist'), { code: 'P2021' });
        }),
      },
    } as unknown as PrismaClient;
    await expect(
      saveDeveloperNotes(missing, {
        publishRequestId: 'pubreq_rn_new_0032',
        requestKind: 'block',
        slug: SLUG,
        submittedByUserId: DEVELOPER,
        developerNotes: 'Adds offline mode.',
      })
    ).resolves.toBe(false);
  });
});

describe('generation (best-effort, flag-gated)', () => {
  // Generation writes only while the request is pending, so each case gets a pending request.
  beforeEach(async () => {
    await h.pg.exec(`
      INSERT INTO "app_block_publish_requests"
        ("id", "app_block_id", "slug", "status", "version", "submitted_at") VALUES
        ${[41, 42, 43, 44, 45, 46, 47, 48]
          .map(
            (n) => `('pubreq_rn_gen_00${n}', '${BLOCK}', '${SLUG}', 'pending', '2.0.${n}', now())`
          )
          .join(',\n')};
    `);
  });
  const args = (publishRequestId: string) => ({
    db: db(),
    publishRequestId,
    requestKind: 'block' as const,
    slug: SLUG,
    loadDiff: async () => ({
      manifest: { added: [], removed: [], changed: [{ field: 'name', from: 'A', to: 'B' }] },
      files: { added: ['src/share.ts'], removed: [], changed: [] },
    }),
  });

  it('stores what the model wrote', async () => {
    const callModel = vi.fn<ReleaseNotesModelCall>(async () => ({
      notes: '- Renamed the app to B.',
    }));
    expect(await runReleaseNotesGeneration(args('pubreq_rn_gen_0041'), { callModel })).toBe(
      'stored'
    );
    expect(callModel.mock.lastCall?.[0].user).toBe(
      '## Manifest changes\n~ name: A -> B\n## Files\nadded src/share.ts'
    );
    const review = await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0041');
    expect(review.generatedNotes).toBe('- Renamed the app to B.');
    // The row is the submitter's, read from the request (the personal-data export keys on it).
    expect(
      (await db().appReleaseNote.findUnique({ where: { publishRequestId: 'pubreq_rn_gen_0041' } }))
        ?.submittedByUserId
    ).toBe(DEVELOPER);
  });

  it('keeps the developer notes a submit stored when generation lands after them', async () => {
    await saveDeveloperNotes(db(), {
      publishRequestId: 'pubreq_rn_gen_0042',
      requestKind: 'block',
      slug: SLUG,
      submittedByUserId: DEVELOPER,
      developerNotes: 'Renamed.',
    });
    await runReleaseNotesGeneration(args('pubreq_rn_gen_0042'), {
      callModel: async () => ({ notes: '- Renamed the app to B.' }),
    });
    const review = await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0042');
    expect(review).toMatchObject({
      developerNotes: 'Renamed.',
      generatedNotes: '- Renamed the app to B.',
    });
  });

  it('resolves, never rejects, and stores nothing when the model call fails', async () => {
    const outcome = await runReleaseNotesGeneration(args('pubreq_rn_gen_0043'), {
      callModel: async () => {
        throw new Error('provider timed out');
      },
    });
    expect(outcome).toBe('failed');
    const review = await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0043');
    expect(review.generatedNotes).toBeNull();
  });

  it('drops generated text that the blocked-content check refuses', async () => {
    const outcome = await runReleaseNotesGeneration(args('pubreq_rn_gen_0047'), {
      callModel: async () => ({ notes: '- See https://blocked-link.example/free' }),
    });
    expect(outcome).toBe('blocked');
    expect((await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0047')).generatedNotes).toBeNull();
  });

  it('stores nothing when the request was approved before generation finished', async () => {
    const outcome = await runReleaseNotesGeneration(args('pubreq_rn_gen_0048'), {
      callModel: async () => {
        await h.pg.exec(
          `UPDATE "app_block_publish_requests" SET "status" = 'approved', "reviewed_at" = now()
           WHERE "id" = 'pubreq_rn_gen_0048'`
        );
        return { notes: '- Too late.' };
      },
    });
    expect(outcome).toBe('not-pending');
    expect((await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0048')).generatedNotes).toBeNull();
  });

  it("never overwrites a moderator's edit", async () => {
    await editReleaseNotes(db(), {
      publishRequestId: PENDING,
      developerNotes: null,
      generatedNotes: '- Corrected by a moderator.',
      actorUserId: MODERATOR,
    });
    const outcome = await runReleaseNotesGeneration(args(PENDING), {
      callModel: async () => ({ notes: '- A late model guess.' }),
    });
    expect(outcome).toBe('edited');
    expect((await getReleaseNotesForReview(db(), PENDING)).generatedNotes).toBe(
      '- Corrected by a moderator.'
    );
  });

  it('calls no model for a first version (no diff)', async () => {
    const callModel = vi.fn(async () => ({ notes: 'never' }));
    const outcome = await runReleaseNotesGeneration(
      { ...args('pubreq_rn_gen_0044'), loadDiff: async () => null },
      { callModel }
    );
    expect(outcome).toBe('no-diff');
    expect(callModel).not.toHaveBeenCalled();
  });

  it('does nothing while the flag is off', async () => {
    const run = vi.fn(runReleaseNotesGeneration);
    expect(
      await startReleaseNotesGeneration(args('pubreq_rn_gen_0045'), { flagOn: off, run })
    ).toBe('disabled');
    // The run is started synchronously before `start` returns, so its absence here is final.
    expect(run).not.toHaveBeenCalled();
  });

  it('returns before the model answers, and the run resolves (never rejects) when it fails', async () => {
    let fail!: (e: Error) => void;
    const callModel = vi.fn(
      () =>
        new Promise<unknown>((_, reject) => {
          fail = reject;
        })
    );
    let scheduled: Promise<unknown> | undefined;
    const run: typeof runReleaseNotesGeneration = (a, d) => {
      const p = runReleaseNotesGeneration(a, d);
      scheduled = p;
      return p;
    };
    await expect(
      startReleaseNotesGeneration(args('pubreq_rn_gen_0046'), { flagOn: on, callModel, run })
    ).resolves.toBe('started');
    await vi.waitFor(() => expect(callModel).toHaveBeenCalled());
    fail(new Error('provider down'));
    await expect(scheduled).resolves.toBe('failed');
    expect((await getReleaseNotesForReview(db(), 'pubreq_rn_gen_0046')).generatedNotes).toBeNull();
  });

  it("builds an off-site revision's diff from the listing fields it changes", async () => {
    const { loadListingReleaseNotesDiff } = await import(
      '~/server/services/blocks/app-release-notes.service'
    );
    expect(await loadListingReleaseNotesDiff(db(), OFF_PENDING)).toEqual({
      listingChanges: [
        { field: 'name', from: 'Notes Beta', to: 'Notes Beta Two' },
        { field: 'tagline', from: 'Old tagline', to: 'New tagline' },
      ],
    });
  });
});

describe('releaseNotesStillGenerating (the review card polls while true)', () => {
  const SUBMITTED = new Date('2026-12-01T00:00:00Z');
  const at = (ms: number) => new Date(SUBMITTED.getTime() + ms);
  const UPDATE = 'pubreq_rn_poll_0061';
  beforeEach(async () => {
    await h.pg.exec(`
      INSERT INTO "app_block_publish_requests"
        ("id", "app_block_id", "slug", "status", "version", "manifest_diff_summary", "submitted_at")
      VALUES ('${UPDATE}', '${BLOCK}', '${SLUG}', 'pending', '3.0.0', '{"kind":"update"}',
        '2026-12-01T00:00:00Z');
    `);
  });
  const none = { publishRequestId: UPDATE, generatedNotes: null, editedAt: null };

  it('is true for a pending update with no generated notes yet, inside the window', async () => {
    expect(await releaseNotesStillGenerating(db(), none, at(30_000))).toBe(true);
  });

  it('is false once notes exist, after an edit, past the window, or for a first version', async () => {
    expect(
      await releaseNotesStillGenerating(db(), { ...none, generatedNotes: '- x' }, at(30_000))
    ).toBe(false);
    expect(
      await releaseNotesStillGenerating(db(), { ...none, editedAt: at(1_000) }, at(30_000))
    ).toBe(false);
    expect(await releaseNotesStillGenerating(db(), none, at(4 * 60_000))).toBe(false);
    // PENDING (the fixture's own pending row) has no update diff: nothing will be generated.
    expect(
      await releaseNotesStillGenerating(db(), { ...none, publishRequestId: PENDING }, at(30_000))
    ).toBe(false);
  });

  it('is false once the request is decided', async () => {
    await h.pg.exec(
      `UPDATE "app_block_publish_requests" SET "status" = 'approved' WHERE "id" = '${UPDATE}'`
    );
    expect(await releaseNotesStillGenerating(db(), none, at(30_000))).toBe(false);
  });
});

describe('carryListingReleaseNotes (an off-site re-review of the live listing)', () => {
  it("gives the new request the listing's latest approved notes", async () => {
    await h.pg.exec(`
      INSERT INTO "app_listing_publish_requests"
        ("id", "app_listing_id", "slug", "status", "submitted_at") VALUES
        ('alpr_rn_reset_0023', '${OFFSITE}', '${OFFSITE_SLUG}', 'pending', now());
    `);
    await h.pg.exec(
      `UPDATE "app_release_notes" SET "submitted_by_user_id" = ${DEVELOPER}
       WHERE "publish_request_id" = '${OFF_APPROVED}'`
    );
    await carryListingReleaseNotes(db(), OFFSITE, 'alpr_rn_reset_0023');
    const carried = await db().appReleaseNote.findUnique({
      where: { publishRequestId: 'alpr_rn_reset_0023' },
    });
    expect(carried).toMatchObject({
      developerNotes: TEXT.offApproved,
      submittedByUserId: DEVELOPER,
    });
  });
});

describe('editReleaseNotes (a moderator correction before approve)', () => {
  it('persists both texts, records who edited, and writes the audit event', async () => {
    const result = await editReleaseNotes(db(), {
      publishRequestId: PENDING,
      developerNotes: '  A holiday theme.  ',
      generatedNotes: '- Adds a seasonal theme.',
      actorUserId: MODERATOR,
    });
    expect(result).toMatchObject({
      developerNotes: 'A holiday theme.',
      generatedNotes: '- Adds a seasonal theme.',
      editedByUserId: MODERATOR,
      shown: { text: 'A holiday theme.', source: 'developer' },
    });
    expect(result.editedAt).toBeInstanceOf(Date);

    const events = await db().appListingModerationEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      appListingId: LISTING,
      slug: SLUG,
      actorUserId: MODERATOR,
      action: 'moderator-edit',
      detail: 'release-notes',
      before: {
        publishRequestId: PENDING,
        developerNotes: TEXT.pendingDeveloper,
        generatedNotes: null,
      },
      after: {
        publishRequestId: PENDING,
        developerNotes: 'A holiday theme.',
        generatedNotes: '- Adds a seasonal theme.',
      },
    });
  });

  it('strips NUL characters, which the text column refuses', async () => {
    const result = await editReleaseNotes(db(), {
      publishRequestId: PENDING,
      developerNotes: 'H\u0000o\u0000l\u0000i\u0000d\u0000a\u0000y',
      generatedNotes: '\u0000- Theme.',
      actorUserId: MODERATOR,
    });
    expect(result).toMatchObject({ developerNotes: 'Holiday', generatedNotes: '- Theme.' });
  });

  it('edits an off-site revision request the same way', async () => {
    const result = await editReleaseNotes(db(), {
      publishRequestId: OFF_PENDING,
      developerNotes: '',
      generatedNotes: '- Renamed to Notes Beta Two.',
      actorUserId: MODERATOR,
    });
    expect(result.developerNotes).toBeNull();
    expect(result.shown).toEqual({ text: '- Renamed to Notes Beta Two.', source: 'generated' });
  });

  it('refuses a version that is no longer pending, and changes nothing', async () => {
    await expect(
      editReleaseNotes(db(), {
        publishRequestId: V3,
        developerNotes: 'rewritten',
        generatedNotes: null,
        actorUserId: MODERATOR,
      })
    ).rejects.toBeInstanceOf(ReleaseNotesEditError);
    expect((await getReleaseNotesForReview(db(), V3)).developerNotes).toBe(TEXT.v3Developer);
    expect(await db().appListingModerationEvent.count()).toBe(0);
  });
});

describe('runReleaseNotesCheck (the agent review section)', () => {
  const REPORT = 'arar_rn_0051';
  const loadDiff = async () => ({ files: { added: ['src/theme.ts'], removed: [], changed: [] } });

  it('compares both texts with the diff and stores the findings against the report', async () => {
    const callModel = vi.fn<ReleaseNotesModelCall>(async () => ({
      findings: [
        {
          notes: 'developer',
          problem: 'unsupported',
          claim: 'a secret holiday theme',
          detail: 'No theme strings are in the diff.',
        },
        { notes: 'developer', problem: 'not-a-problem', claim: 'dropped' },
      ],
      summary: 'One claim is not in the diff.',
    }));
    expect(
      await runReleaseNotesCheck(
        { db: db(), publishRequestId: PENDING, reportId: REPORT, loadDiff },
        { flagOn: on, callModel }
      )
    ).toBe('checked');
    const prompt = callModel.mock.lastCall?.[0].user;
    expect(prompt).toContain(TEXT.pendingDeveloper);
    expect(prompt).toContain('added src/theme.ts');
    expect(await getReleaseNotesCheck(db(), REPORT)).toEqual({
      status: 'complete',
      checked: { developer: TEXT.pendingDeveloper, generated: null },
      findings: [
        {
          notes: 'developer',
          problem: 'unsupported',
          claim: 'a secret holiday theme',
          detail: 'No theme strings are in the diff.',
        },
      ],
      summary: 'One claim is not in the diff.',
    });
  });

  it('stores a failed check rather than nothing when the model fails', async () => {
    await runReleaseNotesCheck(
      { db: db(), publishRequestId: PENDING, reportId: REPORT, loadDiff },
      {
        flagOn: on,
        callModel: async () => {
          throw new Error('provider down');
        },
      }
    );
    expect(await getReleaseNotesCheck(db(), REPORT)).toMatchObject({
      status: 'failed',
      reason: 'provider down',
    });
  });

  it('🔴 skips a first version (no previous approved version): no model call, no flags', async () => {
    const callModel = vi.fn<ReleaseNotesModelCall>(async () => ({
      findings: [{ notes: 'developer', problem: 'unsupported', claim: 'everything' }],
    }));
    expect(
      await runReleaseNotesCheck(
        { db: db(), publishRequestId: PENDING, reportId: REPORT, loadDiff: async () => null },
        { flagOn: on, callModel }
      )
    ).toBe('no-diff');
    expect(callModel).not.toHaveBeenCalled();
    expect(await getReleaseNotesCheck(db(), REPORT)).toBeNull();
  });

  it('stores nothing for a version without notes, or while the flag is off', async () => {
    const callModel = vi.fn(async () => ({ findings: [] }));
    expect(
      await runReleaseNotesCheck(
        { db: db(), publishRequestId: 'pubreq_rn_none_0052', reportId: REPORT, loadDiff },
        { flagOn: on, callModel }
      )
    ).toBe('no-notes');
    expect(
      await runReleaseNotesCheck(
        { db: db(), publishRequestId: PENDING, reportId: REPORT, loadDiff },
        { flagOn: off, callModel }
      )
    ).toBe('disabled');
    expect(callModel).not.toHaveBeenCalled();
    expect(await getReleaseNotesCheck(db(), REPORT)).toBeNull();
  });
});
