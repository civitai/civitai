import fs from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * The feed-go region/etag golden (apps/feed-go/testdata/golden/v1-model-versions/region-etag.json):
 * the shapes of GET /api/v1/model-versions/[id] the Go feed service answers with
 * FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG. Each case's `expect` is required of the REAL Node app
 * here, and of feed-go by its own tests over the same file, so the two agree through it:
 *
 *  - `region`: the handler under its real MixedAuthEndpoint, inside and outside a restricted region
 *    (the statement's level, the status, the Cache-Control, the 404 body, the served model face, the
 *    version description, the showcase's levels, the file names);
 *  - `etag`: the real MixedAuthEndpoint over the query as Next parses it (parseReqUrl) and the real
 *    checkNotUpToDate over the replicas' replay positions (dbWrite), at a fixed clock: whether the
 *    primary was read, and the X-Expires sent;
 *  - `conditional`: raw request lines through Node's own http parser, then Next's bundled `fresh`
 *    over `req.headers`, as sendEtagResponse calls it.
 */

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CIVITAI_LINK ??= 'https://link.example.test';
  // A made-up country code, restricted since long before the fixed clock; read by the real
  // region-blocking module when it loads.
  process.env.REGION_RESTRICTION_CONFIG = 'XX:2020-01-01';
  vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
  vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.red');
  vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
});
// The privacy read's Kysely client: a database with no row for the version (a version with no
// privacy inputs), so the read falls through to the Prisma one on the db mock, as Node's does.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const empty = pgliteKysely(() => ({ query: async () => ({ rows: [] }) } as never));
  return { loadKyselyDb: async () => ({ kyselyRead: empty, kyselyWrite: empty }) };
});
vi.mock('@civitai/next-axiom', () => ({
  withAxiom:
    (h: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      h(...args),
}));

import { parseReqUrl } from 'next/dist/lib/url';
// Next's bundled `fresh` (sendEtagResponse's), which ships no types.
const fresh = createRequire(path.join(process.cwd(), 'package.json'))(
  'next/dist/compiled/fresh'
) as (reqHeaders: Record<string, unknown>, resHeaders: Record<string, unknown>) => boolean;
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';
import handler from '~/pages/api/v1/model-versions/[id]';

type FaceModel = {
  name: string;
  sfwName: string | null;
  nsfw: boolean;
  nsfwLevel: number;
  sfwCoverImageId: number | null;
};
type RegionExpect = {
  status: number;
  cacheControl: string | null;
  level: number;
  body?: unknown;
  modelName?: string;
  description?: string | null;
  imageLevels?: number[];
  fileNames?: string[];
};
type RegionCase = {
  name: string;
  restricted: boolean;
  found: boolean;
  poi?: boolean;
  noFiles?: boolean;
  versionNsfwLevel: number;
  model: FaceModel;
  imageLevels: number[];
  expect: RegionExpect;
};
type EtagCase = {
  name: string;
  query: string;
  replay: (string | null)[] | 'error';
  expect: unknown;
};
type ConditionalCase = { name: string; lines: string[]; fresh: boolean | null };

const golden = JSON.parse(
  fs.readFileSync(
    path.resolve(
      __dirname,
      '../../../../../apps/feed-go/testdata/golden/v1-model-versions/region-etag.json'
    ),
    'utf8'
  )
) as {
  now: string;
  region: { versionId: number; modelId: number; cases: RegionCase[] };
  etag: { cases: EtagCase[] };
  conditional: { etag: string; cases: ConditionalCase[] };
};
const { versionId, modelId } = golden.region;
const OWNER = 1001;

/** getImagesForModelVersion's rows, one per level, as its statement selects them. */
const showcaseRows = (levels: number[]) =>
  levels.map((nsfwLevel, i) => ({
    id: 8001 + i,
    userId: OWNER,
    name: null,
    url: `u${i}`,
    nsfwLevel,
    width: 1,
    height: 1,
    hash: null,
    type: 'image',
    metadata: null,
    minor: false,
    poi: false,
    modelVersionId: versionId,
    meta: null,
    availability: 'Public',
    hasMeta: false,
    hasPositivePrompt: false,
    onSite: false,
    remixOfId: null,
  }));

function versionRow(c: Pick<RegionCase, 'versionNsfwLevel' | 'model' | 'poi' | 'noFiles'>) {
  return {
    id: versionId,
    modelId,
    name: 'v1.0',
    nsfwLevel: c.versionNsfwLevel,
    status: 'Published',
    baseModel: 'SDXL 1.0',
    description: '<p>d</p>',
    availability: 'Public',
    flags: 0,
    vaeId: null,
    files: c.noFiles
      ? []
      : [
          {
            id: 7001,
            url: 's3://bucket/a',
            sizeKB: 1024.5,
            name: 'model.safetensors',
            overrideName: 'custom.safetensors',
            type: 'Model',
            visibility: 'Public',
            metadata: { fp: 'fp16', size: 'pruned', format: 'SafeTensor' },
            modelVersionId: versionId,
            hashes: [{ type: 'SHA256', hash: 'ABC' }],
          },
        ],
    metrics: [],
    model: {
      name: c.model.name,
      sfwName: c.model.sfwName,
      type: 'LORA',
      nsfw: c.model.nsfw,
      poi: !!c.poi,
      mode: null,
      availability: 'Public',
      userId: OWNER,
      minor: false,
      sfwOnly: false,
    },
  };
}

/** One GET through the REAL MixedAuthEndpoint; the version statement answers `row` at its level. */
async function request(
  row: ReturnType<typeof versionRow> | null,
  {
    query = '',
    host = 'civitai.red',
    restricted = false,
    imageLevels = [] as number[],
  }: { query?: string; host?: string; restricted?: boolean; imageLevels?: number[] } = {}
) {
  const levels: number[] = [];
  dbMock.dbRead.$queryRaw.mockImplementation((async (
    first: string[] | Prisma.Sql,
    ...values: unknown[]
  ) => {
    // A tagged template (the handler's statement) or a Prisma.Sql (getImagesForModelVersion's).
    const sql = Array.isArray(first) ? Prisma.sql(first, ...values) : first;
    const text = sql.strings.join('?');
    if (text.includes('"RecommendedResource" rr')) {
      const level = sql.values[sql.values.length - 1] as number;
      levels.push(level);
      return row && (row.nsfwLevel & level) !== 0 ? [structuredClone(row)] : [];
    }
    // The showcase statement: every image, the handler filters them at its level.
    if (text.includes('"Image"') && text.includes('modelVersionId'))
      return showcaseRows(imageLevels);
    return [];
  }) as never);
  const url = `/api/v1/model-versions/${versionId}${query ? `?${query}` : ''}`;
  const parsed = parseReqUrl(url);
  const { req, res, header } = createRealApiPair({
    url,
    // Next's pages-api template: the parsed query, then the route params over it.
    query: { ...(parsed?.query as Record<string, string | string[]>), id: String(versionId) },
    // getRegion's header: the restricted made-up country, or one no rule names.
    headers: { host, 'cf-ipcountry': restricted ? 'XX' : 'YY' },
  });
  let body!: {
    model: { name: string };
    description: string | null;
    images: { nsfwLevel: number }[];
    files: { name: string }[];
  };
  const json = res.json.bind(res);
  res.json = ((b: never) => {
    body = b;
    return json(b);
  }) as typeof res.json;
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { status: res.statusCode, body, header, levels };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the feed-go region/etag golden: region', () => {
  it('holds both regions, found and not, each 404 body, and a .com face (positive control)', () => {
    const cases = golden.region.cases;
    expect(new Set(cases.map((c) => c.restricted)).size).toBe(2);
    const bodies = new Set(cases.map((c) => JSON.stringify(c.expect.body ?? null)));
    expect(bodies.size).toBe(3);
    expect(cases.some((c) => c.expect.status === 200 && c.expect.modelName !== c.model.name)).toBe(
      true
    );
  });

  it.each(golden.region.cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    dbMock.dbRead.model.findMany.mockImplementation((async (args: { where: { poi?: boolean } }) => {
      // getHiddenModelIds' poi read.
      if (args.where.poi === true) return c.poi ? [{ id: modelId, userId: OWNER }] : [];
      // getServedModelNames' face read (readModelFacesViaPrisma).
      if (c.model.sfwName == null && !c.model.nsfw) return [];
      return [{ id: modelId, type: 'LORA', meta: null, ...c.model }];
    }) as never);
    const got = await request(c.found ? versionRow(c) : null, {
      restricted: c.restricted,
      imageLevels: c.imageLevels,
    });
    const actual = {
      status: got.status,
      cacheControl: got.header('Cache-Control') ?? null,
      level: got.levels[0],
      ...(got.status === 200
        ? {
            modelName: got.body.model.name,
            description: got.body.description,
            imageLevels: got.body.images.map((i: { nsfwLevel: number }) => i.nsfwLevel),
            fileNames: got.body.files.map((f: { name: string }) => f.name),
          }
        : { body: got.body }),
    };
    expect(got.levels, 'one version statement').toHaveLength(1);
    expect(actual).toEqual(c.expect);
  });
});

describe('the feed-go region/etag golden: etag', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(golden.now));
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it('holds both answers, checked and not (positive control)', () => {
    const outcomes = new Set(golden.etag.cases.map((c) => JSON.stringify(c.expect)));
    expect(outcomes.size).toBe(3);
  });

  it.each(golden.etag.cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    // Recorded here, asserted after the request: checkNotUpToDate's catch would swallow a failing
    // expect raised inside the mock.
    const statements: string[] = [];
    dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: string[]) => {
      statements.push(strings.join('?'));
      if (c.replay === 'error') throw new Error('replication status unavailable');
      return c.replay.map((replay_lsn) => ({ replay_lsn }));
    }) as never);
    const model = {
      name: 'My Model',
      sfwName: null,
      nsfw: false,
      nsfwLevel: 1,
      sfwCoverImageId: null,
    };
    const got = await request(versionRow({ versionNsfwLevel: 1, model }), { query: c.query });
    expect(got.status).toBe(200);
    // The primary read, when there is one, is checkNotUpToDate's statement as feed-go runs it.
    for (const sql of statements)
      expect(sql).toBe(
        'SELECT replay_lsn::text FROM get_replication_status() where application_name like ' +
          "'ro-c16-%'"
      );
    const actual = {
      checked: statements.length > 0,
      xExpires: got.header('X-Expires') ?? null,
    };
    expect(actual).toEqual(c.expect);
  });
});

describe('the feed-go region/etag golden: conditional', () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.end(JSON.stringify(fresh(req.headers, { etag: golden.conditional.etag })));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  /** The lines as raw bytes (each JSON character one latin1 byte), through Node's http parser. */
  const send = (lines: string[]) =>
    new Promise<boolean>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          Buffer.from(
            `GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${lines.join('\r\n')}\r\n\r\n`,
            'latin1'
          )
        );
      });
      let out = '';
      socket.on('data', (d) => (out += d.toString('latin1')));
      socket.on('error', reject);
      socket.on('end', () => resolve(JSON.parse(out.split('\r\n\r\n')[1])));
    });

  it('holds both answers (positive control)', () => {
    expect(new Set(golden.conditional.cases.map((c) => c.fresh)).size).toBe(2);
  });

  it.each(golden.conditional.cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    expect(await send(c.lines)).toBe(c.fresh);
  });
});
