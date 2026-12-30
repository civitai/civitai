import { describe, expect, it } from 'vitest';
import { isSitePage } from '~/components/Assistant/site-pages';

const pages = [
  '/',
  '/_app',
  '/404',
  '/api/[...path]',
  '/generate',
  '/models/[id]/[[...slug]]',
  '/user/[username]',
  '/user/[username]/images',
  '/user/account/[[...section]]',
];

describe('isSitePage', () => {
  it('accepts pages the router knows, with their params and queries', () => {
    expect(isSitePage('/generate', pages)).toBe(true);
    expect(isSitePage('/user/lrojas94', pages)).toBe(true);
    expect(isSitePage('/user/lrojas94/images?sort=new', pages)).toBe(true);
    expect(isSitePage('/user/account', pages)).toBe(true);
    expect(isSitePage('/models/123/some-model', pages)).toBe(true);
    expect(isSitePage('/', pages)).toBe(true);
  });

  it('refuses a guessed path, and the internals', () => {
    expect(isSitePage('/user', pages)).toBe(false);
    expect(isSitePage('/user/lrojas94/nowhere', pages)).toBe(false);
    expect(isSitePage('/api/trpc', pages)).toBe(false);
    expect(isSitePage('/404', pages)).toBe(false);
  });

  it('cannot tell without the page list', () => {
    expect(isSitePage('/anything', undefined)).toBeNull();
  });
});
