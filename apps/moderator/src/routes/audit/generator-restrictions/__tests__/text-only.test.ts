import path from 'node:path';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const SOURCE_ID = 990000501;
const INPUT_IMAGE = 'https://media.test/input-one.png';
const INPUT_VIDEO = 'https://media.test/input-clip.mp4';
const UNVETTED = 'https://media.test/unvetted-field.png';
const SOURCE_KEY = 'source-media-key';
const MEDIA = [INPUT_IMAGE, INPUT_VIDEO, UNVETTED, SOURCE_KEY];

const { row } = vi.hoisted(() => ({
  row: (id: number) => ({
    id,
    userId: 7000 + id,
    username: `sample${id}`,
    userCreatedAt: new Date('2026-01-01T00:00:00Z'),
    type: 'generation',
    status: 'Pending',
    createdAt: new Date('2026-12-01T00:00:00Z'),
    resolvedAt: null,
    resolvedMessage: null,
    resolvedReason: null,
    internalNotes: null,
    userMessage: 'a sample message',
    userMessageAt: new Date('2026-12-02T00:00:00Z'),
    triggers: [
      {
        prompt: 'a red lighthouse at dusk',
        negativePrompt: 'blurry sky',
        category: 'sample-category',
        matchedWord: 'lighthouse',
        matchedField: 'prompt',
        origin: { remix: { imageId: 990000501, verified: true, promptMatch: 'edited' } },
        inputImages: ['https://media.test/input-one.png'],
        inputVideo: 'https://media.test/input-clip.mp4',
        previewUrl: 'https://media.test/unvetted-field.png',
      },
    ],
  }),
}));

vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../../test/capture-sql');
  const db = capturingDb([], (sql, params) => {
    if (/count\(/i.test(sql)) return [{ count: '120' }];
    if (sql.includes('"ur"."triggers"')) return [row(params.includes(99) ? 99 : 1)];
    if (sql.includes('as "withheld"')) return [{ id: 990000501, withheld: false }];
    if (sql.includes('"i"."url"'))
      return [
        {
          id: 990000501,
          url: 'source-media-key',
          type: 'image',
          nsfwLevel: 1,
          prompt: 'a blue lighthouse',
        },
      ];
    return [];
  });
  return { dbRead: db, dbWrite: db };
});
vi.mock('$app/server', () => ({ getRequestEvent: () => ({ locals: {} }) }));

const { load } = await import('../+page.server');

const APP = path.resolve(import.meta.dirname, '../../../../..');
const PAGE = '/src/routes/audit/generator-restrictions/+page.svelte';
const APP_MODULES: Record<string, string> = {
  '$app/state': 'export const page = { url: new URL("https://mod.test/"), state: {} };',
  '$env/dynamic/public': 'export const env = {};',
  '$app/environment': 'export const browser = false;',
  '$app/forms': 'export const enhance = () => {}; export const deserialize = JSON.parse;',
  '$app/navigation':
    'const no = () => {}; export { no as afterNavigate, no as beforeNavigate, no as goto, no as invalidateAll, no as replaceState };',
};

const iconFile = (name: string) =>
  name
    .replace(/^Icon/, '')
    .replace(/(?<!^)([A-Z]|\d+)/g, '-$1')
    .toLowerCase();

// The real component tree rather than stubs: a stubbed child could draw media unseen.
let vite: ViteDevServer;
let Page: unknown;
let state: { page: { url: URL } };
let render: (component: unknown, options: object) => { body: string };
beforeAll(async () => {
  vite = await createServer({
    root: APP,
    configFile: false,
    envFile: false,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { $lib: path.join(APP, 'src/lib') } },
    ssr: { noExternal: [/^@civitai\//] },
    plugins: [
      svelte({ configFile: false, preprocess: vitePreprocess() }),
      {
        name: 'app-modules',
        enforce: 'pre',
        resolveId: (id) => (id in APP_MODULES ? `\0${id}` : undefined),
        load: (id) => APP_MODULES[id.slice(1)],
        // The package's index would compile all of its ~6,000 icons.
        transform: (code) =>
          code.replace(/import \{([^}]+)\} from '@tabler\/icons-svelte';/g, (_, names: string) =>
            names
              .split(',')
              .map((name) => name.trim())
              .filter(Boolean)
              .map((name) => `import ${name} from '@tabler/icons-svelte/icons/${iconFile(name)}';`)
              .join(' ')
          ),
      },
    ],
  });
  Page = (await vite.ssrLoadModule(PAGE)).default;
  state = (await vite.ssrLoadModule('$app/state')) as typeof state;
  ({ render } = (await vite.ssrLoadModule('svelte/server')) as { render: typeof render });
}, 120_000);
afterAll(() => vite?.close());

async function open(query: string) {
  const url = new URL(`https://mod.test/audit/generator-restrictions${query}`);
  const data = (await (load as unknown as (e: object) => Promise<object>)({
    url,
    locals: { user: { id: 7 } },
  })) as Record<string, unknown>;
  state.page.url = url;
  const html = render(Page, {
    props: {
      data: {
        ...data,
        civitaiUrl: 'https://site.test',
        grants: { 'audit.ban.execute': true, 'user.generations.view': true },
      },
      form: null,
    },
  }).body;
  return { sent: JSON.stringify(data), html };
}

const MEDIA_ELEMENT = /<(img|video|source|picture|iframe)\b/i;
const hrefs = (html: string) =>
  [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href.replaceAll('&amp;', '&'));

describe('generator restrictions, text only', () => {
  it('sends and draws media without the switch', async () => {
    const { sent, html } = await open('');
    for (const url of MEDIA) expect(sent).toContain(url);
    expect(html).toMatch(/<img\b/);
    expect(html).toMatch(/<video\b/);
    expect(html).toContain(INPUT_IMAGE);
    expect(html).toContain(INPUT_VIDEO);
    expect(html).toContain(SOURCE_KEY);
    expect(html).toContain(`/images/${SOURCE_ID}`);
    expect(html).toContain('Previous generations');
  });

  // 99 is not on the page of results, so it arrives as the separately loaded `pinned` row.
  it.each(['?text=1', '?text=true', '?text=1&selected=99'])(
    'sends and draws no media with %s, and keeps the text and the decision',
    async (query) => {
      const { sent, html } = await open(query);
      for (const url of MEDIA) {
        expect(sent).not.toContain(url);
        expect(html).not.toContain(url);
      }
      expect(html).not.toMatch(MEDIA_ELEMENT);
      expect(html).not.toContain(`/images/${SOURCE_ID}`);
      expect(html).not.toContain('Previous generations');

      if (query.includes('99')) expect(html).toContain('sample99');
      const text = html.replace(/<[^>]*>/g, '');
      expect(text).toContain('a red lighthouse at dusk');
      expect(text).toContain('blurry sky');
      expect(text).toContain('a sample message');
      expect(text).toMatch(/"lighthouse"\s*in prompt/i);
      expect(html).toContain('action="?/resolve&amp;text=1"');
      for (const verdict of ['Uphold', 'Overturn', 'Ban user']) expect(text).toContain(verdict);
    }
  );

  it('keeps the switch on every link within the page except the one that turns it off', async () => {
    const own = (html: string) =>
      hrefs(html).filter((href) => href.startsWith('/audit/generator-restrictions'));
    const on = own((await open('?text=1&page=2&selected=1')).html);
    expect(on.some((href) => href.includes('page=3'))).toBe(true);
    expect(on.some((href) => href.includes('selected=1'))).toBe(true);
    const off = on.filter((href) => !new URL(href, 'https://mod.test').searchParams.has('text'));
    expect(off).toEqual(['/audit/generator-restrictions?page=2&selected=1']);

    const fromMedia = own((await open('?selected=1')).html);
    expect(fromMedia).toContain('/audit/generator-restrictions?selected=1&text=1');
  });
});
