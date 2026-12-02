import { describe, expect, it } from 'vitest';
import { GOOGLE_CMP_ID } from '~/components/Ads/google-cmp';
import {
  privacyLawApplies,
  shouldShowPrivacyUi,
  type PrivacySignals,
} from '~/components/Consent/privacy-ui';

const OTHER_CMP_ID = 9;
const none: PrivacySignals = {
  cmpId: GOOGLE_CMP_ID,
  gdprApplies: false,
  uspString: '1---',
  gppSections: [-1],
};

describe('privacyLawApplies', () => {
  it('is false when every signal says no law applies', () => {
    expect(privacyLawApplies(none)).toBe(false);
  });

  it('is true under GDPR', () => {
    expect(privacyLawApplies({ ...none, gdprApplies: true })).toBe(true);
  });

  it('is true when the US Privacy string records a notice (CCPA)', () => {
    expect(privacyLawApplies({ ...none, uspString: '1YNN' })).toBe(true);
  });

  it('is true when GPP reports an applicable section', () => {
    expect(privacyLawApplies({ ...none, gppSections: [8] })).toBe(true);
  });

  it('treats GPP section 0 as none', () => {
    expect(privacyLawApplies({ ...none, gppSections: [0] })).toBe(false);
  });

  it('is false when the CMP gave no signals at all', () => {
    expect(
      privacyLawApplies({ cmpId: null, gdprApplies: null, uspString: null, gppSections: null })
    ).toBe(false);
  });
});

describe('shouldShowPrivacyUi', () => {
  it('shows when the Google CMP is active and a law applies', () => {
    expect(shouldShowPrivacyUi({ ...none, gdprApplies: true })).toBe(true);
  });

  it('hides when the Google CMP is active but no law applies', () => {
    expect(shouldShowPrivacyUi(none)).toBe(false);
  });

  it('hides while another CMP is active, even where a law applies', () => {
    expect(shouldShowPrivacyUi({ ...none, cmpId: OTHER_CMP_ID, uspString: '1YNN' })).toBe(false);
  });
});
