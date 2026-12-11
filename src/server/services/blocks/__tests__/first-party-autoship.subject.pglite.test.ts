import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  autoshipApproveParams,
  readAutoshipSubject,
} from '~/server/services/blocks/first-party-autoship.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "OauthClient" (id text PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE app_blocks (
      id text PRIMARY KEY,
      app_id text NOT NULL REFERENCES "OauthClient"(id),
      block_id text NOT NULL,
      status text NOT NULL,
      content_rating text NOT NULL,
      approved_scopes text[] NOT NULL DEFAULT '{}'
    );
    CREATE TABLE app_block_publish_requests (
      id text PRIMARY KEY,
      app_block_id text,
      slug text NOT NULL,
      submitted_by_user_id int NOT NULL,
      version text NOT NULL,
      manifest jsonb NOT NULL DEFAULT '{}',
      bundle_key text NOT NULL DEFAULT 'k',
      file_summary jsonb NOT NULL DEFAULT '{}',
      manifest_diff_summary jsonb NOT NULL DEFAULT '{}',
      status text NOT NULL,
      reviewed_at timestamptz
    );
  `);
});
afterAll(() => h?.stop());
beforeEach(() =>
  h.pg.exec(`TRUNCATE app_block_publish_requests, app_blocks, "OauthClient" CASCADE;
    INSERT INTO "OauthClient" VALUES ('c_official', 42), ('c_other', 7);
    INSERT INTO app_blocks VALUES
      ('blk_official', 'c_official', 'official-app', 'approved', 'pg13', '{user:read}'),
      ('blk_other', 'c_other', 'other-app', 'approved', 'pg13', '{}');`)
);

const request = (id: string, version: string, status: string, reviewedAt: string | null) =>
  h.pg.query(
    `INSERT INTO app_block_publish_requests (id, app_block_id, slug, submitted_by_user_id, version, status, reviewed_at)
     VALUES ($1, 'blk_official', 'official-app', 42, $2, $3, $4)`,
    [id, version, status, reviewedAt]
  );
const read = (id: string) => readAutoshipSubject(h.prisma as never, id);

describe('readAutoshipSubject', () => {
  it('🔴 the version guard reads the highest approved version, not the last one reviewed', async () => {
    await request('r_old', '1.5.0', 'approved', '2026-12-01T00:00:00Z');
    await request('r_new', '1.4.0', 'approved', '2026-12-05T00:00:00Z');
    await request('r_bad', 'not-a-version', 'approved', '2026-12-06T00:00:00Z');
    await request('r_rej', '9.0.0', 'rejected', '2026-12-07T00:00:00Z');
    await request('r_pend', '1.4.1', 'pending', null);
    const subject = await read('r_pend');
    expect(subject?.app?.highestApprovedVersion).toBe('1.5.0');
  });

  it('reads the app through the request and its owner through the OAuth client', async () => {
    await request('r_pend', '1.4.1', 'pending', null);
    const subject = await read('r_pend');
    expect(subject?.row).toMatchObject({
      slug: 'official-app',
      version: '1.4.1',
      status: 'pending',
    });
    expect(subject?.app).toEqual({
      status: 'approved',
      ownerUserId: 42,
      approvedScopes: ['user:read'],
      contentRating: 'pg13',
      highestApprovedVersion: null,
    });
  });

  it('an unknown request reads as null', async () => {
    await expect(read('r_missing')).resolves.toBeNull();
  });
});

describe('autoshipApproveParams', () => {
  it('🔴 approves as the system reviewer with the agent-review gate on', () => {
    const input = {
      publishRequestId: 'r_1',
      mediaSplit: 'split' as const,
      firstPartyAutoship: { impersonatedBy: 1, version: '1.3.0' },
    };
    expect(autoshipApproveParams(input)).toEqual({
      ...input,
      reviewerUserId: -1,
      approvalNotes: 'auto:first-party',
      agentReviewRequired: true,
    });
  });
});
