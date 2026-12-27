import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Every component that reads the caller's own Buzz multipliers (`useUserMultipliers`, a per-user
 * `buzz.getUserMultipliers` call that always reaches the origin). Each is on a Buzz surface (buy,
 * dashboard, claim, the bonus details dialog) or the moderator reward config panel, which must
 * show the bonus a save just changed rather than a copy the edge or browser cache may still hold. Anything mounted on every page and needing only
 * the site-wide bonus reads `useRewardsBonus`, which the shared edge cache answers.
 *
 * The ledger fails when the set grows (a new caller: is it on every page? then it wants
 * `useRewardsBonus`) or shrinks (update the list).
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const CALLERS = [
  'src/components/Buzz/BuzzPurchase/BuzzPurchaseImproved.tsx',
  'src/components/Buzz/RewardsBonusInfoModal.tsx',
  'src/components/Buzz/useBuzzPurchaseCalculation.ts',
  'src/components/Rewards/RewardConfigPanel.tsx',
  'src/components/Subscriptions/SubscriptionFeature.tsx',
  'src/pages/claim/buzz/[id].tsx',
  'src/pages/user/buzz-dashboard.tsx',
];

const CALL = /\buseUserMultipliers\s*\(/;
const withoutComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function callersOf(re: RegExp) {
  return fs
    .globSync(['src/**/*.{ts,tsx}'], { cwd: REPO_ROOT })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => !/\.test\.tsx?$|__tests__\//.test(f))
    .filter((f) => fs.statSync(path.join(REPO_ROOT, f)).isFile())
    .filter((f) => f !== 'src/components/Buzz/useBuzz.ts')
    .filter((f) => re.test(withoutComments(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'))))
    .sort();
}

describe('useUserMultipliers callers', () => {
  it('are exactly the Buzz surfaces that need per-user multipliers', () => {
    expect(callersOf(CALL)).toEqual(CALLERS);
  });

  // Positive control: the same scan finds the site-wide readers of the shared hook, so an empty
  // or short result above is a fact about the code and not the scanner.
  it('the scan finds the site-wide readers of useRewardsBonus', () => {
    expect(callersOf(/\buseRewardsBonus\s*\(/)).toEqual([
      'src/components/Buzz/RewardsBonusBanner.tsx',
      'src/components/Signals/SignalsNotifications.tsx',
    ]);
  });
});
