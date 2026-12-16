import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { CAPTION_LIMITS } from '$lib/training-captions';
import { datasetZip, rangeServer } from '../training-captions/__tests__/zip-range-fixture';

/**
 * Restricted versions show no captions to a moderator without the CSAM review grant: one test per leg
 * of the check, each beside a clean control, plus the grant holder and the training-tags fallback.
 * The rule was set with the captions feature (civitai/civitai#11981); change these tests only with
 * that rule.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, callModEndpoint } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  callModEndpoint: vi.fn(),
}));

vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../user-actions.service', () => ({ callModEndpoint }));
vi.mock('../axiom', () => ({ logToAxiom: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));

const { isCaptionsRestricted, readTrainingCaptions, CAPTIONS_ACTIVITY, DOWNLOAD_ACTIVITY } =
  await import('../training-captions.service');
const { GET: downloadTrainingData } = await import(
  '../../../routes/api/training-data/[versionId]/+server'
);
const { getTrainingTags } = await import('../training-tags.service');
const { HELD_MEDIA_PAGE } = await import('../held-media');
const { applyGrants } = await import('../access');

const OWNER = 7;
const MODEL = 10;
const V = 100;
const FILE = 1000;
// The real access rule decides who holds the grant: both users reach Model Lookup and a sibling image
// queue, and only GRANTED holds a role granted the CSAM review page. Pointing the check at another page,
// or widening it to the section, turns these red.
const MOD = { id: 2, roles: ['test-lookup', 'test-queue'] };
const GRANTED = { id: 3, roles: ['test-lookup', 'test-queue', 'test-review'] };

let pg: PGlite;

beforeAll(async () => {
  expect(HELD_MEDIA_PAGE).toBe('/images/csam');
  applyGrants({
    '/retool/model-lookup': ['test-lookup'],
    '/audit/training-data': ['test-lookup'],
    '/images/re-removals': ['test-queue'],
    [HELD_MEDIA_PAGE]: ['test-review'],
  });
  pg = await freshPglite();
  await pg.exec(CSAM_LINK_TABLES_SQL);
  await pg.exec(WITHHELD_TABLES_SQL);
  await pg.exec(`
    ALTER TABLE "User" ADD "deletedAt" TIMESTAMP, ADD "bannedAt" TIMESTAMP;
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 16, ingestion TEXT NOT NULL DEFAULT 'Scanned',
      "blockedFor" TEXT, "needsReview" TEXT, "userId" INTEGER NOT NULL DEFAULT 5, "postId" INTEGER,
      "pHash" BIGINT, minor BOOLEAN NOT NULL DEFAULT false, metadata JSONB NOT NULL DEFAULT '{}',
      "acceptableMinor" BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "scanJobs" JSONB, "tosViolation" BOOLEAN NOT NULL DEFAULT false
    );
    ALTER TABLE "Model" ADD "userId" int;
    ALTER TABLE "ModelVersion" ADD flags int NOT NULL DEFAULT 0;
    ALTER TABLE "CsamReport" ADD type text NOT NULL DEFAULT 'Image';
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "userId" int, "entityType" text, "entityId" int, activity text NOT NULL
    );
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL,
      "dataPurged" boolean NOT NULL DEFAULT false, "headerData" jsonb, metadata jsonb,
      url text NOT NULL DEFAULT 'datasets/d.zip', "deletedAt" timestamp
    );
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

afterAll(async () => {
  await pg?.close();
});

// The captions cache holds a read for 2 minutes; each test starts past it, so no test is answered by
// another test's read.
let clock = Date.parse('2030-01-01T00:00:00Z');
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  clock += 3 * 60_000;
  vi.setSystemTime(clock);
  vi.clearAllMocks();
  await pg.exec(`
    TRUNCATE "Model", "ModelVersion", "Post", "Image", "CsamReport", "TextScanHold", "EntityModeration", "ModelFile", "ModActivity" CASCADE;
    INSERT INTO "Model" (id, meta, "userId") VALUES (${MODEL}, '{}', ${OWNER});
    INSERT INTO "ModelVersion" (id, meta, "modelId") VALUES (${V}, '{}', ${MODEL});
    INSERT INTO "Post" (id, "modelVersionId", "userId", metadata) VALUES (1, ${V}, ${OWNER}, '{}'), (2, ${V}, 99, '{}');
    INSERT INTO "Image" (id, url, "postId", "userId") VALUES (11, 'own-1', 1, ${OWNER}), (21, 'other-1', 2, 99);
    INSERT INTO "ModelFile" (id, "modelVersionId", type) VALUES
      (${FILE}, ${V}, 'Model'), (${FILE + 1}, ${V}, 'Training Data');
  `);
  const zip = await datasetZip({ 'a.png': 'png', 'a.txt': 'a cat, sitting', 'b.txt': 'a cat' });
  server = rangeServer(zip);
  callModEndpoint.mockResolvedValue({ ok: true, body: { url: 'https://storage.example/d.zip' } });
});

let server: ReturnType<typeof rangeServer>;

/** The captions (or other `activity`) audit rows written, as `userId:entityId`. */
const audits = async (activity = CAPTIONS_ACTIVITY) =>
  (
    await pg.query<{ row: string }>(
      `SELECT "userId" || ':' || "entityId" AS row FROM "ModActivity"
       WHERE activity = '${activity}' AND "entityType" = 'modelVersion' ORDER BY id`
    )
  ).rows.map((r) => r.row);

describe('isCaptionsRestricted', () => {
  it('is false for a clean version (the control every leg below is read against)', async () => {
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it("leg 1: an owner's showcase image that is withheld", async () => {
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'CSAM' WHERE id = 11`);
    expect(await isCaptionsRestricted(V)).toBe(true);
  });

  it('leg 1 scope', async () => {
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'CSAM' WHERE id = 21`);
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it('leg 2: a training-data report naming this version', async () => {
    await pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);
    expect(await isCaptionsRestricted(V)).toBe(true);
  });

  it('leg 2 matches a version id stored as text', async () => {
    await pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":["${V}"]}')`);
    expect(await isCaptionsRestricted(V)).toBe(true);
  });

  it('leg 2 ignores a report naming another version, or of another type', async () => {
    await pg.exec(`INSERT INTO "CsamReport" ("userId", type, details) VALUES
      (${OWNER}, 'TrainingData', '{"modelVersionIds":[999]}'),
      (500, 'Image', '{"modelVersionIds":[${V}]}')`);
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it("leg 2b: an owner's training-data report that names no version", async () => {
    for (const details of ['{}', '{"modelVersionIds":[]}', '{"modelVersionIds":5}', 'null']) {
      await pg.exec(`TRUNCATE "CsamReport" CASCADE; INSERT INTO "CsamReport" ("userId", type, details)
        VALUES (${OWNER}, 'TrainingData', '${details}')`);
      expect(await isCaptionsRestricted(V), details).toBe(true);
    }
  });

  it('leg 3a: the version or the model unpublished for a minor reason', async () => {
    await pg.exec(`UPDATE "ModelVersion" SET meta = '{"unpublishedReason":"mature-underage"}'`);
    expect(await isCaptionsRestricted(V)).toBe(true);
    await pg.exec(`UPDATE "ModelVersion" SET meta = '{}';
      UPDATE "Model" SET meta = '{"unpublishedReason":"photo-real-underage"}'`);
    expect(await isCaptionsRestricted(V)).toBe(true);
    await pg.exec(`UPDATE "Model" SET meta = '{"unpublishedReason":"spam"}'`);
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it('leg 3b: a live CSAM text hold on the model', async () => {
    await pg.exec(`INSERT INTO "TextScanHold" ("entityType", "entityId", label, status)
      VALUES ('Model', ${MODEL}, 'csam', 'Pending')`);
    expect(await isCaptionsRestricted(V)).toBe(true);
    await pg.exec(`UPDATE "TextScanHold" SET status = 'Dismissed'`);
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it('leg 3c: a csam verdict on the model whose hold is not written yet', async () => {
    await pg.exec(`INSERT INTO "EntityModeration" ("entityType", "entityId", status, "triggeredLabels", result)
      VALUES ('Model', ${MODEL}, 'Succeeded', '{csam}', '{"textHash":"h1"}')`);
    expect(await isCaptionsRestricted(V)).toBe(true);
    await pg.exec(`INSERT INTO "TextScanHold" ("entityType", "entityId", label, status, "textHash")
      VALUES ('Model', ${MODEL}, 'csam', 'Dismissed', 'h1')`);
    expect(await isCaptionsRestricted(V)).toBe(false);
  });

  it('reads a missing version, or a failed check, as restricted', async () => {
    expect(await isCaptionsRestricted(990000001)).toBe(true);
    await pg.exec(`ALTER TABLE "CsamReport" RENAME TO "CsamReportGone"`);
    try {
      expect(await isCaptionsRestricted(V)).toBe(true);
    } finally {
      await pg.exec(`ALTER TABLE "CsamReportGone" RENAME TO "CsamReport"`);
    }
  });
});

describe('readTrainingCaptions', () => {
  const restrict = () =>
    pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);

  it('serves captions on a clean version and writes the audit row', async () => {
    const out = await readTrainingCaptions(V, MOD, server.fetchFn);
    expect(out.status === 'ok' && out.captions.map((c) => c.text)).toEqual([
      'a cat, sitting',
      'a cat',
    ]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('answers unavailable on a restricted version, before any resolve or storage request', async () => {
    await restrict();
    expect(await readTrainingCaptions(V, MOD, server.fetchFn)).toEqual({
      status: 'unavailable',
    });
    expect(callModEndpoint).not.toHaveBeenCalled();
    expect(server.served).toEqual([]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('answers studio for an unarchived Studio run, audited, with no resolve or storage request', async () => {
    const file = (metadata: object, url = 'datasets/d.zip') =>
      pg.query(`UPDATE "ModelFile" SET metadata = $1, url = $2 WHERE id = ${FILE + 1}`, [
        JSON.stringify(metadata),
        url,
      ]);
    // The url is still the trained epoch, but no Studio link on version or model: an ordinary run.
    await file({ selectedEpochUrl: 'https://o.example/epoch' }, 'https://o.example/epoch');
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');

    await pg.exec(
      `UPDATE "Model" SET meta = '{"trainingStudioWorkflowId":"wf-studio"}' WHERE id = ${MODEL}`
    );
    // The owner can write the row's trainingResults; naming the model's Studio run there changes nothing.
    await file({ trainingResults: { workflowId: 'wf-studio' } });
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
    // Archived: the url is the dataset zip now, so its captions are read.
    await file({
      trainingResults: { workflowId: 'wf-studio' },
      selectedEpochUrl: 'https://o.example/epoch',
    });
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');

    vi.clearAllMocks();
    server.served.length = 0;
    await pg.exec(`DELETE FROM "ModActivity"`);
    await file({ selectedEpochUrl: 'https://o.example/epoch' }, 'https://o.example/epoch');
    expect(await readTrainingCaptions(V, MOD, server.fetchFn)).toEqual({ status: 'studio' });
    expect(callModEndpoint).not.toHaveBeenCalled();
    expect(server.served).toEqual([]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('serves the CSAM review grant holder on a restricted version, and still audits it', async () => {
    await restrict();
    const out = await readTrainingCaptions(V, GRANTED, server.fetchFn);
    expect(out.status).toBe('ok');
    expect(await audits()).toEqual([`${GRANTED.id}:${V}`]);
  });
});

describe('getTrainingTags falling back to captions', () => {
  it('counts tags from the captions when the model file has none', async () => {
    const view = await getTrainingTags(FILE, '', MOD, server.fetchFn);
    expect(view?.source).toBe('captions');
    expect(view?.tags).toEqual([
      { tag: 'a cat', count: 2 },
      { tag: 'sitting', count: 1 },
    ]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('says the tag list is partial when the captions read was cut at a cap', async () => {
    const files = Object.fromEntries(
      Array.from({ length: CAPTION_LIMITS.files + 1 }, (_, i) => [`${i}.txt`, 'a cat'])
    );
    const cut = rangeServer(await datasetZip(files));
    const view = await getTrainingTags(FILE, '', MOD, cut.fetchFn);
    expect(view?.source).toBe('captions');
    expect(view?.truncated).toBe(true);
  });

  it('falls back to the metadata view when storage fails, not a 500', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const view = await getTrainingTags(FILE, '', MOD, down);
    expect(view?.source).toBe('metadata');
  });

  it('refuses a restricted version: no captions, no storage request', async () => {
    await pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);
    const view = await getTrainingTags(FILE, '', MOD, server.fetchFn);
    expect(view?.source).toBe('metadata');
    expect(view?.tags).toEqual([]);
    expect(server.served).toEqual([]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });
});

// Ruled with the captions feature: a file's metadata tag counts are caption text in another form, so a
// restricted version shows them only to a CSAM review grant holder, exactly like its captions. Before
// relaxing this for metadata, change the rule, not the test.
describe('getTrainingTags metadata tags pass the captions gate', () => {
  const restrict = () =>
    pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);
  beforeEach(async () => {
    await pg.exec(`UPDATE "ModelFile"
      SET "headerData" = '{"ss_tag_frequency":{"d":{"a dog":3}},"ss_network_dim":"16"}'
      WHERE id = ${FILE}`);
  });

  it('serves metadata tags on an unrestricted version, audited (the gate does not close everything)', async () => {
    const view = await getTrainingTags(FILE, '', MOD, server.fetchFn);
    expect(view?.source).toBe('metadata');
    expect(view?.tags).toEqual([{ tag: 'a dog', count: 3 }]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('refuses metadata tags on a restricted version without the grant, as a file with no header', async () => {
    await restrict();
    const view = await getTrainingTags(FILE, '', MOD, server.fetchFn);
    expect(view).toMatchObject({
      source: 'metadata',
      status: 'no-header',
      tags: [],
      otherKeys: [],
    });
    expect(callModEndpoint).not.toHaveBeenCalled();
    expect(server.served).toEqual([]);
    expect(await audits()).toEqual([`${MOD.id}:${V}`]);
  });

  it('serves metadata tags on a restricted version to the grant holder, audited', async () => {
    await restrict();
    const view = await getTrainingTags(FILE, '', GRANTED, server.fetchFn);
    expect(view?.tags).toEqual([{ tag: 'a dog', count: 3 }]);
    expect(await audits()).toEqual([`${GRANTED.id}:${V}`]);
  });
});

describe('the captions cache', () => {
  it('answers a repeat read without storage, and holds a failed read for less time', async () => {
    await readTrainingCaptions(V, MOD, server.fetchFn);
    const requests = server.served.length;
    expect(requests).toBeGreaterThan(0);
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
    expect(server.served.length).toBe(requests);

    vi.setSystemTime((clock += 3 * 60_000));
    const zip = await datasetZip({ 'a.txt': 'a cat' });
    const refusing = rangeServer(zip, { ranges: false });
    expect((await readTrainingCaptions(V, MOD, refusing.fetchFn)).status).toBe('unavailable');
    expect(refusing.state.wholeFile).toBe(1);
    // A retry inside the window repeats none of the failed read's requests...
    const honest = rangeServer(zip);
    expect((await readTrainingCaptions(V, MOD, honest.fetchFn)).status).toBe('unavailable');
    expect(honest.served).toEqual([]);
    // ...and one after it reads again, well before an ok read would expire.
    vi.setSystemTime((clock += 31_000));
    expect((await readTrainingCaptions(V, MOD, honest.fetchFn)).status).toBe('ok');
  });

  it("does not hold a failed resolve: it ran on one moderator's session", async () => {
    callModEndpoint.mockResolvedValueOnce({ ok: false, status: 429, error: 'rate limited' });
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('unavailable');
    expect(server.served).toEqual([]);
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
    expect(server.served.length).toBeGreaterThan(0);
  });

  it('serves nothing from a held read once the version is weights-locked', async () => {
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
    await pg.exec(`UPDATE "ModelVersion" SET flags = ${1 << 7} WHERE id = ${V}`);
    expect(await readTrainingCaptions(V, MOD, server.fetchFn)).toEqual({ status: 'unavailable' });
  });

  it('reads again when what the resolver picks a file by changes', async () => {
    for (const change of [
      `UPDATE "ModelFile" SET metadata = '{"trainingResults":{"epochs":[1]}}' WHERE id = ${
        FILE + 1
      }`,
      `UPDATE "ModelFile" SET "deletedAt" = now() WHERE id = ${FILE + 1}`,
    ]) {
      expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
      const requests = server.served.length;
      await pg.exec(change);
      expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status, change).toBe('ok');
      expect(server.served.length, change).toBeGreaterThan(requests);
    }
  });

  it('reads again when the dataset file is replaced, not the old held read', async () => {
    expect((await readTrainingCaptions(V, MOD, server.fetchFn)).status).toBe('ok');
    await pg.exec(`UPDATE "ModelFile" SET url = 'datasets/new.zip' WHERE id = ${FILE + 1}`);
    const next = rangeServer(await datasetZip({ 'c.txt': 'a bird' }));
    const out = await readTrainingCaptions(V, MOD, next.fetchFn);
    expect(out.status === 'ok' && out.captions.map((c) => c.text)).toEqual(['a bird']);
  });
});

describe('the captions audit row', () => {
  it('serves nothing when the audit row cannot be written', async () => {
    await pg.exec(`ALTER TABLE "ModActivity" RENAME TO "ModActivityGone"`);
    try {
      expect(await readTrainingCaptions(V, MOD, server.fetchFn)).toEqual({ status: 'unavailable' });
      expect(server.served).toEqual([]);
    } finally {
      await pg.exec(`ALTER TABLE "ModActivityGone" RENAME TO "ModActivity"`);
    }
  });

  it('serves nothing for a resolved URL that is not absolute https', async () => {
    // A version no earlier test has read, so no held read can answer for it.
    await pg.exec(`INSERT INTO "ModelVersion" (id, meta, "modelId") VALUES (101, '{}', ${MODEL});
      INSERT INTO "ModelFile" (id, "modelVersionId", type) VALUES (1010, 101, 'Training Data')`);
    for (const url of ['/api/training-data/1', 'http://storage.example/d.zip']) {
      callModEndpoint.mockResolvedValue({ ok: true, body: { url } });
      expect(await readTrainingCaptions(101, GRANTED, server.fetchFn), url).toEqual({
        status: 'unavailable',
      });
    }
    expect(server.served).toEqual([]);
  });
});

describe('the training data download route', () => {
  const restrict = () =>
    pg.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);
  // The audit rows as storage is first asked for bytes.
  let auditedBeforeFetch: string[] = [];
  const storage = vi.fn(async () => {
    auditedBeforeFetch = await audits(DOWNLOAD_ACTIVITY);
    return new Response('zip bytes');
  });
  /** The route's answer: its status, or the status of the error it threw. */
  const download = async (user: typeof MOD) => {
    storage.mockClear();
    try {
      const res = await downloadTrainingData({
        params: { versionId: String(V) },
        locals: { user },
        fetch: storage,
      } as never);
      return res.status;
    } catch (e) {
      return (e as { status?: number }).status ?? e;
    }
  };

  it('serves an unrestricted version to any moderator, audited first', async () => {
    expect(await download(MOD)).toBe(200);
    expect(storage).toHaveBeenCalledTimes(1);
    expect(auditedBeforeFetch).toEqual([`${MOD.id}:${V}`]);
    expect(await audits(DOWNLOAD_ACTIVITY)).toEqual([`${MOD.id}:${V}`]);
  });

  it('refuses a restricted version to a moderator without the grant, before any resolve or fetch', async () => {
    await restrict();
    expect(await download(MOD)).toBe(403);
    expect(callModEndpoint).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(await audits(DOWNLOAD_ACTIVITY)).toEqual([`${MOD.id}:${V}`]);
  });

  it('serves a restricted version to the CSAM review grant holder, audited', async () => {
    await restrict();
    expect(await download(GRANTED)).toBe(200);
    expect(auditedBeforeFetch).toEqual([`${GRANTED.id}:${V}`]);
    expect(await audits(DOWNLOAD_ACTIVITY)).toEqual([`${GRANTED.id}:${V}`]);
  });

  it('refuses when the audit row cannot be written, before any resolve or fetch', async () => {
    await pg.exec(`ALTER TABLE "ModActivity" RENAME TO "ModActivityGone"`);
    try {
      expect(await download(GRANTED)).toBe(403);
      expect(callModEndpoint).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      await pg.exec(`ALTER TABLE "ModActivityGone" RENAME TO "ModActivity"`);
    }
  });

  it('refuses when the check itself fails', async () => {
    await pg.exec(`ALTER TABLE "CsamReport" RENAME TO "CsamReportGone"`);
    try {
      expect(await download(MOD)).toBe(403);
      expect(storage).not.toHaveBeenCalled();
    } finally {
      await pg.exec(`ALTER TABLE "CsamReportGone" RENAME TO "CsamReport"`);
    }
  });
});
