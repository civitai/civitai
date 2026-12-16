/**
 * Default AI Toolkit step budget per training base (the in-app trainer's base types, which the
 * Training Studio's version keys and the trainer's base-model keys share for every base listed
 * here). Fixed per base, not scaled by dataset size. Steps-based pricing quotes from it, so both
 * trainers must read this one table.
 */
export const TRAINING_STEP_DEFAULTS: Readonly<Record<string, number>> = {
  ltx2: 3000,
  ltx23: 3000,
  ltx25: 3000,
  boogu: 3000,
  ming: 3000,
  qwen21: 3000,
  fibo2: 3000,
  yue2: 3000,
  minimaxh3: 3000,
  minimaxh3image: 3000,
  anima: 1500,
};

export const DEFAULT_TRAINING_STEPS = 2000;

export const trainingStepDefault = (base: string): number =>
  TRAINING_STEP_DEFAULTS[base] ?? DEFAULT_TRAINING_STEPS;
