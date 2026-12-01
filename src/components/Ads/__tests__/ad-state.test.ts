import { describe, expect, it } from 'vitest';
import type { AdStateInput } from '~/components/Ads/ad-state';
import { resolveAdState } from '~/components/Ads/ad-state';

const com: AdStateInput = {
  outwardTrafficAllowed: true,
  browserBlocked: false,
  isMember: false,
  allowAds: false,
  adFreeRoute: false,
  consent: { required: false, allowed: true },
  useDirectAds: false,
  gated: false,
  mounted: true,
  isDev: false,
};
const red: AdStateInput = { ...com, useDirectAds: true };

const ca = (allowed: boolean) => ({ required: true, allowed });
const regionPending = { required: false, allowed: false };

describe('resolveAdState', () => {
  it.each([
    [
      '.com visitor',
      com,
      { showAds: true, consentTag: true, sparteoTag: true, directAdsProbe: false },
    ],
    [
      'before the first commit',
      { ...com, mounted: false },
      { showAds: true, consentTag: true, sparteoTag: false },
    ],
    [
      'California before consent',
      { ...com, consent: ca(false) },
      { showAds: false, consentTag: true, sparteoTag: false },
    ],
    [
      'California after consent',
      { ...com, consent: ca(true) },
      { showAds: true, consentTag: true, sparteoTag: true },
    ],
    [
      'region pending',
      { ...com, consent: regionPending },
      { showAds: false, consentTag: false, sparteoTag: false },
    ],
    [
      'gated page',
      { ...com, gated: true },
      { showAds: false, consentTag: true, sparteoTag: false, gatedPage: true },
    ],
    [
      'member who turned ads off',
      { ...com, isMember: true },
      { showAds: false, consentTag: false, sparteoTag: false },
    ],
    [
      'member who allows ads',
      { ...com, isMember: true, allowAds: true },
      { showAds: true, sparteoTag: true },
    ],
    [
      'ad-free route',
      { ...com, adFreeRoute: true },
      { showAds: false, consentTag: false, sparteoTag: false },
    ],
    [
      'blocking browser',
      { ...com, browserBlocked: true },
      { showAds: false, consentTag: false, sparteoTag: false },
    ],
    [
      'local origin',
      { ...com, outwardTrafficAllowed: false },
      { showAds: false, consentTag: false, sparteoTag: false },
    ],
    ['dev', { ...com, isDev: true }, { showAds: false, consentTag: true, sparteoTag: false }],
    [
      '.red visitor',
      red,
      { showAds: true, consentTag: false, sparteoTag: false, directAdsProbe: true },
    ],
    [
      '.red gated page',
      { ...red, gated: true },
      { showAds: true, gatedPage: false, directAdsProbe: true },
    ],
    [
      '.red member who turned ads off',
      { ...red, isMember: true },
      { showAds: false, directAdsProbe: false },
    ],
  ])('%s', (_name, input, expected) => {
    expect(resolveAdState(input)).toMatchObject(expected);
  });
});
