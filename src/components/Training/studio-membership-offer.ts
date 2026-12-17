import { logExperimentExposure } from '~/components/Experiments/useExperimentExposure';
import {
  getInlineMembershipOffer,
  type InlineMembershipOffer,
} from '~/components/Stripe/inline-membership-offer';
import {
  experiments,
  type ExperimentAssignment,
  type ExperimentAssignments,
} from '~/shared/constants/experiments.constants';

const KEY = 'trainingCheckoutMembershipOffer';

type Deps = {
  userId: number | undefined;
  isPaidMember: boolean | undefined;
  features: Parameters<typeof getInlineMembershipOffer>[0]['features'];
  fetchAssignments: () => Promise<ExperimentAssignments>;
  fetchPlans: () => Promise<Parameters<typeof getInlineMembershipOffer>[0]['products']>;
  trackAction: Parameters<typeof logExperimentExposure>[1];
};

/**
 * The Studio Review step's `getMembershipOffer`. Exposure is logged for both arms here, when a
 * non-member with a plan to offer reaches Review, so each arm's denominator is the same population;
 * only `offer` gets the plan back.
 */
export async function studioMembershipOffer({
  userId,
  isPaidMember,
  features,
  fetchAssignments,
  fetchPlans,
  trackAction,
}: Deps): Promise<InlineMembershipOffer | null> {
  if (!userId || isPaidMember !== false) return null;

  // Computed in both arms: a control user counts only if the offer arm would have shown them a plan.
  let offer: InlineMembershipOffer | null;
  try {
    offer = getInlineMembershipOffer({
      products: await fetchPlans(),
      subscription: null,
      features,
    });
  } catch {
    return null;
  }
  if (!offer) return null;

  let assigned: ExperimentAssignment;
  try {
    // A missing key is deploy skew (the server doesn't list this experiment yet), as in useExperiment.
    assigned = (await fetchAssignments())[KEY] ?? unavailable();
  } catch {
    assigned = unavailable();
  }
  logExperimentExposure(
    {
      userId,
      key: KEY,
      variant: assigned.variant,
      assignment: assigned.assignment,
      surface: 'training-checkout',
    },
    trackAction
  );
  return assigned.variant === 'offer' ? offer : null;
}

const unavailable = (): ExperimentAssignment => ({
  variant: experiments[KEY].defaultVariant,
  assignment: 'unavailable',
});
