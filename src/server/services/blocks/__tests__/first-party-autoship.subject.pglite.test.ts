import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { readAutoshipSubject } from '~/server/services/blocks/first-party-autoship.service';
import { autoshipDecision } from '~/server/services/blocks/first-party-autoship.logic';
import { autoshipTwin } from '~/server/services/blocks/__tests__/first-party-autoship.fixture';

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
      approved_scopes text[] NOT NULL DEFAULT '{}',
      manifest jsonb NOT NULL DEFAULT '{}'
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

const request = (
  id: string,
  version: string,
  status: string,
  reviewedAt: string | null,
  manifest: object = {}
) =>
  h.pg.query(
    `INSERT INTO app_block_publish_requests (id, app_block_id, slug, submitted_by_user_id, version, status, reviewed_at, manifest, manifest_diff_summary)
     VALUES ($1, 'blk_official', 'official-app', 42, $2, $3, $4, $5, $6)`,
    [id, version, status, reviewedAt, JSON.stringify(manifest), JSON.stringify(STALE_DIFF)]
  );
const live = (manifest: object) =>
  h.pg.query(`UPDATE app_blocks SET manifest = $1 WHERE id = 'blk_official'`, [
    JSON.stringify(manifest),
  ]);
const decideWith = (subject: Awaited<ReturnType<typeof read>>) => {
  const twin = autoshipTwin();
  return autoshipDecision({
    ...twin,
    row: { ...twin.row, manifestDiffSummary: subject?.row.manifestDiffSummary },
    app: { ...twin.app!, liveManifestDiff: subject?.app?.liveManifestDiff },
  });
};
/** What a submit stored when the replica still had an older approve: only `version` changed. */
const STALE_DIFF = { kind: 'update', added: [], removed: [], changed: [{ field: 'version' }] };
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
      liveManifestDiff: { kind: 'update', added: [], removed: [], changed: [] },
    });
  });

  it('🔴 a field a later approve removed, put back, is refused (diff read now, not at submit)', async () => {
    await request('r_10', '1.0.0', 'approved', '2026-12-01T00:00:00Z', {
      version: '1.0.0',
      iframe: { src: 'https://x.example' },
    });
    await request('r_11', '1.1.0', 'approved', '2026-12-05T00:00:00Z', { version: '1.1.0' });
    await live({ version: '1.1.0' });
    await request('r_12', '1.2.0', 'pending', null, {
      version: '1.2.0',
      iframe: { src: 'https://x.example' },
    });
    const subject = await read('r_12');
    expect(subject?.row.manifestDiffSummary).toMatchObject({ kind: 'update', added: ['iframe'] });
    expect(decideWith(subject)).toEqual({
      ok: false,
      reason: 'manifest field(s) outside the allowlist: iframe',
    });
  });

  it('its twin, changing only allowlisted fields against the highest approve, ships', async () => {
    await request('r_11', '1.1.0', 'approved', '2026-12-05T00:00:00Z', { version: '1.1.0' });
    await live({ version: '1.1.0' });
    await request('r_12', '1.2.0', 'pending', null, { version: '1.2.0', description: 'New' });
    expect(decideWith(await read('r_12'))).toMatchObject({ ok: true });
  });

  it('🔴 a field the live app lacks is refused when a lower version was approved after a higher one', async () => {
    const x = { iframe: { src: 'https://x.example' } };
    await request('r_110', '1.1.0', 'approved', '2026-12-01T00:00:00Z', { version: '1.1.0', ...x });
    await request('r_105', '1.0.5', 'approved', '2026-12-05T00:00:00Z', { version: '1.0.5' });
    await live({ version: '1.0.5' });
    await request('r_120', '1.2.0', 'pending', null, { version: '1.2.0', ...x });
    const subject = await read('r_120');
    // Against the highest approve (1.1.0, reviewed first) only the version changed.
    expect(subject?.row.manifestDiffSummary).toMatchObject({ added: [], removed: [] });
    expect(decideWith(subject)).toEqual({
      ok: false,
      reason: 'against the live app: manifest field(s) outside the allowlist: iframe',
    });
  });

  it('🔴 an unreadable live manifest is refused', async () => {
    await request('r_11', '1.1.0', 'approved', '2026-12-05T00:00:00Z', { version: '1.1.0' });
    await h.pg.query(`UPDATE app_blocks SET manifest = 'null'::jsonb WHERE id = 'blk_official'`);
    await request('r_12', '1.2.0', 'pending', null, { version: '1.2.0' });
    expect(decideWith(await read('r_12'))).toEqual({
      ok: false,
      reason: 'against the live app: no upgrade diff recorded',
    });
  });

  it('an unknown request reads as null', async () => {
    await expect(read('r_missing')).resolves.toBeNull();
  });
});
