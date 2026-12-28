import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import {
  keyFormat,
  PERSONAL_KEY_AUTH_LABELS,
  PERSONAL_KEY_QUERY_TTL_SECONDS,
  personalKeyQueryKeys,
  routeGroup,
  UA_FAMILIES,
  uaFamily,
} from '~/server/auth/personal-key-auth-metrics';
import { readRequestBearerCredential } from '~/server/auth/request-bearer-token';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';

/**
 * apps/feed-go/testdata/personal-key-auth/cases.json holds hand-written expectations. This test holds
 * the app's classifiers to them; keytransport_test.go holds the Go service's to the same file, so the
 * two classify every request the same way, and a change on either side fails there.
 */

type Fixture = {
  flag: string;
  hll: {
    keysPrefix: string;
    usersPrefix: string;
    ttlSeconds: number;
    days: { nowMs: number; day: string }[];
  };
  webhookToken: string;
  transports: string[];
  keyFormats: string[];
  routeGroups: string[];
  uaFamilies: string[];
  credentialCases: {
    name: string;
    authorization?: string;
    url: string;
    transport: string | null;
    token: string | null;
  }[];
  keyFormatCases: { token: string | null; format: string }[];
  uaCases: { ua: string | null; family: string }[];
  routeCases: { url: string; group: string }[];
};

const fixture: Fixture = JSON.parse(
  readFileSync(join(process.cwd(), 'apps/feed-go/testdata/personal-key-auth/cases.json'), 'utf8')
);

beforeEach(() => {
  resetEnv();
  setEnv({ WEBHOOK_TOKEN: fixture.webhookToken });
});

describe('personal-key auth classification: this app and feed-go agree', () => {
  it('reads a fixture with every kind of case', () => {
    // A fixture that loaded nothing would pass every loop below.
    expect(fixture.credentialCases.length).toBe(22);
    expect(fixture.keyFormatCases.length).toBe(14);
    expect(fixture.uaCases.length).toBe(25);
    expect(fixture.routeCases.length).toBe(11);
  });

  it('uses the flag, label sets and key prefixes the fixture pins', () => {
    expect(FLIPT_FEATURE_FLAGS.PERSONAL_KEY_AUTH_METRICS).toBe(fixture.flag);
    expect([...PERSONAL_KEY_AUTH_LABELS.transport]).toEqual(fixture.transports);
    expect([...PERSONAL_KEY_AUTH_LABELS.keyFormat]).toEqual(fixture.keyFormats);
    expect([...PERSONAL_KEY_AUTH_LABELS.routeGroup]).toEqual(fixture.routeGroups);
    expect([...UA_FAMILIES]).toEqual(fixture.uaFamilies);
    expect(PERSONAL_KEY_QUERY_TTL_SECONDS).toBe(fixture.hll.ttlSeconds);
  });

  for (const c of fixture.credentialCases) {
    it(`reads the credential: ${c.name}`, () => {
      const headers = c.authorization === undefined ? {} : { authorization: c.authorization };
      expect(readRequestBearerCredential({ headers, url: c.url })).toEqual({
        transport: c.transport ?? undefined,
        token: c.token ?? undefined,
      });
    });
  }

  it('classifies key formats', () => {
    const got = fixture.keyFormatCases.map((c) => ({ token: c.token, format: keyFormat(c.token) }));
    expect(got).toEqual(fixture.keyFormatCases);
  });

  it('classifies user agents', () => {
    const got = fixture.uaCases.map((c) => ({ ua: c.ua, family: uaFamily(c.ua) }));
    expect(got).toEqual(fixture.uaCases);
  });

  it('classifies route groups', () => {
    const got = fixture.routeCases.map((c) => ({ url: c.url, group: routeGroup(c.url) }));
    expect(got).toEqual(fixture.routeCases);
  });

  it('names the daily HyperLogLog keys by UTC day', () => {
    for (const d of fixture.hll.days) {
      expect(personalKeyQueryKeys(d.nowMs)).toEqual({
        keys: `${fixture.hll.keysPrefix}:${d.day}`,
        users: `${fixture.hll.usersPrefix}:${d.day}`,
      });
    }
  });
});
