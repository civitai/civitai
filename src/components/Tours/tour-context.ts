import { createContext, useContext } from 'react';
import type { StoreHelpers } from 'react-joyride';
import type { TourKey } from '~/components/Tours/tours';
import type { StepWithData } from '~/types/tour';
import type { TourEndReason, TourTrigger } from '~/utils/faro/tour';

// Apart from ToursProvider: the tours it loads lazily read this context (docs/dev/import-cycles.md).

export type TourState = {
  running: boolean;
  forceRun: boolean;
  paused: boolean;
  trigger: TourTrigger;
  currentStep: number;
  activeTour?: TourKey | null;
  steps?: StepWithData[];
  returnUrl?: string;
  // The target selector of the step whose real control is currently disabled — not a bare
  // boolean, so a step whose footer is hidden for an unrelated reason (e.g. the terms gate)
  // never inherits another step's blocked state. `FormFooter`'s reporting effect stays mounted
  // (see GenerationLayout's hidden footer slot) for the whole tour, so scoping by target is
  // load-bearing, not cosmetic.
  blockedTarget: string | null;
};

export type TourContextState = TourState & {
  runTour: (opts?: {
    key?: TourKey;
    step?: number;
    forceRun?: boolean;
    trigger?: TourTrigger;
  }) => void;
  pauseTour: () => void;
  closeTour: (opts: { reason: TourEndReason }) => void;
  setSteps: (steps: StepWithData[]) => void;
  setBlockedTarget: (target: string | null) => void;
  completed?: boolean;
  run?: boolean;
  helpers?: StoreHelpers | null;
};

export const TourContext = createContext<TourContextState>({
  running: false,
  forceRun: false,
  paused: false,
  trigger: 'auto',
  currentStep: 0,
  blockedTarget: null,
  runTour: () => null,
  pauseTour: () => null,
  closeTour: () => null,
  setSteps: () => null,
  setBlockedTarget: () => null,
  steps: [],
});

export const useTourContext = () => {
  const context = useContext(TourContext);
  if (!context) throw new Error('useTourContext must be used within a TourProvider');

  return context;
};
