import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The orchestrator's workflow shape is `$type`-dependent and it adds step types without asking us, so
 * everything this module does is defensive reading. These cases pin the readings against fixtures
 * taken from real `/v1/manager/workflows` responses (2026-08-21) — a `$type` the parser has never seen
 * must cost nothing, and an output the orchestrator will not serve must be KEPT, with its reason and
 * without its url, rather than rendered as a broken tile.
 */

process.env.ORCHESTRATOR_ENDPOINT = 'https://orchestrator.example';
process.env.ORCHESTRATOR_ACCESS_TOKEN = 'test-token';

const logToAxiom = vi.fn(async (_data: Record<string, unknown>) => undefined);
vi.mock('../axiom', () => ({ logToAxiom }));

const {
  getUserGeneratedWorkflows,
  MAX_RESOURCES_PER_WORKFLOW,
  MAX_SETTINGS_PER_WORKFLOW,
  NSFW_CAPPED_REASON,
  MATURE_CONTENT_REASON,
} = await import('../user-workflows.service');

const fetchMock = vi.fn();

const respond = (body: unknown, ok = true, status = 200) =>
  fetchMock.mockResolvedValue({
    ok,
    status,
    json: async () => body,
  } as Response);

beforeEach(() => {
  fetchMock.mockReset();
  logToAxiom.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** An imageGen workflow: two images, one of which the orchestrator no longer serves. */
const imageWorkflow = {
  id: '5-20260818171734275',
  createdAt: '2026-08-18T17:17:34.275Z',
  status: 'Succeeded',
  metadata: {
    params: {
      workflow: 'txt2img',
      ecosystem: 'Flux1',
      prompt: 'a lighthouse',
      negativePrompt: 'blurry',
    },
  },
  steps: [
    {
      $type: 'imageGen',
      output: {
        images: [
          {
            id: 'a.png',
            url: 'https://blobs/a.png',
            available: true,
            width: 1024,
            height: 768,
            nsfwLevel: 'pg',
          },
          // `available: false` still carries a URL, and that URL 404s.
          { id: 'b.png', url: 'https://blobs/b.png', available: false },
        ],
        errors: [],
      },
    },
  ],
};

const videoWorkflow = {
  id: '5-20260817221353172',
  createdAt: '2026-08-17T22:13:53.172Z',
  status: 'Succeeded',
  metadata: { params: { workflow: 'img2vid:ref2vid', ecosystem: 'MiniMaxH3' } },
  steps: [
    {
      $type: 'videoGen',
      output: { progress: 1, video: { id: 'c.mp4', url: 'https://blobs/c.mp4', available: true } },
    },
    // A step type this parser has never seen. It must contribute nothing and throw nothing.
    { $type: 'somethingNew', output: { widgets: [{ id: 'd', url: 'https://blobs/d' }] } },
  ],
};

/**
 * Comfy Cloud. `metadata` really is empty — the prompt lives only inside the node graph — and the step
 * declares no media type, so the only thing naming one is the blob's filename. Fixture taken from a real
 * `customComfy` response (2026-09-01).
 */
const comfyWorkflow = {
  id: '5-20260901071941000',
  createdAt: '2026-09-01T07:19:41.782Z',
  status: 'Succeeded',
  metadata: {},
  steps: [
    {
      $type: 'customComfy',
      input: {
        sessionId: 'vym-btRLKkcZN9toKPDvuw',
        workflow: { '9': { class_type: 'SaveImage' } },
      },
      output: {
        blobs: [
          {
            id: 'customcomfy-XYZ-asset-ComfyUI_00002_.png',
            url: 'https://blobs/e.png?sig=x',
            available: true,
            nsfwLevel: 'pg13',
          },
          {
            id: 'customcomfy-XYZ-asset-AnimateDiff_00001.mp4',
            url: 'https://blobs/f.mp4?sig=y',
            available: true,
          },
          { id: 'customcomfy-XYZ-asset-gone.png', url: 'https://blobs/g.png', available: false },
        ],
        // Intermediates the graph wrote on its way through. Not what the account set out to make.
        tempBlobs: [{ id: 'temp.png', url: 'https://blobs/temp.png', available: true }],
      },
    },
  ],
};

describe('getUserGeneratedWorkflows', () => {
  it('reads prompts, params and media, and keeps what cannot be served', async () => {
    respond({ items: [imageWorkflow, videoWorkflow], next: 'cursor-2' });

    const page = await getUserGeneratedWorkflows(5);

    expect(page.nextCursor).toBe('cursor-2');
    expect(page.items).toHaveLength(2);

    const [image, video] = page.items;
    expect(image.prompt).toBe('a lighthouse');
    expect(image.negativePrompt).toBe('blurry');
    expect(image.workflow).toBe('txt2img');
    expect(image.ecosystem).toBe('Flux1');
    expect(image.media.map((m) => m.id)).toEqual(['a.png']);
    expect(image.media[0]).toMatchObject({ type: 'image', width: 1024, height: 768 });
    expect(image.withheld).toStrictEqual([
      { id: 'b.png', reason: null, nsfwLevel: null, unserved: null },
    ]);

    expect(video.media).toEqual([expect.objectContaining({ id: 'c.mp4', type: 'video' })]);
    // The unknown step type contributed neither media nor a withheld output.
    expect(video.withheld).toEqual([]);
  });

  it("keeps a withheld output's blockedReason, and never its url", async () => {
    respond({
      items: [
        {
          id: '5-20260818171734276',
          metadata: { params: { workflow: 'txt2img' } },
          steps: [
            {
              $type: 'imageGen',
              output: {
                images: [
                  {
                    id: 'x.png',
                    url: 'https://blobs/x.png',
                    available: false,
                    blockedReason: 'tos',
                  },
                  // The orchestrator's own "not blocked" is no reason.
                  {
                    id: 'y.png',
                    url: 'https://blobs/y.png',
                    available: false,
                    blockedReason: 'none',
                  },
                  { id: 'z.png', blockedReason: 'siteRestricted' },
                ],
              },
            },
          ],
        },
      ],
      next: null,
    });

    const page = await getUserGeneratedWorkflows(5);

    expect(page.items[0].withheld).toStrictEqual([
      { id: 'x.png', reason: 'tos', nsfwLevel: null, unserved: null },
      { id: 'y.png', reason: null, nsfwLevel: null, unserved: null },
      { id: 'z.png', reason: 'siteRestricted', nsfwLevel: null, unserved: null },
    ]);
    expect(JSON.stringify(page)).not.toContain('https://blobs/');
  });

  it('carries no url or signed field on a withheld output', async () => {
    respond({
      items: [
        {
          id: '5-20260818171734278',
          steps: [
            {
              $type: 'imageGen',
              output: {
                images: [
                  {
                    id: 'w.png',
                    url: 'https://blobs/w.png?sig=1',
                    urlExpiresAt: '2026-11-30T00:00:00Z',
                    previewUrl: 'https://blobs/w-preview.png?sig=2',
                    previewUrlExpiresAt: '2026-11-30T00:00:00Z',
                    available: false,
                    blockedReason: 'tos',
                  },
                ],
              },
            },
          ],
        },
      ],
      next: null,
    });

    const [w] = (await getUserGeneratedWorkflows(5)).items;

    expect(Object.keys(w.withheld[0]).sort()).toEqual(['id', 'nsfwLevel', 'reason', 'unserved']);
  });

  it("drops a listed workflow that isn't the requested account's", async () => {
    // A listing scoped to the caller instead (a moderator's own token, say) must not show their
    // generations as this account's.
    respond({
      items: [
        { id: '5-20260818171734290', steps: [] },
        { id: '990000001-20260818171734291', steps: [] },
      ],
      next: null,
    });
    const page = await getUserGeneratedWorkflows(5);
    expect(page.items.map((w) => w.id)).toEqual(['5-20260818171734290']);
    // Counted, so a page that lost every row does not read as an account with none.
    expect(page.otherOwners).toBe(1);
  });

  it('points each workflow at its request view, by its encoded id', async () => {
    respond({ items: [{ id: '5-20260818171734279-ab1', steps: [] }], next: null });
    expect((await getUserGeneratedWorkflows(5)).items[0].requestUrl).toBe(
      '/generation/5-20260818171734279-ab1'
    );
  });

  it('reads the scalar params as settings, leaving out what has its own place', async () => {
    respond({
      items: [
        {
          id: '5-20260818171734281',
          metadata: {
            params: {
              prompt: 'p',
              negativePrompt: 'n',
              workflow: 'txt2img',
              ecosystem: 'Flux1',
              width: 1216,
              steps: 28,
              sampler: 'Euler',
              priority: false,
              seed: '',
              images: [{ url: 'https://blobs/source.png' }],
              long: 'x'.repeat(400),
            },
          },
          steps: [],
        },
      ],
      next: null,
    });

    const { settings } = (await getUserGeneratedWorkflows(5)).items[0];

    expect(settings.map((s) => s.key)).toEqual(['width', 'steps', 'sampler', 'priority', 'long']);
    expect(settings.find((s) => s.key === 'long')!.value).toHaveLength(301);
    expect(settings[0]).toEqual({ key: 'width', value: '1216' });
  });

  it('keeps at most MAX_SETTINGS_PER_WORKFLOW settings', async () => {
    const params = Object.fromEntries(
      Array.from({ length: MAX_SETTINGS_PER_WORKFLOW + 5 }, (_, i) => [`k${i}`, i])
    );
    respond({
      items: [{ id: '5-20260818171734282', metadata: { params }, steps: [] }],
      next: null,
    });
    expect((await getUserGeneratedWorkflows(5)).items[0].settings).toHaveLength(
      MAX_SETTINGS_PER_WORKFLOW
    );
  });

  it('totals the charges per Buzz account, refunds apart, in either enum casing', async () => {
    respond({
      items: [
        {
          id: '5-20260818171734283',
          transactions: {
            list: [
              { type: 'Debit', amount: 20, accountType: 'Blue' },
              { type: 'debit', amount: 4, accountType: 'yellow' },
              { type: 'Credit', amount: 20, accountType: 'Blue' },
              { type: 'refund?', amount: 99, accountType: 'blue' },
              { type: 'debit', amount: 'x', accountType: 'blue' },
            ],
          },
          steps: [],
        },
        { id: '5-20260818171734284', steps: [] },
      ],
      next: null,
    });

    const [charged, unknown] = (await getUserGeneratedWorkflows(5)).items;

    expect(charged.charges).toEqual([
      { accountType: 'blue', debited: 20, credited: 20 },
      { accountType: 'yellow', debited: 4, credited: 0 },
    ]);
    // No transactions on the read is not a free generation.
    expect(unknown.charges).toBeNull();
  });

  it('withholds a served output that is blocked or over the rating cap, without its url', async () => {
    respond({
      items: [
        {
          id: '5-20260818171734285',
          // The workflow's cap: outputs rated above it are served as a placeholder.
          nsfwLevel: 'PG13',
          steps: [
            {
              $type: 'imageGen',
              output: {
                images: [
                  // Within the cap, so only its blockedReason withholds it.
                  {
                    url: 'https://blobs/m.png',
                    available: true,
                    nsfwLevel: 'pg13',
                    blockedReason: 'tos',
                  },
                  { id: 'c.png', url: 'https://blobs/c.png', available: true, nsfwLevel: 'x' },
                  { id: 'k.png', url: 'https://blobs/k.png', available: true, nsfwLevel: 'pg13' },
                  {
                    id: 'n.png',
                    url: 'https://blobs/n.png',
                    available: true,
                    blockedReason: 'none',
                  },
                ],
              },
            },
          ],
        },
      ],
      next: null,
    });

    const [w] = (await getUserGeneratedWorkflows(5)).items;

    expect(w.media.map((m) => m.id)).toEqual(['k.png', 'n.png']);
    // A blob with no id must not fall back to its url as one.
    expect(w.withheld).toStrictEqual([
      { id: null, reason: 'tos', nsfwLevel: 'pg13', unserved: null },
      { id: 'c.png', reason: NSFW_CAPPED_REASON, nsfwLevel: 'x', unserved: null },
    ]);
    expect(JSON.stringify(w)).not.toMatch(/blobs\/(m|c)\.png/);
  });

  it("withholds a mature output of a request that doesn't allow mature content, which the manager read serves blurred", async () => {
    const mature = { id: 'x.png', url: 'https://blobs/x.png', available: true, nsfwLevel: 'x' };
    const safe = { id: 'p.png', url: 'https://blobs/p.png', available: true, nsfwLevel: 'pg' };
    respond({
      items: [
        {
          id: '5-20261208215807410',
          allowMatureContent: false,
          steps: [{ $type: 'imageGen', output: { images: [mature, safe] } }],
        },
        {
          id: '5-20261208215807411',
          allowMatureContent: true,
          steps: [{ $type: 'imageGen', output: { images: [mature] } }],
        },
      ],
      next: null,
    });

    const [notAllowed, allowed] = (await getUserGeneratedWorkflows(5)).items;

    expect(notAllowed.media.map((m) => m.id)).toEqual(['p.png']);
    expect(notAllowed.withheld).toStrictEqual([
      { id: 'x.png', reason: MATURE_CONTENT_REASON, nsfwLevel: 'x', unserved: null },
    ]);
    expect(JSON.stringify(notAllowed)).not.toMatch(/blobs\/x\.png/);
    expect(allowed.media.map((m) => m.id)).toEqual(['x.png']);
  });

  it('says an unserved output of a step still running is generating, in any status casing', async () => {
    const pending = { id: 'q.png', url: 'https://blobs/q.png', available: false };
    respond({
      items: [
        {
          id: '5-1',
          steps: [{ $type: 'imageGen', status: 'Processing', output: { images: [pending] } }],
        },
        {
          id: '5-2',
          steps: [{ $type: 'imageGen', status: 'failed', output: { images: [pending] } }],
        },
        {
          id: '5-3',
          steps: [{ $type: 'imageGen', status: 'succeeded', output: { images: [pending] } }],
        },
      ],
      next: null,
    });

    const items = (await getUserGeneratedWorkflows(5)).items;

    expect(items.map((w) => w.withheld[0].unserved)).toEqual(['generating', 'failed', null]);
  });

  it('keeps at most MAX_RESOURCES_PER_WORKFLOW resources per workflow', async () => {
    const resources = Array.from({ length: MAX_RESOURCES_PER_WORKFLOW + 10 }, (_, i) => ({
      id: i + 1,
    }));
    respond({
      items: [{ id: '5-20260818171734280', metadata: { resources }, steps: [] }],
      next: null,
    });

    const [w] = (await getUserGeneratedWorkflows(5)).items;

    expect(w.resources).toHaveLength(MAX_RESOURCES_PER_WORKFLOW);
  });

  it('lists the resources from workflow, params and step metadata, once each', async () => {
    respond({
      items: [
        {
          id: '5-20260818171734277',
          metadata: {
            params: {
              workflow: 'img2vid',
              resources: [{ air: 'urn:air:wan:lora:civitai:300@202', strength: 1 }],
            },
            resources: [
              { id: 101, strength: 0.8, model: { type: 'Checkpoint' } },
              // A training epoch: no ModelVersion row, only an AIR and the name it was given.
              { id: -3, air: 'urn:air:wan:lora:orchestrator:wf-1@epoch-5', name: 'my lora e5' },
            ],
          },
          steps: [{ $type: 'imageGen', metadata: { resources: [{ modelVersionId: 101 }] } }],
        },
      ],
      next: null,
    });

    const [w] = (await getUserGeneratedWorkflows(5)).items;

    expect(w.resources).toEqual([
      { versionId: 101, air: null, name: null, strength: 0.8, model: null },
      {
        versionId: null,
        air: 'urn:air:wan:lora:orchestrator:wf-1@epoch-5',
        name: 'my lora e5',
        strength: null,
        model: null,
      },
      {
        versionId: 202,
        air: 'urn:air:wan:lora:civitai:300@202',
        name: null,
        strength: 1,
        model: null,
      },
    ]);
  });

  // Changed deliberately: the default used to be the `gen` tag, which hid an account's untagged work
  // entirely (two rows shown of ~10k a day). The default now sends no tag; each row carries its origin.
  it('asks the manager endpoint for that user with no tag by default, excluding failures', async () => {
    respond({ items: [], next: null });

    await getUserGeneratedWorkflows(42, { cursor: 'abc' });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/v1/manager/workflows');
    expect(url.searchParams.get('UserId')).toBe('42');
    expect(url.searchParams.has('Tags')).toBe(false);
    expect(url.searchParams.get('ExcludeFailed')).toBe('true');
    expect(url.searchParams.get('Cursor')).toBe('abc');
  });

  it('asks for on-site generations under the `gen` tag', async () => {
    respond({ items: [], next: null });
    await getUserGeneratedWorkflows(42, { source: 'onsite' });
    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get('Tags')).toBe('gen');
  });

  it("names each row's origin from its own tags", async () => {
    respond({
      items: [
        { id: 'a', tags: ['civitai', 'gen', 'img'] },
        { id: 'b', tags: ['civitai-comfy-nodes'] },
        { id: 'c', tags: [] },
        { id: 'd' },
        { id: 'e', tags: ['civitai', 'modelVersion:1', 'training'] },
        { id: 'f', tags: ['gen', 'civitai-comfy-nodes'] },
        { id: 'g', tags: ['civitai', 'gen', 'training', 'app-block'] },
        { id: 'h', tags: ['civitai', 'modelVersion:1'] },
      ],
      next: null,
    });
    const page = await getUserGeneratedWorkflows(42);
    expect(page.items.map((w) => [w.id, w.origin, w.sourceTag])).toEqual([
      ['a', 'onsite', null],
      ['b', 'comfy', null],
      ['c', 'untagged', null],
      ['d', 'untagged', null],
      // A non-generation row names what it was rather than a bare "other source".
      ['e', 'other', 'training'],
      // The site generator's own tag wins over Comfy Cloud's when a row carries both.
      ['f', 'onsite', null],
      // App blocks also tag `gen`; their trainings must not read as site generations.
      ['g', 'appblock', null],
      ['h', 'other', null],
    ]);
  });

  it('says params are missing only for a generation that recorded none of them', async () => {
    respond({
      items: [
        { id: 'blank', tags: [] },
        { id: 'site-blank', tags: ['gen'] },
        { id: 'block-step', tags: ['gen', 'app-block'] },
        {
          id: 'block-txt2img',
          tags: ['gen', 'app-block'],
          metadata: { params: { prompt: 'x', workflow: 'txt2img' } },
        },
        { id: 'upscale', tags: ['gen'], metadata: { params: { workflow: 'img-upscale' } } },
        { id: 'comfy', tags: ['civitai-comfy-nodes'] },
        { id: 'enhance', tags: ['prompt-enhancement'] },
      ],
      next: null,
    });
    const page = await getUserGeneratedWorkflows(42);
    // An app block's own prompt is still shown; only the "no params" claim depends on origin.
    expect(page.items.find((w) => w.id === 'block-txt2img')?.prompt).toBe('x');
    expect(page.items.map((w) => [w.id, w.paramsMissing])).toEqual([
      ['blank', true],
      ['site-blank', true],
      ['block-step', false],
      ['block-txt2img', false],
      ['upscale', false],
      ['comfy', false],
      ['enhance', false],
    ]);
  });

  it('asks for Comfy Cloud under its own tag, not the on-site one', async () => {
    respond({ items: [], next: null });

    await getUserGeneratedWorkflows(42, { source: 'comfy' });

    // The whole point of the second tab: Comfy Cloud submits under the same account id, so only the tag
    // separates it — querying `gen` here returns the on-site feed and reports it as Comfy Cloud.
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('Tags')).toBe('civitai-comfy-nodes');
  });

  it('reads customComfy output, typing each blob by its filename', async () => {
    respond({ items: [comfyWorkflow], next: null });

    const [comfy] = (await getUserGeneratedWorkflows(5, { source: 'comfy' })).items;

    // The step carries no media type at all, so a `.mp4` served as an <img> is the failure this guards.
    expect(comfy.media.map((m) => m.type)).toEqual(['image', 'video']);
    expect(comfy.media[0]).toMatchObject({ nsfwLevel: 'pg13', width: null, height: null });
    // `tempBlobs` are the graph's intermediates; counting them would overstate what the account made.
    expect(comfy.media.map((m) => m.url)).not.toContain('https://blobs/temp.png');
    expect(comfy.withheld).toEqual([
      { id: 'customcomfy-XYZ-asset-gone.png', reason: null, nsfwLevel: null, unserved: null },
    ]);
    // `metadata: {}` — asserted so a future parser that invents a prompt for these is caught here.
    expect(comfy.prompt).toBeNull();
    expect(comfy.ecosystem).toBeNull();
  });

  it('clamps `take` rather than passing a caller-supplied page size through', async () => {
    respond({ items: [], next: null });

    await getUserGeneratedWorkflows(1, { take: 10_000 });

    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get('Take')).toBe('100');
  });

  it('throws on a refusal instead of returning an empty page', async () => {
    respond({}, false, 403);

    // An empty page and a refused query render identically — "no generations on record" — and only
    // one of them is true.
    await expect(getUserGeneratedWorkflows(1)).rejects.toThrow('403');
  });

  it('drops rows with no id rather than keying a list on undefined', async () => {
    respond({ items: [{ createdAt: 'x' }, imageWorkflow], next: null });

    const page = await getUserGeneratedWorkflows(5);

    expect(page.items.map((w) => w.id)).toEqual([imageWorkflow.id]);
  });
});

describe('a slow orchestrator', () => {
  /** Makes the call appear to take `ms`: Date.now jumps once the fetch is under way. */
  const takes = (ms: number, result: () => Promise<unknown>) => {
    let t = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    fetchMock.mockImplementation(async () => {
      t += ms;
      return result();
    });
  };
  afterEach(() => vi.restoreAllMocks());

  // One heavy account measured 63-70 s for this call; a 30 s cap made its history unreadable. Cloudflare
  // cuts the whole request at 100 s, and the auth hooks and proxy hop need some of that, so above ~95 s
  // its error page would arrive before our timeout message.
  it('allows a call long enough for the measured account, inside the edge limit', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    respond({ items: [] });
    await getUserGeneratedWorkflows(5);
    const ms = timeout.mock.calls[0][0];
    expect(ms).toBeGreaterThan(70_000);
    expect(ms).toBeLessThanOrEqual(95_000);
  });

  it('logs a call over 30 s with how long it took', async () => {
    takes(45_000, async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }));
    await getUserGeneratedWorkflows(5);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'user-workflows-slow', userId: 5, ms: 45_000, outcome: 'ok' })
    );
  });

  it('does not log a call that came back quickly', async () => {
    takes(2_000, async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }));
    await getUserGeneratedWorkflows(5);
    expect(logToAxiom).not.toHaveBeenCalled();
  });

  it('logs a call that ran out the clock as a timeout, and still throws', async () => {
    takes(90_000, async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    await expect(getUserGeneratedWorkflows(5)).rejects.toThrow(/timeout/);
    expect(logToAxiom).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }));
  });
});
