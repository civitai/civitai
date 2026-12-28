import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hubPglite } from '../../../../test/hub-pglite';

/**
 * `grantOffline`'s write to the consent row, against Postgres in a zone that is not UTC, with pg's
 * default Date binding: the grant's timestamps land as UTC wall clock whatever the pool does.
 */

const h = vi.hoisted(() => ({ db: { current: null as unknown } }));
vi.mock('$lib/server/db/db', () => ({
  get db() {
    if (!h.db.current) throw new Error('the pglite client was not installed for this test');
    return h.db.current;
  },
}));
vi.mock('$lib/server/redis', () => ({ getRedis: () => null, getSysRedis: () => null }));
vi.mock('$lib/server/orchestrator-cache', () => ({
  bustOAuthBuzzLimitCache: vi.fn(async () => undefined),
  expireOrchestratorUserTokens: vi.fn(async () => undefined),
}));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: vi.fn(async () => undefined),
  logAxiomError: vi.fn(async () => undefined),
}));

const { grantOffline } = await import('../offline-grant');

const USER = 7100;
const CLIENT = 'third-party-app';
const FIRST = new Date('2026-12-09T16:00:00.000Z');
const LATER = new Date('2026-12-10T05:30:00.000Z');
const zoneBefore = process.env.TZ;

let pglite: PGlite;

beforeAll(async () => {
  process.env.TZ = 'America/Denver';
  pglite = new PGlite();
  await pglite.exec(`
    CREATE TABLE "OauthClient" (
      "id" TEXT PRIMARY KEY, "userId" INTEGER, "grants" TEXT[] NOT NULL DEFAULT '{}',
      "isConfidential" BOOLEAN NOT NULL DEFAULT false, "skipConsent" BOOLEAN NOT NULL DEFAULT false,
      "accessMode" TEXT NOT NULL DEFAULT 'open'
    );
    CREATE TABLE "OauthConsent" (
      "userId" INTEGER NOT NULL, "clientId" TEXT NOT NULL, "scope" TEXT NOT NULL DEFAULT '1',
      "buzzLimit" JSONB, "offlineGrantedAt" TIMESTAMP(3), "offlineBuzzLimit" INTEGER,
      "offlineBuzzPeriod" TEXT, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT '2000-01-01 00:00:00',
      PRIMARY KEY ("userId", "clientId")
    );
    INSERT INTO "OauthClient" ("id", "userId") VALUES ('${CLIENT}', 1);
  `);
  h.db.current = hubPglite(pglite);
});
afterAll(async () => {
  await pglite.close();
  process.env.TZ = zoneBefore;
});
afterEach(async () => {
  await pglite.exec(`DELETE FROM "OauthConsent"`);
});

const grant = (now: Date) =>
  grantOffline({
    userId: USER,
    clientId: CLIENT,
    scope: 1n,
    rememberScope: false,
    proposed: null,
    submitted: null,
    now,
  });

async function consentRow() {
  const { rows } = await pglite.query<{ offlineGrantedAt: string; updatedAt: string }>(
    `SELECT "offlineGrantedAt"::text AS "offlineGrantedAt", "updatedAt"::text AS "updatedAt"
       FROM "OauthConsent" WHERE "userId" = $1 AND "clientId" = $2`,
    [USER, CLIENT]
  );
  return rows[0];
}

describe('grantOffline', () => {
  it('runs in a zone that is not UTC', () => {
    expect(FIRST.getTimezoneOffset()).not.toBe(0);
  });

  it('records the grant at its UTC wall clock', async () => {
    await grant(FIRST);
    expect((await consentRow()).offlineGrantedAt).toBe('2026-12-09 16:00:00');
  });

  it("keeps an unbroken grant's start on re-approval and stamps updatedAt in UTC", async () => {
    await grant(FIRST);
    await grant(LATER);
    expect(await consentRow()).toEqual({
      offlineGrantedAt: '2026-12-09 16:00:00',
      updatedAt: '2026-12-10 05:30:00',
    });
  });

  it('starts a new grant on a consent row that had none', async () => {
    await pglite.query(`INSERT INTO "OauthConsent" ("userId", "clientId") VALUES ($1, $2)`, [
      USER,
      CLIENT,
    ]);
    await grant(LATER);
    expect(await consentRow()).toEqual({
      offlineGrantedAt: '2026-12-10 05:30:00',
      updatedAt: '2026-12-10 05:30:00',
    });
  });
});
