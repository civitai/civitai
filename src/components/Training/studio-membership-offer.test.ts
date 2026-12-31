import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetExperimentExposuresForTests } from '~/components/Experiments/useExperimentExposure';
import { studioMembershipOffer } from '~/components/Training/studio-membership-offer';
import type { ExperimentAssignments } from '~/shared/constants/experiments.constants';
import { PaymentProvider } from '~/shared/utils/prisma/enums';

const plans = [
  {
    provider: PaymentProvider.Stripe,
    price: { unitAmount: 1000 },
    metadata: { tier: 'bronze', monthlyBuzz: 10000 },
  },
];
const features = {
  disablePayments: false,
  prepaidMemberships: false,
  membershipsV2: true,
  privateModels: false,
};
let userId = 1;

function call(variant: string, over: Partial<Parameters<typeof studioMembershipOffer>[0]> = {}) {
  const trackAction = vi.fn(() => Promise.resolve());
  const result = studioMembershipOffer({
    userId: userId++,
    isPaidMember: false,
    features,
    fetchAssignments: async () =>
      ({
        trainingCheckoutMembershipOffer: { variant, assignment: 'rule' },
      } as unknown as ExperimentAssignments),
    fetchPlans: async () => plans,
    trackAction,
    ...over,
  });
  return { result, trackAction };
}

const exposure = (variant: string) => ({
  type: 'Experiment_Exposure',
  details: {
    exp: 'trainingCheckoutMembershipOffer',
    variant,
    assignment: 'rule',
    surface: 'training-checkout',
  },
});

beforeEach(() => resetExperimentExposuresForTests());

describe('studioMembershipOffer', () => {
  it('shows the offer arm a plan and logs its exposure', async () => {
    const { result, trackAction } = call('offer');
    expect(await result).toMatchObject({ priceLabel: '$10/mo' });
    expect(trackAction).toHaveBeenCalledWith(exposure('offer'));
  });

  it('shows control nothing but still logs its exposure, so both arms count the same users', async () => {
    const { result, trackAction } = call('control');
    expect(await result).toBeNull();
    expect(trackAction).toHaveBeenCalledWith(exposure('control'));
  });

  it('logs one exposure per user and day, however often Review mounts', async () => {
    const trackAction = vi.fn(() => Promise.resolve());
    const deps = {
      userId: userId++,
      isPaidMember: false,
      features,
      fetchAssignments: async () =>
        ({
          trainingCheckoutMembershipOffer: { variant: 'offer', assignment: 'rule' },
        } as unknown as ExperimentAssignments),
      fetchPlans: async () => plans,
      trackAction,
    };
    expect(await studioMembershipOffer(deps)).not.toBeNull();
    expect(await studioMembershipOffer(deps)).not.toBeNull();
    expect(trackAction).toHaveBeenCalledTimes(1);
  });

  it('leaves members and signed-out users out of the experiment', async () => {
    for (const over of [
      { isPaidMember: true },
      { isPaidMember: undefined },
      { userId: undefined },
    ]) {
      const { result, trackAction } = call('offer', over);
      expect(await result).toBeNull();
      expect(trackAction).not.toHaveBeenCalled();
    }
  });

  it('counts no one when there is no plan to offer, in either arm', async () => {
    for (const variant of ['offer', 'control']) {
      const { result, trackAction } = call(variant, { fetchPlans: async () => [] });
      expect(await result).toBeNull();
      expect(trackAction).not.toHaveBeenCalled();
    }
  });

  it('falls back to control when the assignment cannot be read', async () => {
    const { result, trackAction } = call('offer', {
      fetchAssignments: () => Promise.reject(new Error('down')),
    });
    expect(await result).toBeNull();
    expect(trackAction).toHaveBeenCalledWith({
      type: 'Experiment_Exposure',
      details: expect.objectContaining({ variant: 'control', assignment: 'unavailable' }),
    });
  });
});
