import { describe, expect, it } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import {
  containsPrivateMediaUrl,
  mayOrderNearPrivateMediaUrl,
  redactPrivateMediaUrls,
  valueContainsPrivateMediaUrl,
} from '../shared-private-media-urls';

describe('containsPrivateMediaUrl', () => {
  it.each([
    [
      'consumer blob',
      'https://orchestration.civitai.com/v2/consumer/blobs/AbC123.jpeg?sig=x&exp=y',
    ],
    ['region proxy host', 'https://orchestration-proxy.civitai.com/x'],
    ['second orchestrator host', 'https://orchestration-new.civitai.com/x'],
    [
      'job asset',
      'https://orchestration-new.civitai.com/v1/consumer/jobs/0f8fad5b-d9cb-469f-a165-70867728950e/assets/out.png',
    ],
    ['bare host inside prose', 'look: orchestration.civitai.com/whatever'],
    ['blob path without a known host', 'https://cdn.example.net/v2/consumer/blobs/abc123'],
    ['upper case', 'HTTPS://ORCHESTRATION.CIVITAI.COM/V2/CONSUMER/BLOBS/ABC'],
    [
      'double percent-encoded',
      encodeURIComponent(encodeURIComponent('https://orchestration.civitai.com/x')),
    ],
    [
      'encoded host beside a stray percent',
      '100% done https://orchestration.civitai%2Ecom/v2/consumer/%62lobs/abc',
    ],
    ['ideographic dots', 'https://orchestration\u3002civitai\u3002com/x'],
    ['full-width letters', 'https://\uff4frchestration.civitai.com/x'],
    ['dot segments in the path', 'https://cdn.example.net/v2/consumer/x/../blobs/abc'],
    ['split by a tab', 'https://orches\ttration.civitai.com/x'],
    ['split by a newline', 'https://orchestration.civitai\n.com/x'],
    ['split by a percent-encoded newline', 'https://orchestration.civitai%0A.com/x'],
    ['split by a carriage return', 'https://orchestration.civi\rtai.com/x'],
    ['split by an invisible character', 'https://orches​tration.civitai.com/v2/consumer/blobs/abc'],
  ])('matches a %s', (_label, text) => {
    expect(containsPrivateMediaUrl(text)).toBe(true);
  });

  it.each([
    ['public image cdn', 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/abc/width=450/1.jpeg'],
    ['civitai page link', 'https://civitai.com/models/12345'],
    ['the word alone', 'orchestration is hard'],
    ['a look-alike host', 'https://myorchestration.civitai.com.example.org/x'],
    ['plain text', 'a cat on a windowsill'],
    ['malformed percent escape', '100% sure %E0%A4%A'],
  ])('ignores a %s', (_label, text) => {
    expect(containsPrivateMediaUrl(text)).toBe(false);
  });

  it('matches the configured orchestrator endpoint host', () => {
    setEnv({ ORCHESTRATOR_ENDPOINT: 'https://orch.internal.example:8443' });
    expect(containsPrivateMediaUrl('https://orch.internal.example:8443/x')).toBe(true);
    setEnv({ ORCHESTRATOR_ENDPOINT: 'http://localhost:8080' });
    expect(containsPrivateMediaUrl('https://orch.internal.example:8443/x')).toBe(false);
  });

  it('never adds a bare configured host such as localhost', () => {
    setEnv({ ORCHESTRATOR_ENDPOINT: 'http://localhost' });
    expect(containsPrivateMediaUrl('see http://localhost:3000/demo')).toBe(false);
  });

  it('valueContainsPrivateMediaUrl reads strings and keys as stored, at any size', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `item ${i}`);
    expect(
      valueContainsPrivateMediaUrl({ big, deep: { x: 'https://orchestration.civitai\n.com/x' } })
    ).toBe(true);
    expect(valueContainsPrivateMediaUrl({ big, ['orchestration\t.civitai.com']: 1 })).toBe(true);
    expect(valueContainsPrivateMediaUrl({ big, img: 'https://image.civitai.com/a/b.jpeg' })).toBe(
      false
    );
  });

  it('valueContainsPrivateMediaUrl handles a very long array without throwing', () => {
    const long = Array.from({ length: 200_000 }, () => 0);
    expect(valueContainsPrivateMediaUrl({ long })).toBe(false);
  });
});

describe('redactPrivateMediaUrls', () => {
  const BLOB = 'https://orchestration.civitai.com/v2/consumer/blobs/AbC123.jpeg';

  it('returns the input itself when nothing matches', () => {
    const value = { a: ['x', { b: 'https://image.civitai.com/a/b.jpeg' }] };
    const out = redactPrivateMediaUrls(value);
    expect(out).toEqual({ value, redacted: false });
    expect(out.value).toBe(value);
  });

  it('a `__proto__` key beside a dropped one stays an own data property', () => {
    const value = JSON.parse(`{"__proto__": {"x": 1}, "${BLOB}": 1}`);
    const out = redactPrivateMediaUrls(value).value as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['__proto__']);
  });
});

describe('mayOrderNearPrivateMediaUrl', () => {
  it.each([
    ['a whole link', 'https://orchestration.civitai.com/v2/consumer/blobs/abc'],
    ['the host without punctuation', 'orchestrationcivitaicomv2'],
    ['a cut-off job-asset path', '/v1/consumer/jobs/0a1b2c3d-'],
    ['a blob path cut inside its id, encoded twice', '%252Fv2%252Fconsumer%252Fblobs%252Fab'],
  ])('flags %s', (_l, text) => {
    expect(mayOrderNearPrivateMediaUrl(text)).toBe(true);
  });

  it.each([
    ['plain text', 'a quiet harbor at dusk'],
    ['a public image link', 'https://image.civitai.com/a/b.jpeg'],
    ['an ordinary item name', 'item-0042'],
  ])('passes %s', (_l, text) => {
    expect(mayOrderNearPrivateMediaUrl(text)).toBe(false);
  });
});

describe('mayOrderNearPrivateMediaUrl with a configured orchestrator host', () => {
  it('flags that host spelled without punctuation', () => {
    setEnv({ ORCHESTRATOR_ENDPOINT: 'https://jobs.example-orch.net' });
    try {
      expect(mayOrderNearPrivateMediaUrl('jobsexampleorchnetv2')).toBe(true);
    } finally {
      setEnv({ ORCHESTRATOR_ENDPOINT: undefined });
    }
  });
});
