import { describe, expect, it, vi } from 'vitest';

// The wrapper only plumbs session and flags into `resolver`; the redirect decision is the
// resolver's, so it is called directly with what it would receive for a signed-out visitor.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (config: unknown) => config,
}));

type Resolver = (args: {
  session: null;
  features: { imageGeneration: boolean };
  ctx: { req: { url: string } };
}) => Promise<unknown>;

const page = (await import('~/pages/generate/index')) as unknown as {
  getServerSideProps: { resolver: Resolver };
};

const visit = (imageGeneration: boolean) =>
  page.getServerSideProps.resolver({
    session: null,
    features: { imageGeneration },
    ctx: { req: { url: '/generate?modelVersionId=3405360&resolution=2k&thinkingMode=ultra' } },
  });

describe('/generate for a signed-out visitor', () => {
  it('renders the page, with no redirect to login', async () => {
    expect(await visit(true)).toBeUndefined();
  });

  it('is still a 404 where image generation is off', async () => {
    expect(await visit(false)).toEqual({ notFound: true });
  });
});

describe('/generate document script for the queue (generatorQueueEarly)', () => {
  const resolve = page.getServerSideProps.resolver as unknown as (args: {
    session: { user: { id: number; muted?: boolean } } | null;
    features: {
      imageGeneration: boolean;
      generatorQueueEarly?: boolean;
      generatorQueueImagePreload?: boolean;
    };
    isClient?: boolean;
    ctx: { req: { url: string } };
  }) => Promise<unknown>;
  const load = ({
    flag,
    preload,
    muted,
    isClient = false,
    signedIn = true,
  }: {
    flag?: boolean;
    preload?: boolean;
    muted?: boolean;
    isClient?: boolean;
    signedIn?: boolean;
  }) =>
    resolve({
      session: signedIn ? { user: { id: 1, muted } } : null,
      features: {
        imageGeneration: true,
        generatorQueueEarly: flag,
        generatorQueueImagePreload: preload,
      },
      isClient,
      ctx: { req: { url: '/generate' } },
    });

  it('asks the document for the script on a full load for a signed-in viewer with the flag on', async () => {
    expect(await load({ flag: true })).toEqual({ props: { generatorQueueEarly: true } });
  });

  it('flag off or missing: the props are unchanged', async () => {
    expect(await load({ flag: false })).toBeUndefined();
    expect(await load({})).toBeUndefined();
  });

  it('never for a client navigation, a signed-out visitor or a muted viewer', async () => {
    expect(await load({ flag: true, isClient: true })).toBeUndefined();
    expect(await load({ flag: true, signedIn: false })).toBeUndefined();
    expect(await load({ flag: true, muted: true })).toBeUndefined();
  });

  // `_document` hands both props to `generatorQueueEarlyHeadScript` (generatorQueueEarly.test.ts).
  it('asks for the image preload too only with generatorQueueImagePreload on', async () => {
    expect(await load({ flag: true, preload: true })).toStrictEqual({
      props: { generatorQueueEarly: true, generatorQueueImagePreload: true },
    });
    // Off or missing: exactly the props without it, no `false` member.
    expect(await load({ flag: true, preload: false })).toStrictEqual({
      props: { generatorQueueEarly: true },
    });
    expect(await load({ flag: true })).toStrictEqual({ props: { generatorQueueEarly: true } });
    // Never on its own: the preload rides the early request.
    expect(await load({ flag: false, preload: true })).toBeUndefined();
    expect(await load({ flag: true, preload: true, muted: true })).toBeUndefined();
    expect(await load({ flag: true, preload: true, isClient: true })).toBeUndefined();
  });
});
