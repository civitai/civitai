import { describe, expect, it } from 'vitest';
import { capFeedBrowsingLevel } from '~/components/BrowsingLevel/useFeedBrowsingLevel';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

describe('capFeedBrowsingLevel', () => {
  it('caps the green domain at PG unless the viewer includes PG-13', () => {
    const browsingLevel = allBrowsingLevelsFlag;
    expect(capFeedBrowsingLevel({ browsingLevel, domainColor: 'green', includePG13: false })).toBe(
      publicBrowsingLevelsFlag
    );
    expect(capFeedBrowsingLevel({ browsingLevel, domainColor: 'green', includePG13: true })).toBe(
      browsingLevel
    );
    expect(capFeedBrowsingLevel({ browsingLevel, domainColor: 'red', includePG13: false })).toBe(
      browsingLevel
    );
  });
});
