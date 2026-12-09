import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  blocksCallbackUrl,
  ownBlocksCallbackUrls,
} from '~/server/services/blocks/internal-callback-url';

const PUBLIC = 'https://public.example';
const INTERNAL = 'http://web.internal.example:3000';

beforeEach(() => {
  vi.stubEnv('NEXTAUTH_URL', `${PUBLIC}/`);
  vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', undefined);
  vi.stubEnv('NEXT_PUBLIC_IS_PR_PREVIEW', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('blocksCallbackUrl', () => {
  it('uses the internal base when it is set', () => {
    vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', `${INTERNAL}/`);
    expect(blocksCallbackUrl('git-push')).toBe(`${INTERNAL}/api/internal/blocks/git-push`);
    expect(blocksCallbackUrl('build-callback')).toBe(
      `${INTERNAL}/api/internal/blocks/build-callback`
    );
    expect(blocksCallbackUrl('review-build-callback')).toBe(
      `${INTERNAL}/api/internal/blocks/review-build-callback`
    );
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('falls back to the public NEXTAUTH_URL when the internal base is %s', (_label, value) => {
    vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', value);
    expect(blocksCallbackUrl('build-callback')).toBe(
      `${PUBLIC}/api/internal/blocks/build-callback`
    );
  });

  it('keeps a PR preview on its own public host even when an internal base is configured', () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://pr-1.preview.example');
    vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', INTERNAL);
    vi.stubEnv('NEXT_PUBLIC_IS_PR_PREVIEW', 'true');
    expect(blocksCallbackUrl('review-build-callback')).toBe(
      'https://pr-1.preview.example/api/internal/blocks/review-build-callback'
    );
  });
});

describe('ownBlocksCallbackUrls', () => {
  it('lists the internal URL and the public one it replaces', () => {
    vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', INTERNAL);
    expect(ownBlocksCallbackUrls('git-push')).toEqual([
      `${INTERNAL}/api/internal/blocks/git-push`,
      `${PUBLIC}/api/internal/blocks/git-push`,
    ]);
  });

  it('lists only the public URL when no internal base is in effect', () => {
    expect(ownBlocksCallbackUrls('git-push')).toEqual([`${PUBLIC}/api/internal/blocks/git-push`]);
    vi.stubEnv('APP_BLOCKS_CALLBACK_BASE_URL', INTERNAL);
    vi.stubEnv('NEXT_PUBLIC_IS_PR_PREVIEW', 'true');
    expect(ownBlocksCallbackUrls('git-push')).toEqual([`${PUBLIC}/api/internal/blocks/git-push`]);
  });
});
