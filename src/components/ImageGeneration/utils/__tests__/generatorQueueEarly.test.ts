// @vitest-environment happy-dom
import superjson from 'superjson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultGeneratorQueueInput } from '~/components/ImageGeneration/utils/generatedImagesQueryInput';
import {
  GENERATION_FILTERS_STORAGE_KEY,
  GENERATOR_QUEUE_EARLY_GLOBAL,
  generatorQueueEarlyHeadScript,
  generatorQueueEarlyScript,
  generatorQueueEarlyUrl,
} from '~/components/ImageGeneration/utils/generatorQueueEarly';
import { getInitialLocalStorageValues } from '~/providers/FiltersProvider';
import { isCanonicalTrpcGetUrl } from '~/server/middleware.trpc';

/**
 * The document script copies two things it cannot import into the document's bundle: the tRPC
 * client's GET encoding, and FiltersProvider's storage key for the generation filters. Each is
 * pinned here against the code that owns it.
 */
describe('/generate early queue request', () => {
  beforeEach(() => localStorage.clear());

  // The edge cache keys on the URL byte for byte and caches only the client's exact form
  // (`isCanonicalTrpcGetUrl`), so the early URL must be that form for the input it carries.
  it("sends the exact URL the server takes as the tRPC client's own", () => {
    const url = generatorQueueEarlyUrl(defaultGeneratorQueueInput());
    const query = new URL(url, 'https://civitai.com').searchParams.get('input');
    const input = superjson.deserialize(JSON.parse(query ?? 'null'));
    expect(input).toMatchObject({ direction: 'forward', authed: true });
    expect(isCanonicalTrpcGetUrl(url, input)).toBe(true);
  });

  // The script reads the filters under this key; FiltersProvider stores them under its own.
  it('reads the generation filters under the key FiltersProvider stores them under', () => {
    localStorage.setItem(GENERATION_FILTERS_STORAGE_KEY, JSON.stringify({ sort: 'Oldest' }));
    expect(getInitialLocalStorageValues({ isRed: false }).generation.sort).toBe('Oldest');
  });

  // `_document` renders what this returns for the page's props; /generate's getServerSideProps
  // sets `generatorQueueEarly: true` (generate-signed-out.test.ts).
  it('gives the document the script only for page props asking for it', () => {
    expect(generatorQueueEarlyHeadScript({ generatorQueueEarly: true })).toBe(
      generatorQueueEarlyScript()
    );
    expect(generatorQueueEarlyHeadScript({ generatorQueueEarly: false })).toBeNull();
    expect(generatorQueueEarlyHeadScript({})).toBeNull();
    expect(generatorQueueEarlyHeadScript(undefined)).toBeNull();
  });
});

/**
 * The script as it was before `generatorQueueImagePreload`, byte for byte (the test environment has
 * no `process.env.version`, so `x-client-version` is absent). With the flag off the document must
 * render exactly this.
 */
const SCRIPT_WITHOUT_PRELOAD = String.raw`(function(){try{var s=localStorage.getItem("generation-filters");if(s){var f=JSON.parse(s);if(!f||typeof f!=="object")return;for(var k in f){var v=f[k];if(v==null)continue;if(k==="sort"&&v==="Newest")continue;return}}var o={"credentials":"same-origin","headers":{"x-client":"web","x-page-route":"/generate"}};o.headers["x-client-date"]=String(Date.now());window["__civGeneratorQueue"]={key:"[[\"ascending\",false],[\"excludeAppWorkflows\",true],[\"tags\",[\"gen\"]]]",response:fetch("/api/trpc/orchestrator.queryGeneratedImages?input=%7B%22json%22%3A%7B%22excludeAppWorkflows%22%3Atrue%2C%22ascending%22%3Afalse%2C%22tags%22%3A%5B%22gen%22%5D%2C%22direction%22%3A%22forward%22%2C%22authed%22%3Atrue%7D%7D",o).then(function(r){return r.ok?r.json():null}).catch(function(){return null})}}catch(e){}})()`;

describe('/generate early queue request: top card image preload (generatorQueueImagePreload)', () => {
  const preloads = () =>
    Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"]')).map(
      (link) => ({
        href: link.getAttribute('href'),
        as: link.getAttribute('as'),
        fetchpriority: link.getAttribute('fetchpriority'),
      })
    );
  const hrefs = () => preloads().map((link) => link.href);

  const image = (id: string, extra: Record<string, unknown> = {}) => ({
    type: 'image',
    id,
    url: `https://img.test/${id}/original.png`,
    previewUrl: `https://img.test/${id}/preview.webp`,
    available: true,
    nsfwLevel: 'pg',
    width: 512,
    height: 512,
    aspect: 1,
    ...extra,
  });
  const workflow = (id: string, steps: unknown[], extra: Record<string, unknown> = {}) => ({
    id,
    status: 'succeeded',
    createdAt: new Date('2026-12-01T00:00:00Z'),
    tags: ['gen'],
    transactions: [],
    allowMatureContent: true,
    metadata: { params: { prompt: id } },
    steps,
    ...extra,
  });
  const step = (output: unknown[], metadata: Record<string, unknown> = {}) => ({
    $type: 'textToImage',
    name: '$0',
    status: 'succeeded',
    metadata,
    output,
  });
  const pageOf = (...items: unknown[]) => ({ items, nextCursor: undefined });

  /** Answers the script's request the way the server does: `{ result: { data } }`, superjson. */
  const answerWith = (status: number, body: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
    );
  const trpcBody = (data: unknown) => ({ result: { data: superjson.serialize(data) } });

  /** Runs the document's script for these page props and waits for its response chain to settle. */
  const runScript = async (props: Record<string, unknown>) => {
    const script = generatorQueueEarlyHeadScript({ generatorQueueEarly: true, ...props });
    new Function(script ?? '')();
    return window[GENERATOR_QUEUE_EARLY_GLOBAL]?.response;
  };

  beforeEach(() => {
    localStorage.clear();
    document.head.querySelectorAll('link[rel="preload"]').forEach((link) => link.remove());
    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
  });

  it('flag off: the document script is byte-identical to the one before the preload', () => {
    expect(generatorQueueEarlyScript()).toBe(SCRIPT_WITHOUT_PRELOAD);
    expect(generatorQueueEarlyHeadScript({ generatorQueueEarly: true })).toBe(
      SCRIPT_WITHOUT_PRELOAD
    );
    expect(
      generatorQueueEarlyHeadScript({
        generatorQueueEarly: true,
        generatorQueueImagePreload: false,
      })
    ).toBe(SCRIPT_WITHOUT_PRELOAD);
    // The preload alone never starts the early request.
    expect(generatorQueueEarlyHeadScript({ generatorQueueImagePreload: true })).toBeNull();
  });

  it('flag off: a page that would preload images preloads none', async () => {
    answerWith(200, trpcBody(pageOf(workflow('wf-top', [step([image('a')])]))));
    await runScript({});
    expect(preloads()).toEqual([]);
  });

  it("flag on: preloads the top card's shown images, in order, at most four, the first at high priority", async () => {
    const body = trpcBody(
      pageOf(
        workflow('wf-top', [
          step(
            [
              image('a'),
              // No preview: the card shows `url`.
              image('b', { previewUrl: null, nsfwLevel: 'PG13' }),
              image('script', { previewUrl: 'javascript:alert(1)' }),
              image('data', { previewUrl: 'data:image/png;base64,AAAA' }),
              image('key', { previewUrl: 'abc-123/preview.webp' }),
              image('upper', { previewUrl: 'HTTPS://img.test/upper.webp' }),
              { ...image('video'), type: 'video', url: 'https://img.test/video.mp4' },
              image('mature', { nsfwLevel: 'r' }),
              image('unrated', { nsfwLevel: undefined }),
              image('na', { nsfwLevel: 'na' }),
              image('blocked', { blockedReason: 'canUpgrade' }),
              image('withheld', { blockedReason: 'MatureContent' }),
              image('processing', { available: false }),
              image('hidden'),
              image('legacy-hidden'),
              // An empty preview is what the card shows (`previewUrl ?? url`): nothing to preload.
              image('empty', { previewUrl: '' }),
              image('c', { blockedReason: 'none' }),
            ],
            {
              output: { hidden: { hidden: true } },
              images: { 'legacy-hidden': { hidden: true } },
            }
          ),
          step([image('d'), image('e')], {}),
        ]),
        workflow('wf-next', [step([image('next')])])
      )
    );
    answerWith(200, body);
    const response = await runScript({ generatorQueueImagePreload: true });

    expect(preloads()).toEqual([
      { href: 'https://img.test/a/preview.webp', as: 'image', fetchpriority: 'high' },
      { href: 'https://img.test/b/original.png', as: 'image', fetchpriority: null },
      { href: 'https://img.test/c/preview.webp', as: 'image', fetchpriority: null },
      { href: 'https://img.test/d/preview.webp', as: 'image', fetchpriority: null },
    ]);
    // The page adopts the body the preload read, unchanged.
    expect(response).toEqual(body);
  });

  it('flag on: accepts an http URL and skips a suppressed step', async () => {
    answerWith(
      200,
      trpcBody(
        pageOf(
          workflow('wf-top', [
            step([image('preprocess')], { suppressOutput: true }),
            step([image('plain', { previewUrl: 'http://img.test/plain.webp' })]),
          ])
        )
      )
    );
    await runScript({ generatorQueueImagePreload: true });
    expect(hrefs()).toEqual(['http://img.test/plain.webp']);
  });

  it('flag on: a PG-13 image under a PG cap, and a 3D workflow, preload nothing', async () => {
    answerWith(
      200,
      trpcBody(
        pageOf(workflow('wf-top', [step([image('a', { nsfwLevel: 'pg13' })])], { nsfwCap: 'pg' }))
      )
    );
    await runScript({ generatorQueueImagePreload: true });
    expect(hrefs()).toEqual([]);

    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
    vi.restoreAllMocks();
    answerWith(
      200,
      trpcBody(pageOf(workflow('wf-top', [step([image('a')]), { ...step([]), $type: 'polyGen' }])))
    );
    await runScript({ generatorQueueImagePreload: true });
    expect(hrefs()).toEqual([]);
  });

  it('flag on: a non-2xx answer or a failed request preloads nothing and resolves to null', async () => {
    answerWith(500, trpcBody(pageOf(workflow('wf-top', [step([image('a')])]))));
    await expect(runScript({ generatorQueueImagePreload: true })).resolves.toBeNull();
    expect(preloads()).toEqual([]);

    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'));
    await expect(runScript({ generatorQueueImagePreload: true })).resolves.toBeNull();
    expect(preloads()).toEqual([]);
  });

  it('flag on: an answer of another shape preloads nothing and is handed on unchanged', async () => {
    for (const body of [
      { result: { data: '[{"items":1}]' } }, // devalue: a string, no `json`
      { result: { data: { json: { items: 'nope' } } } },
      { result: { data: { json: { items: [{ steps: [null, { output: [null, 7] }] }] } } } },
      { result: { data: { json: { items: [] } } } },
      { notTrpc: true },
    ]) {
      delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
      vi.restoreAllMocks();
      answerWith(200, body);
      await expect(runScript({ generatorQueueImagePreload: true })).resolves.toEqual(body);
      expect(preloads(), JSON.stringify(body)).toEqual([]);
    }
  });
});
