/**
 * `anon_shell_reach_total`'s decision, as a function of the request: the page pattern, the URL and
 * the headers (the Cookie header is parsed for real, nothing is mocked). That it counts once per
 * HTML document, beside `page_render_total`, is pinned through `_app` + `_document` in
 * `page-render-metric.test.ts`.
 */
import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANON_SHELL_REACH_METRIC,
  anonShellReachLabels,
  recordAnonShellReach,
} from '~/server/prom/anon-shell-reach.metrics';

const MODELS = '/models/[id]/[[...slug]]';
const IMAGES = '/images/[imageId]';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

function req(url: string, headers: Record<string, string> = {}) {
  return { url, headers: { 'user-agent': BROWSER_UA, ...headers } };
}

describe('anonShellReachLabels counts signed-out shell-route requests', () => {
  it('a signed-out first visit is returning=false', () => {
    expect(anonShellReachLabels(MODELS, req('/models/1/slug'))).toEqual({
      route: MODELS,
      returning: 'false',
      automated: 'false',
      agent: 'none',
      cookie_shell: 'false',
    });
  });

  it('a request carrying _ga is returning=true', () => {
    expect(anonShellReachLabels(IMAGES, req('/images/123', { cookie: '_ga=GA1.1.1.1' }))).toEqual({
      route: IMAGES,
      returning: 'true',
      automated: 'false',
      agent: 'none',
      cookie_shell: 'false',
    });
  });

  it('a request carrying the consent cookie is returning=true', () => {
    expect(
      anonShellReachLabels(IMAGES, req('/images/123', { cookie: 'civitai-consent=accepted' }))
    ).toEqual({
      route: IMAGES,
      returning: 'true',
      automated: 'false',
      agent: 'none',
      cookie_shell: 'false',
    });
  });

  it('a cookie the app does not write leaves returning=false', () => {
    expect(anonShellReachLabels(IMAGES, req('/images/123', { cookie: '__cf_bm=edge' }))).toEqual({
      route: IMAGES,
      returning: 'false',
      automated: 'false',
      agent: 'none',
      cookie_shell: 'false',
    });
  });

  it("cookie_shell=true when the route's shell cookie is present (and it reads as returning)", () => {
    expect(
      anonShellReachLabels(MODELS, req('/models/1/slug', { cookie: 'civ-shell-models=1' }))
    ).toEqual({
      route: MODELS,
      returning: 'true',
      automated: 'false',
      agent: 'none',
      cookie_shell: 'true',
    });
  });

  it('an automated User-Agent is automated=true', () => {
    expect(anonShellReachLabels(IMAGES, req('/images/123', { 'user-agent': BOT_UA }))).toEqual({
      route: IMAGES,
      returning: 'false',
      automated: 'true',
      agent: 'googlebot',
      cookie_shell: 'false',
    });
  });

  it('an automated User-Agent outside the family list is agent=other', () => {
    expect(
      anonShellReachLabels(IMAGES, req('/images/123', { 'user-agent': 'some-crawler/1.0' }))
    ).toEqual({
      route: IMAGES,
      returning: 'false',
      automated: 'true',
      agent: 'other',
      cookie_shell: 'false',
    });
  });
});

describe('anonShellReachLabels does not count', () => {
  it('a signed-in request (session cookie present)', () => {
    expect(
      anonShellReachLabels(
        MODELS,
        req('/models/1/slug', { cookie: '__Secure-civ-token=token; _ga=GA1.1.1.1' })
      )
    ).toBeNull();
  });

  it('a verified bot', () => {
    expect(
      anonShellReachLabels(
        IMAGES,
        req('/images/123', { 'user-agent': BOT_UA, 'x-civitai-verified-bot': 'googlebot' })
      )
    ).toBeNull();
  });

  it('a route without a shell', () => {
    expect(anonShellReachLabels('/images', req('/images'))).toBeNull();
  });

  it('a model page path the shell does not serve (bare id)', () => {
    expect(anonShellReachLabels(MODELS, req('/models/1'))).toBeNull();
  });

  it('a /_next/data request, by URL', () => {
    expect(anonShellReachLabels(IMAGES, req('/_next/data/build/images/123.json'))).toBeNull();
  });

  it('a /_next/data request, by the x-nextjs-data header', () => {
    expect(anonShellReachLabels(IMAGES, req('/images/123', { 'x-nextjs-data': '1' }))).toBeNull();
  });
});

describe('recordAnonShellReach', () => {
  const rows = async () => {
    const metric = instrumentationRegistry.getSingleMetric(ANON_SHELL_REACH_METRIC) as
      | client.Counter<string>
      | undefined;
    return metric ? (await metric.get()).values : [];
  };
  beforeEach(() => {
    (
      instrumentationRegistry.getSingleMetric(ANON_SHELL_REACH_METRIC) as client.Counter | undefined
    )?.reset();
  });

  it('increments under the decided labels, and not at all for a request that does not count', async () => {
    recordAnonShellReach(MODELS, req('/models/1/slug'));
    recordAnonShellReach(MODELS, req('/models/1/slug', { cookie: '__Secure-civ-token=token' }));
    expect(await rows()).toEqual([
      {
        value: 1,
        labels: {
          route: MODELS,
          returning: 'false',
          automated: 'false',
          agent: 'none',
          cookie_shell: 'false',
        },
      },
    ]);
  });
});
