import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCallbackUrl,
  gitPushWebhookUrl,
} from '~/server/services/blocks/internal-callback-url';

const PUBLIC = 'https://public.example';
const INTERNAL = 'http://web.internal.example:3000';

beforeEach(() => {
  vi.stubEnv('NEXTAUTH_URL', `${PUBLIC}/`);
  vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', undefined);
  vi.stubEnv('NEXT_PUBLIC_IS_PR_PREVIEW', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('buildCallbackUrl', () => {
  it('uses the internal base when it is set', () => {
    vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', `${INTERNAL}/`);
    expect(buildCallbackUrl('build-callback')).toBe(
      `${INTERNAL}/api/internal/blocks/build-callback`
    );
    expect(buildCallbackUrl('review-build-callback')).toBe(
      `${INTERNAL}/api/internal/blocks/review-build-callback`
    );
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('falls back to the public NEXTAUTH_URL when the internal base is %s', (_label, value) => {
    vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', value);
    expect(buildCallbackUrl('build-callback')).toBe(`${PUBLIC}/api/internal/blocks/build-callback`);
  });

  it('keeps a PR preview on its own public host even when an internal base is configured', () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://pr-1.preview.example');
    vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', INTERNAL);
    vi.stubEnv('NEXT_PUBLIC_IS_PR_PREVIEW', 'true');
    expect(buildCallbackUrl('review-build-callback')).toBe(
      'https://pr-1.preview.example/api/internal/blocks/review-build-callback'
    );
  });
});

describe('gitPushWebhookUrl', () => {
  // Forgejo may only call public hosts, so the push webhook never follows the build-callback base.
  it('stays on the public base even when the internal build-callback base is set', () => {
    vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', INTERNAL);
    expect(gitPushWebhookUrl()).toBe(`${PUBLIC}/api/internal/blocks/git-push`);
  });
});
