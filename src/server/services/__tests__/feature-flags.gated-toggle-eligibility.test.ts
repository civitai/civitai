import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Eligibility for Flipt-gated TOGGLEABLE flags (`getFliptGatedEligibility` +
 * `computeUserFeatureFlagsOverlay`) — the pair that decides whether
 * `/training-studio` renders or 404s for a user who has not switched back to the
 * classic trainer.
 *
 * The regression this pins: `trainingStudioUi` is `availability: ['mod']` with a
 * fliptKey. Inside `hasFeature` a non-null Flipt eval short-circuits the static
 * role check, so once the `training-studio-ui` flag EXISTS in Flipt, a moderator
 * outside its segment evaluated to `false` — while any Flipt miss (module not
 * loaded, eval timeout → null) fell back to the static 'mod' grant. Eligibility
 * therefore FLAPPED with Flipt health, and each flap turned the already-on
 * toggle into a FeatureLayout NotFound. Mods must be eligible for 'mod' keys
 * regardless of what Flipt answers; Flipt ramps the non-mod population.
 *
 * Only the Flipt edge (`~/server/flipt/client`) is stubbed — the registry,
 * `hasFeature`, and the overlay computation all run for real.
 */

const { mockIsFliptSync } = vi.hoisted(() => ({ mockIsFliptSync: vi.fn() }));

vi.mock('~/server/flipt/client', () => ({
  isFliptSync: (...a: unknown[]) => mockIsFliptSync(...a),
  isFlipt: vi.fn(),
  getFliptVariant: vi.fn(),
  getFliptBoolean: vi.fn(),
  ensureFliptInitialized: vi.fn(async () => undefined),
  FLIPT_FEATURE_FLAGS: {},
}));

import type { SessionUser } from '~/types/session';
import {
  computeUserFeatureFlagsOverlay,
  getFeatureFlagsAsync,
  getFliptGatedEligibility,
  type FeatureAccess,
} from '~/server/services/feature-flags.service';

const moderator = { id: 101, isModerator: true, tier: 'free' } as SessionUser;
const regularUser = { id: 202, isModerator: false, tier: 'free' } as SessionUser;

beforeAll(async () => {
  // Force the service's lazy `_fliptModule` to resolve to the mock above, so
  // `hasFeature` takes the Flipt-authoritative branch instead of the
  // "module not loaded" static fallback.
  mockIsFliptSync.mockReturnValue(null);
  await getFeatureFlagsAsync({ user: moderator });
});

beforeEach(() => {
  mockIsFliptSync.mockReset();
});

const fliptAnswers = (answers: Record<string, boolean | null>) => {
  mockIsFliptSync.mockImplementation((key: string) => answers[key] ?? null);
};

describe('getFliptGatedEligibility', () => {
  it('keeps a moderator eligible for trainingStudioUi when the Flipt segment excludes them', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const eligibility = getFliptGatedEligibility({ user: moderator });
    expect(eligibility.trainingStudioUi).toBe(true);
  });

  it('keeps a moderator eligible when Flipt is unavailable (eval null → static fallback)', () => {
    fliptAnswers({ 'training-studio-ui': null });
    const eligibility = getFliptGatedEligibility({ user: moderator });
    expect(eligibility.trainingStudioUi).toBe(true);
  });

  it('lets Flipt grant a non-mod user', () => {
    fliptAnswers({ 'training-studio-ui': true });
    const eligibility = getFliptGatedEligibility({ user: regularUser });
    expect(eligibility.trainingStudioUi).toBe(true);
  });

  it('lets Flipt deny a non-mod user (segment miss is authoritative for non-mods)', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const eligibility = getFliptGatedEligibility({ user: regularUser });
    expect(eligibility.trainingStudioUi).toBe(false);
  });

  it('denies a non-mod user via the static fallback when Flipt is unavailable', () => {
    fliptAnswers({ 'training-studio-ui': null });
    const eligibility = getFliptGatedEligibility({ user: regularUser });
    expect(eligibility.trainingStudioUi).toBe(false);
  });
});

describe('computeUserFeatureFlagsOverlay with gated eligibility', () => {
  const hostFeatures = {} as FeatureAccess;
  const toggledOn = { trainingStudioUi: true };

  it('defaults a Flipt-granted user with no stored choice into the Training Studio', () => {
    fliptAnswers({ 'training-studio-ui': true });
    const overlay = computeUserFeatureFlagsOverlay(
      undefined,
      hostFeatures,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBe(true);
  });

  it('keeps a stored opt-back over the default', () => {
    fliptAnswers({ 'training-studio-ui': true });
    const overlay = computeUserFeatureFlagsOverlay(
      { trainingStudioUi: false },
      hostFeatures,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBe(false);
  });

  it('pins the Training Studio on over a stored opt-back while the classic trainer is off', () => {
    fliptAnswers({ 'training-studio-ui': true });
    const overlay = computeUserFeatureFlagsOverlay(
      { trainingStudioUi: false },
      { classicTrainerOff: true } as FeatureAccess,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBe(true);
  });

  it('does not grant the Training Studio to an ineligible user when the classic trainer is off', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const overlay = computeUserFeatureFlagsOverlay(
      undefined,
      { classicTrainerOff: true } as FeatureAccess,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBeUndefined();
  });

  it('does not default an ineligible user in', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const overlay = computeUserFeatureFlagsOverlay(
      undefined,
      hostFeatures,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBeUndefined();
  });

  it('retains the ON toggle for a moderator the Flipt segment excludes', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const overlay = computeUserFeatureFlagsOverlay(
      toggledOn,
      hostFeatures,
      getFliptGatedEligibility({ user: moderator })
    );
    expect(overlay.trainingStudioUi).toBe(true);
  });

  it('withholds the key from an ineligible non-mod user even with the toggle ON', () => {
    fliptAnswers({ 'training-studio-ui': false });
    const overlay = computeUserFeatureFlagsOverlay(
      toggledOn,
      hostFeatures,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBeUndefined();
  });

  it('retains the ON toggle for a Flipt-granted non-mod user', () => {
    fliptAnswers({ 'training-studio-ui': true });
    const overlay = computeUserFeatureFlagsOverlay(
      toggledOn,
      hostFeatures,
      getFliptGatedEligibility({ user: regularUser })
    );
    expect(overlay.trainingStudioUi).toBe(true);
  });

  it('withholds the key when eligibility is omitted — host-flag presence cannot stand in for it', () => {
    // The trap a4495fe41a fixed: the presence fallback reads a key absent from host flags as
    // "ineligible". Any new call site must thread getFliptGatedEligibility.
    const overlay = computeUserFeatureFlagsOverlay(toggledOn, hostFeatures);
    expect(overlay.trainingStudioUi).toBeUndefined();
  });
});

describe('classicTrainerOff', () => {
  // Distinct users: getFeatureFlagsAsync memoizes per user for a few seconds.
  it('is off, even for a moderator, until the Flipt flag exists', async () => {
    fliptAnswers({});
    const flags = await getFeatureFlagsAsync({ user: { ...moderator, id: 301 } });
    expect(flags.classicTrainerOff).toBeFalsy();
  });

  it('follows the Flipt flag once it exists', async () => {
    fliptAnswers({ 'classic-trainer-off': true });
    const flags = await getFeatureFlagsAsync({ user: { ...regularUser, id: 302 } });
    expect(flags.classicTrainerOff).toBe(true);
  });
});

describe('modelsLanding toggle', () => {
  const overlayFor = (stored: Record<string, boolean> | undefined, granted: boolean) => {
    fliptAnswers({ 'models-landing': granted });
    return computeUserFeatureFlagsOverlay(
      stored,
      {} as FeatureAccess,
      getFliptGatedEligibility({ user: regularUser })
    );
  };

  it('shows the shelves to a Flipt-granted user who never touched the switch', () => {
    expect(overlayFor(undefined, true).modelsLanding).toBe(true);
  });

  it('keeps a stored opt-out', () => {
    expect(overlayFor({ modelsLanding: false }, true).modelsLanding).toBe(false);
  });

  it('withholds the key from a user Flipt has not granted, even with the switch on', () => {
    expect(overlayFor({ modelsLanding: true }, false).modelsLanding).toBeUndefined();
  });
});
