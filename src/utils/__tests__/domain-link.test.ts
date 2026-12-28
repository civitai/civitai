import { describe, expect, it } from 'vitest';
import { getDomainLinkLabel, sortDomainLinks } from '~/utils/domain-link';

describe('domain-link with an unparseable stored link', () => {
  it('sortDomainLinks keeps the bad link, unclassified and last', () => {
    expect(sortDomainLinks([{ url: 'not a url' }, { url: 'https://x.com/a' }])).toEqual([
      { url: 'https://x.com/a', domain: 'x' },
      { url: 'not a url', domain: undefined },
    ]);
  });

  it('getDomainLinkLabel falls back to the generic label', () => {
    expect(getDomainLinkLabel({ url: 'not a url' })).toBe('External profile link');
  });
});
