import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ logs: [] as Record<string, unknown>[] }));

vi.mock('$app/environment', () => ({ dev: false }));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: async (data: Record<string, unknown>) => {
    h.logs.push(data);
  },
}));
vi.mock('$lib/server/db/db', () => ({
  db: {
    selectFrom: () => {
      const qb = { select: () => qb, where: () => qb, execute: async () => [] };
      return qb;
    },
  },
}));

import { TokenScope } from '@civitai/auth/token-scope';
import {
  getSessionExchangeResources,
  parseSessionExchangeResources,
} from '../session-exchange-resources';
import { getExchangeResources, parseExchangeResources } from '../exchange-resources';

const RESOURCE = 'https://civitai.test/api/mod/image/set-nsfw-level';
const entry = (over: Record<string, unknown> = {}) => ({
  resource: RESOURCE,
  scopes: ['ModerationImageRating'],
  sessionApps: ['knights'],
  maxTtl: 60,
  ...over,
});
const parse = (...entries: unknown[]) => parseSessionExchangeResources(JSON.stringify(entries));
const errorOf = (...entries: unknown[]) => {
  const parsed = parse(...entries);
  return 'error' in parsed ? parsed.error : null;
};

beforeEach(() => {
  h.logs = [];
});

describe('parseSessionExchangeResources', () => {
  it('parses the Knights entry', () => {
    expect(parse(entry())).toEqual({
      resources: [
        {
          resource: RESOURCE,
          scopes: TokenScope.ModerationImageRating,
          sessionApps: ['knights'],
          maxTtl: 60,
        },
      ],
    });
  });

  it('is empty when unset or blank', () => {
    expect(parseSessionExchangeResources(undefined)).toEqual({ resources: [] });
    expect(parseSessionExchangeResources('  ')).toEqual({ resources: [] });
  });

  it.each(['apps', 'relays', 'introspectors', 'services', 'serviceSubjects', 'narrowsBlockClaims'])(
    'refuses an entry carrying %s',
    (key) => {
      expect(errorOf(entry({ [key]: ['knights'] }))).toBe(`${RESOURCE}: ${key} is not allowed`);
    }
  );

  it('refuses an unknown key', () => {
    expect(errorOf(entry({ note: 'x' }))).toBe(`${RESOURCE}: note is not allowed`);
  });

  it('refuses an empty or missing sessionApps', () => {
    expect(errorOf(entry({ sessionApps: [] }))).toBe(
      `${RESOURCE}: sessionApps must be a non-empty list`
    );
    expect(errorOf(entry({ sessionApps: undefined }))).toBe(
      `${RESOURCE}: sessionApps must be a non-empty list`
    );
    expect(errorOf(entry({ sessionApps: ['bad/id'] }))).toBe(
      `${RESOURCE}: sessionApps has an invalid client id`
    );
  });

  it.each([undefined, 0, 61, 1.5, '60'])('refuses maxTtl %s', (maxTtl) => {
    expect(errorOf(entry({ maxTtl }))).toBe(`${RESOURCE}: maxTtl must be an integer from 1 to 60`);
  });

  it('accepts maxTtl 1 and 60', () => {
    expect(errorOf(entry({ maxTtl: 1 }))).toBeNull();
    expect(errorOf(entry({ maxTtl: 60 }))).toBeNull();
  });

  it('refuses any scope but the session-exchange ones', () => {
    expect(errorOf(entry({ scopes: ['AIServicesRead'] }))).toBe(
      `${RESOURCE}: scope AIServicesRead is not a session-exchange scope`
    );
    expect(errorOf(entry({ scopes: ['ModerationImageRating', 'UserRead'] }))).toBe(
      `${RESOURCE}: scope UserRead is not a session-exchange scope`
    );
    expect(errorOf(entry({ scopes: [] }))).toBe(`${RESOURCE}: scopes must be a non-empty list`);
  });

  it('refuses a non-https resource and a repeated one', () => {
    expect(errorOf(entry({ resource: 'http://civitai.test/x' }))).toBe(
      'resource http://civitai.test/x must be https'
    );
    expect(errorOf(entry(), entry())).toBe(`resource ${RESOURCE} is listed twice`);
  });
});

describe('the access-token registry and the session registry stay apart', () => {
  it('the access-token registry still refuses ModerationImageRating', () => {
    const parsed = parseExchangeResources(
      JSON.stringify([{ resource: RESOURCE, scopes: ['ModerationImageRating'], apps: ['knights'] }])
    );
    expect(parsed).toEqual({
      error: `${RESOURCE}: scopes may not include a session-exchange scope`,
    });
  });

  it('a bad session var empties only the session registry; the access-token registry still loads', async () => {
    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
      { resource: 'https://orchestration.test', scopes: ['AIServicesRead'], apps: ['some-app'] },
    ]);
    process.env.OAUTH_SESSION_EXCHANGE_RESOURCES = JSON.stringify([entry({ apps: ['knights'] })]);
    expect(await getSessionExchangeResources()).toEqual([]);
    expect(h.logs.map((l) => l.name)).toContain('oauth-session-exchange-resources-invalid');
    expect((await getExchangeResources()).map((r) => r.resource)).toEqual([
      'https://orchestration.test',
    ]);
  });

  it('refuses the session registry when one of its URLs is also in the access-token registry', async () => {
    process.env.OAUTH_SESSION_EXCHANGE_RESOURCES = JSON.stringify([entry()]);
    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
      { resource: 'https://orchestration.test', scopes: ['AIServicesRead'], apps: ['some-app'] },
    ]);
    expect((await getSessionExchangeResources()).map((r) => r.resource)).toEqual([RESOURCE]);

    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
      { resource: RESOURCE, scopes: ['AIServicesRead'], apps: ['some-app'] },
    ]);
    expect(await getSessionExchangeResources()).toEqual([]);
    expect(h.logs.at(-1)).toMatchObject({
      name: 'oauth-session-exchange-resources-invalid',
      message: `resource ${RESOURCE} is also in OAUTH_EXCHANGE_RESOURCES`,
    });
  });

  it('a session entry put in the access-token var is refused there, as it always was', async () => {
    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([entry()]);
    expect(await getExchangeResources()).toEqual([]);
  });
});
