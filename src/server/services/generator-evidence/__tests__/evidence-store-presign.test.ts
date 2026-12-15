import { beforeEach, describe, expect, it } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { env } from '~/env/server';
import {
  csamEvidenceStore,
  isEvidenceStoreUrl,
} from '~/server/services/generator-evidence/evidence-store';
import { MAX_EVIDENCE_BYTES } from '~/server/services/generator-evidence/preserve-blob';

/** Signing an upload to the CSAM evidence bucket with the real SDK presigner. Every value is invented. */

beforeEach(() => {
  setEnv({
    CSAM_UPLOAD_KEY: 'test-key',
    CSAM_UPLOAD_SECRET: 'test-secret',
    CSAM_UPLOAD_REGION: 'test-region',
    CSAM_UPLOAD_ENDPOINT: 'https://evidence.example.invalid',
    CSAM_BUCKET_NAME: 'test-bucket',
  });
});

describe('csamEvidenceStore().presignPut', () => {
  const KEY = 'generator-evidence/7/job/ABCDEF.png';

  it('signs one upload on the configured store host, with its size and type signed', async () => {
    const url = new URL(await csamEvidenceStore().presignPut!(KEY, 1234, 'image/png'));

    const configured = new URL(env.CSAM_UPLOAD_ENDPOINT).hostname;
    expect([configured, `${env.CSAM_BUCKET_NAME}.${configured}`]).toContain(url.hostname);
    expect(url.protocol).toBe('https:');
    expect(url.pathname.endsWith(`/${KEY}`)).toBe(true);
    const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? [];
    expect(signed).toEqual(expect.arrayContaining(['content-length', 'content-type', 'host']));
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(5 * 60);
  });

  it('refuses to sign more than the evidence limit', async () => {
    await expect(
      csamEvidenceStore().presignPut!(KEY, MAX_EVIDENCE_BYTES + 1, 'image/png')
    ).rejects.toThrow('does not sign an upload of that size');
  });

  it('refuses to sign when the configured store is not https', async () => {
    setEnv({ CSAM_UPLOAD_ENDPOINT: 'http://evidence.example.invalid' });

    await expect(csamEvidenceStore().presignPut!(KEY, 1234, 'image/png')).rejects.toThrow(
      'not on the evidence store'
    );
  });
});

describe('isEvidenceStoreUrl', () => {
  const endpoint = 'https://evidence.example.invalid';

  it.each([
    ['https://other.example.invalid/k', false],
    ['http://evidence.example.invalid/k', false],
    ['https://evidence.example.invalid:8443/k', false],
    ['https://user:pass@evidence.example.invalid/k', false],
    ['https://evil-test-bucket.evidence.example.invalid/k', false],
    ['https://evidence.example.invalid/test-bucket/k', true],
    ['https://test-bucket.evidence.example.invalid/k', true],
  ])('%s -> %s', (url, ok) => {
    expect(isEvidenceStoreUrl(url, endpoint, 'test-bucket')).toBe(ok);
  });
});
