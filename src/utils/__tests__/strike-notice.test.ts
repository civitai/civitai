import { describe, expect, it } from 'vitest';
import { getCreateStrikeNotice } from '~/utils/strike-notice';

describe('getCreateStrikeNotice', () => {
  it('says a strike was issued for a real strike', () => {
    expect(getCreateStrikeNotice({ id: 7 })).toEqual({
      issued: true,
      title: undefined,
      message: 'Strike has been issued',
    });
  });

  it('says nothing was recorded, and why, when createStrike skipped a rate-limited strike', () => {
    const notice = getCreateStrikeNotice(null);
    expect(notice.issued).toBe(false);
    expect(notice.title).toBe('No strike recorded');
    expect(notice.message).toContain('rate limited');
  });
});
