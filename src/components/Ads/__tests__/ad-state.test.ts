import { describe, expect, it } from 'vitest';
import type { AdStateInput } from '~/components/Ads/ad-state';
import { getAdViewStatus, resolveAdState } from '~/components/Ads/ad-state';

const com: AdStateInput = {
  outwardTrafficAllowed: true,
  browserBlocked: false,
  isMember: false,
  allowAds: false,
  adFreeRoute: false,
  consent: { required: false, allowed: true, rejected: false },
  useDirectAds: false,
  gated: false,
  mounted: true,
};
const red: AdStateInput = { ...com, useDirectAds: true };

const ca = (allowed: boolean, rejected = false) => ({ required: true, allowed, rejected });
const regionPending = { required: false, allowed: false, rejected: false };

describe('resolveAdState', () => {
  it.each([
    [
      '.com visitor',
      com,
      {
        showAds: true,
        adTagAllowed: true,
        consentTag: true,
        sparteoTag: true,
        directAdsProbe: false,
      },
    ],
    [
      'before the first commit',
      { ...com, mounted: false },
      { showAds: true, consentTag: true, sparteoTag: false },
    ],
    [
      'California before consent',
      { ...com, consent: ca(false) },
      { showAds: true, adTagAllowed: false, consentTag: true, sparteoTag: false },
    ],
    [
      'California after rejecting consent',
      { ...com, consent: ca(false, true) },
      { showAds: true, adTagAllowed: false, consentTag: false, sparteoTag: false },
    ],
    [
      'California after consent',
      { ...com, consent: ca(true) },
      { showAds: true, consentTag: true, sparteoTag: true },
    ],
    [
      'region pending',
      { ...com, consent: regionPending },
      { showAds: false, adTagAllowed: false, consentTag: false, sparteoTag: false },
    ],
    [
      'gated page',
      { ...com, gated: true },
      { showAds: false, adTagAllowed: false, consentTag: true, sparteoTag: false, gatedPage: true },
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
      { showAds: true, adTagAllowed: false, consentTag: false, sparteoTag: false },
    ],
    [
      'local origin',
      { ...com, outwardTrafficAllowed: false },
      { showAds: true, adTagAllowed: false, consentTag: false, sparteoTag: false },
    ],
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
    [
      '.red in a blocking browser',
      { ...red, browserBlocked: true },
      { showAds: false, directAdsProbe: false },
    ],
    [
      '.red on a local origin',
      { ...red, outwardTrafficAllowed: false },
      { showAds: false, directAdsProbe: false },
    ],
    [
      '.red before consent',
      { ...red, consent: ca(false) },
      { showAds: false, directAdsProbe: false },
    ],
  ])('%s', (_name, input, expected) => {
    expect(resolveAdState(input)).toMatchObject(expected);
  });
});

describe('getAdViewStatus', () => {
  const served = { useDirectAds: false, adsEnabled: true, adsBlocked: false, adTagAllowed: true };
  it.each([
    ['tag loads', served, 'Served'],
    ['tag blocked', { ...served, adsBlocked: true }, 'Blocked'],
    ['placement but no tag (before consent)', { ...served, adTagAllowed: false }, 'Off'],
    [
      'no placement, even in a blocking browser',
      { ...served, adsEnabled: false, adsBlocked: true },
      'Off',
    ],
    ['.red', { ...served, useDirectAds: true }, 'Off'],
  ])('%s', (_name, ads, expected) => {
    expect(getAdViewStatus(ads)).toBe(expected);
  });
});
