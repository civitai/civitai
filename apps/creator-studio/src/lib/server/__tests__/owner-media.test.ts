import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerMediaAllowed } from '../owner-media';

/**
 * The analytics pages hand a creator their own images' media. An image whose block leaves the owner no media
 * must come back without its url, on every path that reads one: the image drilldown, the top-media grid, and the
 * article, comic and 3D model covers on both the lists and the detail pages. The Postgres fakes answer only the
 * columns a query selects, so a lookup that stops reading the block columns fails here rather than reading as
 * "no block".
 */

type Row = Record<string, unknown>;
// `entities` stands in for the articles, comics and 3D models alike, each with one of the images as its cover.
const world = vi.hoisted(() => ({ images: [] as Row[], entities: [] as Row[] }));

// `'Image.url as coverUrl'` or `'url'`: the source column on the joined row, and the key it is answered under.
const project = (row: Row, cols: string[]) =>
  Object.fromEntries(
    cols.map((c) => {
      const [src, alias] = c.split(' as ');
      return [alias ?? src, row[src]];
    })
  );

vi.mock('$lib/server/db', () => {
  const builder = (table: string) => {
    let cols: string[] = [];
    const filters: [string, unknown][] = [];
    const joined = () =>
      table === 'Image'
        ? world.images
        : world.entities.map((a) => {
            const cover = world.images.find((i) => i.id === a.coverId) ?? {};
            return {
              ...a,
              ...Object.fromEntries(Object.entries(a).map(([k, v]) => [`${table}.${k}`, v])),
              ...Object.fromEntries(Object.entries(cover).map(([k, v]) => [`Image.${k}`, v])),
            };
          });
    const rows = () =>
      joined()
        .filter((r) =>
          filters.every(([col, val]) =>
            Array.isArray(val) ? val.includes(r[col]) : r[col] === val
          )
        )
        .map((r) => project(r, cols));
    const self = {
      leftJoin: () => self,
      where: (col: string, _op: string, val: unknown) => {
        filters.push([col, val]);
        return self;
      },
      select: (c: string[]) => {
        cols = c;
        return self;
      },
      execute: async () => rows(),
      executeTakeFirst: async () => rows()[0],
    };
    return self;
  };
  return { dbRead: { selectFrom: (t: string) => builder(t) }, dbWrite: {} };
});

vi.mock('@civitai/db/kysely', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    return {
      execute: async () => {
        // The comics list: each `i.<col> AS "<alias>"` the query selects from the cover image, and nothing else.
        if (text.includes('FROM "ComicProject" p')) {
          const coverCols = [...text.matchAll(/\bi\."?(\w+)"?\s+AS\s+"(\w+)"/g)];
          return {
            rows: world.entities.map((e) => {
              const cover = world.images.find((i) => i.id === e.coverId) ?? {};
              return {
                projectId: e.id,
                name: e.title,
                nsfwLevel: 1,
                published: true,
                createdAt: e.createdAt,
                chapters: 0,
                readers: 0,
                newReaders: 0,
                ...Object.fromEntries(coverCols.map(([, col, alias]) => [alias, cover[col]])),
              };
            }),
          };
        }
        const m = text.match(/^SELECT (.+) FROM "Image" WHERE id = ANY/);
        if (!m) return { rows: [] };
        const ids = values[0] as number[];
        const cols = m[1].split(',').map((c) => c.trim().replace(/"/g, ''));
        return { rows: world.images.filter((i) => ids.includes(i.id as number)).map((i) => project(i, cols)) };
      },
    };
  },
}));

vi.mock('$lib/server/cache', () => ({
  createCache: <A, R>({ fetch }: { fetch: (args: A) => Promise<R> }) => ({ get: fetch }),
  createSysCache: <A, R>({ fetch }: { fetch: (args: A) => Promise<R> }) => ({ get: fetch }),
}));
vi.mock('$lib/server/logger', () => ({ getLogger: () => ({ logToAxiom: async () => undefined }) }));

// Reactions rank every image and every listed article; the drilldowns, views and impressions answer nothing.
vi.mock('$lib/server/clickhouse', () => ({
  getClickhouse: () => ({
    $query: async (q: string) => {
      if (q.includes("'Image_Create'") && !q.includes('entityId =') && !q.includes('entityId IN'))
        return world.images.map((i) => ({ imageId: i.id, reactions: 1 }));
      if (q.includes("'Article_Create'") && q.includes('entityId IN'))
        return world.entities.map((a) => ({ articleId: a.id, reactions: 1 }));
      return [];
    },
  }),
}));

const { getImageViewDetail, getTopMedia, getArticleViewDetail, getTopArticles, getComics, getModel3ds } =
  await import('../analytics');
const { getComicViewDetail, getModel3dViewDetail } = await import('../analytics-detail');

const OWNER = 7;
const image = (id: number, ingestion: string, blockedFor: string | null) => ({
  id,
  userId: OWNER,
  url: `u${id}`,
  nsfwLevel: 1,
  type: 'image',
  createdAt: '2026-12-01T00:00:00Z',
  ingestion,
  blockedFor,
});
// Allowed: a clean image, and an AiNotVerified hold (the owner lifts it by adding metadata).
// Withheld: a moderation block, a Blocked scan with no reason, a list that only includes the exempt reason, and a
// reason left on an image whose rescan moved it off Blocked.
const IMAGES = [
  image(1, 'Scanned', null),
  image(2, 'Blocked', 'AiNotVerified'),
  image(3, 'Blocked', 'moderated'),
  image(4, 'Blocked', null),
  image(5, 'Blocked', 'AiNotVerified,TOS'),
  image(6, 'Scanned', 'TOS'),
];
const WITHHELD = [3, 4, 5, 6];
const urlFor = (id: number) => (WITHHELD.includes(id) ? null : `u${id}`);
const range = { userId: OWNER, from: '2026-12-01', to: '2026-12-31' };
const compare = { compareFrom: '2026-11-01', compareTo: '2026-11-30' };

beforeEach(() => {
  world.images = IMAGES.map((i) => ({ ...i }));
  world.entities = IMAGES.map((i) => ({
    id: 100 + (i.id as number),
    userId: OWNER,
    title: `a${i.id}`,
    name: `a${i.id}`,
    deletedAt: null,
    nsfwLevel: 1,
    publishedAt: '2026-12-02T00:00:00Z',
    createdAt: '2026-12-02T00:00:00Z',
    coverId: i.id,
  }));
});

describe('ownerMediaAllowed', () => {
  it.each(IMAGES.map((i) => [i.id, i.ingestion, i.blockedFor] as const))(
    'image %i (%s, %s)',
    (id, ingestion, blockedFor) => {
      expect(ownerMediaAllowed({ ingestion, blockedFor })).toBe(!WITHHELD.includes(id));
    }
  );
});

describe('analytics hand the owner no media for a withholding block', () => {
  it('image drilldown', async () => {
    for (const { id } of IMAGES) {
      const detail = await getImageViewDetail({ ...range, ...compare, imageId: id as number });
      expect(detail?.url, `image ${id}`).toBe(urlFor(id as number));
    }
  });

  it('top-media grid keeps every image, with the url only where allowed', async () => {
    const media = await getTopMedia(range);
    const urls = Object.fromEntries(
      media.map((m) => [m.imageId, m.url])
    );
    expect(urls).toEqual(Object.fromEntries(IMAGES.map((i) => [i.id, urlFor(i.id as number)])));
  });

  it('article detail and top-articles covers', async () => {
    for (const { id } of IMAGES) {
      const detail = await getArticleViewDetail({
        ...range,
        ...compare,
        articleId: 100 + (id as number),
      });
      expect(detail?.coverUrl, `article cover ${id}`).toBe(urlFor(id as number));
    }
    const top = await getTopArticles(range);
    expect(Object.fromEntries(top.map((a) => [a.articleId - 100, a.coverUrl]))).toEqual(
      Object.fromEntries(IMAGES.map((i) => [i.id, urlFor(i.id as number)]))
    );
  });

  it('comic list and detail covers', async () => {
    const { comics } = await getComics(range);
    expect(Object.fromEntries(comics.map((c) => [c.projectId - 100, c.coverUrl]))).toEqual(
      Object.fromEntries(IMAGES.map((i) => [i.id, urlFor(i.id as number)]))
    );
    for (const { id } of IMAGES) {
      const detail = await getComicViewDetail({ ...range, ...compare, projectId: 100 + (id as number) });
      expect(detail?.coverUrl, `comic cover ${id}`).toBe(urlFor(id as number));
    }
  });

  it('3D model list and detail covers', async () => {
    const { models } = await getModel3ds(range);
    expect(Object.fromEntries(models.map((m) => [m.model3dId - 100, m.coverUrl]))).toEqual(
      Object.fromEntries(IMAGES.map((i) => [i.id, urlFor(i.id as number)]))
    );
    for (const { id } of IMAGES) {
      const detail = await getModel3dViewDetail({ ...range, ...compare, model3dId: 100 + (id as number) });
      expect(detail?.coverUrl, `3D model cover ${id}`).toBe(urlFor(id as number));
    }
  });
});

// The rule above restates the main app's; these pin the lines it restates, so a change there fails here.
describe('parity with the main app', () => {
  // Whole-path literals: scripts/ci/assert-apps-paths-filter.mjs reads them to check the apps.yml filter.
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

  it('exempt reasons', () => {
    expect(read('../../../../../../src/shared/utils/image-blocked.ts')).toContain(
      'export const OWNER_MEDIA_EXEMPT_BLOCKS: readonly string[] = [BlockedReason.AiNotVerified];\n'
    );
    expect(read('../../../../../../src/server/common/enums.ts')).toContain("AiNotVerified = 'AiNotVerified',");
  });

  it('ownerMediaAllowed, reviewedBlocks off', () => {
    const src = read('../../../../../../src/server/common/image-block-marker.ts');
    expect(src).toContain('{ reviewedBlocks = false }: { reviewedBlocks?: boolean } = {}');
    expect(src).toContain(
      '  if (image.blockedFor != null)\n    return (\n      isOwnerExemptBlock(image.blockedFor) ||\n      (reviewedBlocks &&'
    );
    expect(src).toContain('  return image.ingestion !== ImageIngestionStatus.Blocked;\n}');
  });
});
