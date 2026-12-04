import { describe, it, expect, vi } from 'vitest';

import { NsfwLevel } from '~/server/common/enums';
import {
  nsfwBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { ChallengeSource } from '~/shared/utils/prisma/enums';
import {
  deriveDomainCurrency,
  isNonSfwForGreen,
  isChallengeHiddenByDomainCurrency,
  computeNsfwEscalation,
  nsfwEscalationBits,
} from './challenge-currency';
import { dbMock } from '~/__tests__/mocks/db.mock';

describe('deriveDomainCurrency', () => {
  it('returns green on the green domain', () => {
    expect(deriveDomainCurrency(true)).toBe('green');
  });
  it('returns yellow off the green domain', () => {
    expect(deriveDomainCurrency(false)).toBe('yellow');
  });
});

describe('isNonSfwForGreen', () => {
  it('rejects green + a non-SFW level', () => {
    expect(isNonSfwForGreen('green', nsfwBrowsingLevelsFlag)).toBe(true);
  });
  it('passes green + an SFW-only level', () => {
    expect(isNonSfwForGreen('green', sfwBrowsingLevelsFlag)).toBe(false);
  });
  it('always passes yellow, even with a non-SFW level', () => {
    expect(isNonSfwForGreen('yellow', nsfwBrowsingLevelsFlag)).toBe(false);
  });
});

describe('isChallengeHiddenByDomainCurrency', () => {
  const user = ChallengeSource.User;
  it('hides a yellow user challenge on the green domain', () => {
    expect(
      isChallengeHiddenByDomainCurrency(
        { source: user, buzzType: 'yellow', createdById: 5 },
        true,
        99
      )
    ).toBe(true);
  });
  it('shows a green user challenge on the green domain', () => {
    expect(
      isChallengeHiddenByDomainCurrency(
        { source: user, buzzType: 'green', createdById: 5 },
        true,
        99
      )
    ).toBe(false);
  });
  it('hides a green user challenge off the green domain', () => {
    expect(
      isChallengeHiddenByDomainCurrency(
        { source: user, buzzType: 'green', createdById: 5 },
        false,
        99
      )
    ).toBe(true);
  });
  it('exempts the creator from the domain gate', () => {
    expect(
      isChallengeHiddenByDomainCurrency(
        { source: user, buzzType: 'yellow', createdById: 5 },
        true,
        5
      )
    ).toBe(false);
  });
  it('exempts non-user (System) challenges — yellow daily shows on the green domain', () => {
    expect(
      isChallengeHiddenByDomainCurrency(
        { source: ChallengeSource.System, buzzType: 'yellow', createdById: null },
        true,
        99
      )
    ).toBe(false);
  });
});

describe('computeNsfwEscalation', () => {
  const PG_PG13 = NsfwLevel.PG | NsfwLevel.PG13; // 3, SFW mask

  it.each([true, false])(
    'drops a Blocked bit already in the stored mask (nsfw verdict: %s)',
    (isNsfw) => {
      const r = computeNsfwEscalation({
        allowedNsfwLevel: PG_PG13 | NsfwLevel.R | NsfwLevel.Blocked,
        buzzType: 'yellow',
        source: ChallengeSource.User,
        isNsfw,
        level: NsfwLevel.X,
      });
      expect(r.allowedNsfwLevel & NsfwLevel.Blocked).toBe(0);
      expect(r.allowedNsfwLevel).toBe(
        isNsfw ? PG_PG13 | NsfwLevel.R | NsfwLevel.X : PG_PG13 | NsfwLevel.R
      );
    }
  );

  it('clean scan: nsfwLevel = derived base, no cancel', () => {
    const r = computeNsfwEscalation({
      allowedNsfwLevel: PG_PG13,
      buzzType: 'green',
      source: ChallengeSource.User,
      isNsfw: false,
    });
    expect(r.allowedNsfwLevel).toBe(PG_PG13);
    expect(r.nsfwLevel).toBe(NsfwLevel.PG13);
    expect(r.cancel).toBe(false);
  });

  it('green user challenge + nsfw: cancel, level left unchanged', () => {
    const r = computeNsfwEscalation({
      allowedNsfwLevel: PG_PG13,
      buzzType: 'green',
      source: ChallengeSource.User,
      isNsfw: true,
    });
    expect(r.cancel).toBe(true);
    expect(r.allowedNsfwLevel).toBe(PG_PG13);
    expect(r.nsfwLevel).toBe(NsfwLevel.PG13);
  });

  it('yellow user challenge + nsfw: raise to R, no cancel', () => {
    const r = computeNsfwEscalation({
      allowedNsfwLevel: PG_PG13,
      buzzType: 'yellow',
      source: ChallengeSource.User,
      isNsfw: true,
    });
    expect(r.cancel).toBe(false);
    expect(r.allowedNsfwLevel).toBe(PG_PG13 | NsfwLevel.R);
    expect(r.nsfwLevel).toBe(NsfwLevel.R);
  });

  it('non-user (System) green challenge + nsfw: raise to R, never cancel', () => {
    const r = computeNsfwEscalation({
      allowedNsfwLevel: PG_PG13,
      buzzType: 'green',
      source: ChallengeSource.System,
      isNsfw: true,
    });
    expect(r.cancel).toBe(false);
    expect(r.allowedNsfwLevel).toBe(PG_PG13 | NsfwLevel.R);
    expect(r.nsfwLevel).toBe(NsfwLevel.R);
  });

  it('yellow challenge already at R + nsfw: idempotent, stays at R (no cancel)', () => {
    const alreadyR = NsfwLevel.PG | NsfwLevel.PG13 | NsfwLevel.R; // 7
    const r = computeNsfwEscalation({
      allowedNsfwLevel: alreadyR,
      buzzType: 'yellow',
      source: ChallengeSource.User,
      isNsfw: true,
    });
    expect(r.cancel).toBe(false);
    expect(r.allowedNsfwLevel).toBe(alreadyR);
    expect(r.nsfwLevel).toBe(NsfwLevel.R);
  });

  it.each([
    [NsfwLevel.X, NsfwLevel.X, PG_PG13 | NsfwLevel.R | NsfwLevel.X],
    [NsfwLevel.XXX, NsfwLevel.XXX, PG_PG13 | NsfwLevel.R | NsfwLevel.X | NsfwLevel.XXX],
  ])(
    'yellow challenge + %s verdict: rated %s, every rung up to it allowed',
    (level, rated, allowed) => {
      const r = computeNsfwEscalation({
        allowedNsfwLevel: PG_PG13,
        buzzType: 'yellow',
        source: ChallengeSource.User,
        isNsfw: true,
        level,
      });
      expect(r.nsfwLevel).toBe(rated);
      expect(r.allowedNsfwLevel).toBe(allowed);
    }
  );

  it('never lowers a challenge already rated above the verdict', () => {
    const upToXxx = PG_PG13 | NsfwLevel.R | NsfwLevel.X | NsfwLevel.XXX;
    const r = computeNsfwEscalation({
      allowedNsfwLevel: upToXxx,
      buzzType: 'yellow',
      source: ChallengeSource.User,
      isNsfw: true,
      level: NsfwLevel.R,
    });
    expect(r.allowedNsfwLevel).toBe(upToXxx);
    expect(r.nsfwLevel).toBe(NsfwLevel.XXX);
  });
});

describe('nsfwEscalationBits', () => {
  const { R, X, XXX } = NsfwLevel;

  it.each([
    ['R', R, R],
    ['X', X, R | X],
    ['XXX', XXX, R | X | XXX],
  ])('fills every rung from R up to a %s verdict', (_, level, bits) => {
    expect(nsfwEscalationBits(level)).toBe(bits);
  });

  it('fills a Blocked verdict up to XXX rather than falling back to R', () => {
    expect(nsfwEscalationBits(NsfwLevel.Blocked)).toBe(R | X | XXX);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['below R', NsfwLevel.PG13],
    ['a composite', R | X],
    ['out of range', 64],
  ])('falls back to R for a %s level', (_, level) => {
    expect(nsfwEscalationBits(level)).toBe(R);
  });
});
