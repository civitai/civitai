import { describe, expect, it } from 'vitest';
import {
  generationDisputeOverturnedMessage,
  generationDisputeUpheldMessage,
} from '~/server/notifications/generation-dispute.notifications';

/** What a user is told when a moderator rules on their generation dispute. */
describe('a generation dispute outcome', () => {
  it('says what was released, what stays hidden under the Buzz rule, the refund and the reason', () => {
    expect(
      generationDisputeOverturnedMessage({
        released: 1,
        staysHidden: ['R'],
        refunded: { green: 120, blue: 0 },
        reasonLabel: 'Rated too high',
      })
    ).toBe(
      'Your dispute was overturned. 1 output was re-rated and released. 1 output rated R stays hidden, above what the Buzz it was paid with allows on this site. 120 green Buzz was refunded. Reason: Rated too high.'
    );
  });

  it('says why nothing was refunded, and reads without any details at all', () => {
    expect(generationDisputeOverturnedMessage({ refundNote: 'It was paid from a fund' })).toBe(
      'Your dispute was overturned. No Buzz was refunded: It was paid from a fund.'
    );
    expect(generationDisputeUpheldMessage({})).toBe(
      'Your dispute was reviewed and the block stands.'
    );
    expect(
      generationDisputeUpheldMessage({ reasonLabel: 'Correctly rated', message: 'It is X' })
    ).toBe('Your dispute was reviewed and the block stands. Reason: Correctly rated. It is X.');
  });
});
