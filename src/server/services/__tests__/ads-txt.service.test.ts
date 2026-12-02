import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADS_TXT_MANAGER_DOMAIN,
  AdsTxtUnavailableError,
  buildAdsTxt,
  judgeAdsTxtBody,
  mergeAdsTxt,
  type AdsTxtDeps,
  type AdsTxtSource,
} from '~/server/services/ads-txt.service';

const PRIMARY: AdsTxtSource = { name: 'primary', url: 'https://a.test/ads.txt', required: true };
const PARTNER: AdsTxtSource = { name: 'partner', url: 'https://b.test/ads.txt', required: false };

const primaryBody = [
  '# Ads by a partner',
  'ownerdomain=civitai.com',
  'managerdomain=manager-a.test',
  'contact=ads@partner-a.test',
  'google.com, pub-111, DIRECT, f08c47fec0942fa0',
  'appnexus.com, 10040, RESELLER',
  'rubiconproject.com, 9999, RESELLER, 0bfd66d529a55807 # trailing comment',
].join('\n');

const partnerBody = [
  '## START actirise.com ##',
  'MANAGERDOMAIN=manager-b.test',
  'OWNERDOMAIN=civitai.com',
  'APPNEXUS.COM, 10040, reseller',
  'flashb.id, f812656a, DIRECT',
  '## END actirise.com ##',
].join('\n');

const clock = { now: new Date('2026-11-17T20:00:00Z') };
const HOUR = 60 * 60 * 1000;
const advance = (ms: number) => (clock.now = new Date(clock.now.getTime() + ms));

function fakeDeps(overrides: Partial<AdsTxtDeps> & { bodies?: Record<string, string> } = {}) {
  const store = new Map<string, Parameters<AdsTxtDeps['setLastGood']>[1]>();
  const bodies = overrides.bodies ?? { [PRIMARY.url]: primaryBody, [PARTNER.url]: partnerBody };
  const deps: AdsTxtDeps = {
    sources: [PRIMARY, PARTNER],
    fetchSource: async (url) =>
      url in bodies
        ? { status: 200, contentType: 'text/plain', body: bodies[url] }
        : { status: 500, contentType: 'text/plain', body: '' },
    getLastGood: async (name) => store.get(name),
    setLastGood: async (name, value) => void store.set(name, value),
    now: () => clock.now,
    log: vi.fn(),
    ...overrides,
  };
  return { deps, store };
}

const recordLines = (text: string) =>
  text.split('\n').filter((l) => l && !l.startsWith('#') && !l.includes('='));

describe('mergeAdsTxt', () => {
  const merged = mergeAdsTxt([
    { name: 'primary', body: primaryBody, note: 'fetched t1' },
    { name: 'partner', body: partnerBody, note: 'fetched t2' },
  ]);

  it('keeps every record from both sources, a record in both once, under the first', () => {
    expect(recordLines(merged)).toEqual([
      'google.com, pub-111, DIRECT, f08c47fec0942fa0',
      'appnexus.com, 10040, RESELLER',
      'rubiconproject.com, 9999, RESELLER, 0bfd66d529a55807',
      'flashb.id, f812656a, DIRECT',
    ]);
    const partnerSection = merged.slice(merged.indexOf('# partner'));
    expect(partnerSection).not.toMatch(/appnexus/i);
  });

  it('declares one owner domain and one global manager, whatever case the sources use', () => {
    expect(merged.match(/^OWNERDOMAIN=.*$/gim)).toEqual(['OWNERDOMAIN=civitai.com']);
    expect(merged.match(/^MANAGERDOMAIN=.*$/gim)).toEqual([
      `MANAGERDOMAIN=${ADS_TXT_MANAGER_DOMAIN}`,
    ]);
    expect(merged).toContain('\nCONTACT=ads@partner-a.test\n');
  });
});

describe('judgeAdsTxtBody', () => {
  it('rejects an HTML page served with a 200', () => {
    expect(judgeAdsTxtBody('<!DOCTYPE html><html>google.com, 1, DIRECT</html>', 'text/plain')).toBe(
      'invalid'
    );
    expect(judgeAdsTxtBody(primaryBody, 'text/html; charset=utf-8')).toBe('invalid');
  });

  it('flags a body that lost more than half of its last good records', () => {
    expect(judgeAdsTxtBody('google.com, pub-111, DIRECT', 'text/plain', 3)).toBe('shrunk');
    expect(judgeAdsTxtBody(primaryBody, 'text/plain', 3)).toBe('ok');
    // Exactly half is kept.
    expect(judgeAdsTxtBody('a.com, 1, DIRECT\nb.com, 2, DIRECT', 'text/plain', 4)).toBe('ok');
  });
});

describe('buildAdsTxt', () => {
  beforeEach(() => {
    clock.now = new Date('2026-11-17T20:00:00Z');
  });

  const shrunkPrimary = 'google.com, pub-111, DIRECT';
  const withPrimary = (deps: AdsTxtDeps, response: { status: number; body: string }) => ({
    ...deps,
    fetchSource: async (url: string) =>
      url === PRIMARY.url ? { ...response, contentType: 'text/plain' } : deps.fetchSource(url),
  });

  it('keeps serving the stored copy when a source suddenly loses most of its records', async () => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const file = await buildAdsTxt(withPrimary(deps, { status: 200, body: shrunkPrimary }));
    expect(file).toContain('appnexus.com, 10040, RESELLER');
    expect(store.get('primary')?.recordCount).toBe(3);
    expect(store.get('primary')?.body).toBe(primaryBody);
  });

  it('accepts the smaller file once it has been served for a day', async () => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const shrunk = withPrimary(deps, { status: 200, body: shrunkPrimary });
    await buildAdsTxt(shrunk);
    advance(23 * HOUR);
    expect(recordLines(await buildAdsTxt(shrunk))).toContain('appnexus.com, 10040, RESELLER');
    advance(2 * HOUR);
    const file = await buildAdsTxt(shrunk);
    expect(file).not.toContain('rubiconproject.com');
    expect(store.get('primary')?.recordCount).toBe(1);
  });

  it('restarts the day of grace when a full file comes back in between', async () => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const shrunk = withPrimary(deps, { status: 200, body: shrunkPrimary });
    expect(await buildAdsTxt(shrunk)).toContain(
      '# primary (smaller file held back since 2026-11-17T20:00:00.000Z; last good copy confirmed'
    );
    advance(3 * HOUR);
    await buildAdsTxt(deps);
    advance(22 * HOUR);
    expect(recordLines(await buildAdsTxt(shrunk))).toContain('appnexus.com, 10040, RESELLER');
    expect(store.get('primary')?.recordCount).toBe(3);
  });

  it('writes nothing over a stored copy it could not read', async () => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const blind = withPrimary(
      { ...deps, getLastGood: async () => Promise.reject(new Error('db down')) },
      { status: 200, body: shrunkPrimary }
    );
    await buildAdsTxt(blind);
    expect(store.get('primary')?.body).toBe(primaryBody);
  });

  it('serves the stored copy when a source answers a non-200 that still looks like a file', async () => {
    const { deps } = fakeDeps();
    await buildAdsTxt(deps);
    const file = await buildAdsTxt(
      withPrimary(deps, { status: 404, body: `${primaryBody}\ngoogle.com, other, DIRECT` })
    );
    expect(file).toContain('appnexus.com, 10040, RESELLER');
    expect(file).not.toContain('google.com, other, DIRECT');
  });

  it('labels a replayed section as such', async () => {
    const { deps } = fakeDeps();
    await buildAdsTxt(deps);
    const file = await buildAdsTxt(withPrimary(deps, { status: 500, body: '' }));
    expect(file).toContain(
      '# primary (upstream unavailable; last good copy confirmed 2026-11-17T20:00:00.000Z)'
    );
    expect(file).toContain('# partner (fetched ');
  });

  it('keeps a healthy, unchanged source confirmed, so its copy is never treated as abandoned', async () => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const firstFetchedAt = store.get('partner')?.fetchedAt;
    advance(7 * HOUR);
    await buildAdsTxt(deps);
    expect(store.get('partner')?.checkedAt).toBe(clock.now.toISOString());
    expect(store.get('partner')?.fetchedAt).toBe(firstFetchedAt);
    for (let day = 0; day < 8; day++) {
      advance(24 * HOUR);
      await buildAdsTxt(deps);
    }
    const partnerDown = {
      ...deps,
      fetchSource: async (url: string) =>
        url === PARTNER.url ? { status: 500, contentType: null, body: '' } : deps.fetchSource(url),
    };
    expect(await buildAdsTxt(partnerDown)).toContain('flashb.id, f812656a, DIRECT');
  });

  it('drops an optional source gone for over a week, but never the primary seller', async () => {
    const { deps } = fakeDeps();
    await buildAdsTxt(deps);
    advance(8 * 24 * HOUR);
    const allDown = {
      ...deps,
      fetchSource: async () => ({ status: 500, contentType: null, body: '' }),
    };
    const file = await buildAdsTxt(allDown);
    expect(file).not.toContain('# partner');
    expect(file).toContain('appnexus.com, 10040, RESELLER');
  });

  it('merges both sources and stores each as its last good copy', async () => {
    const { deps, store } = fakeDeps();
    const file = await buildAdsTxt(deps);
    expect(recordLines(file)).toHaveLength(4);
    expect(store.get('primary')?.recordCount).toBe(3);
    expect(store.get('partner')?.recordCount).toBe(2);
  });

  it.each([
    ['a 500', async () => ({ status: 500, contentType: 'text/plain', body: '' })],
    [
      'an HTML 200',
      async () => ({ status: 200, contentType: 'text/html', body: '<html>maintenance</html>' }),
    ],
    [
      'a timeout',
      async () => {
        throw new Error('The operation was aborted due to timeout');
      },
    ],
  ])('serves the last good copy of a source after %s', async (_label, failing) => {
    const { deps, store } = fakeDeps();
    await buildAdsTxt(deps);
    const failingDeps = {
      ...deps,
      fetchSource: (url: string) => (url === PRIMARY.url ? failing() : deps.fetchSource(url)),
    };
    const file = await buildAdsTxt(failingDeps);
    expect(file).toContain('google.com, pub-111, DIRECT');
    expect(store.get('primary')?.recordCount).toBe(3);
  });

  it('refuses to build a file without the primary seller', async () => {
    const { deps } = fakeDeps({ bodies: { [PARTNER.url]: partnerBody } });
    await expect(buildAdsTxt(deps)).rejects.toBeInstanceOf(AdsTxtUnavailableError);
  });

  it('serves the primary seller alone when the second source has never answered', async () => {
    const { deps } = fakeDeps({ bodies: { [PRIMARY.url]: primaryBody } });
    const file = await buildAdsTxt(deps);
    expect(recordLines(file)).toHaveLength(3);
    expect(file).not.toContain('# partner');
  });

  it('still serves a fresh file when the last-good store is down', async () => {
    const { deps } = fakeDeps({
      getLastGood: async () => {
        throw new Error('db down');
      },
      setLastGood: async () => {
        throw new Error('db down');
      },
    });
    expect(recordLines(await buildAdsTxt(deps))).toHaveLength(4);
  });
});
