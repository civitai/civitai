import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

/**
 * SOURCE GATE: the ledger of every Buzz balance reader, and which ones gate a spend.
 *
 * With `buzzBalanceReuse` on, a tab may start from a balance stored by another load. A spend that
 * goes through `conditionalPerformTransaction` refetches it first. A component that instead DISABLES
 * or BLOCKS a spend from the balance itself (a Generate/Train button, a submit fee, a pay-with
 * option, a cap) must read it with `useQueryBuzz(…, { spend: true })`, which refetches a reused
 * balance on mount; otherwise a reused balance lower than the server's keeps the action blocked.
 * The behavioural case is `TreeFarmPlantDialog.balanceReuse.browser.test.tsx`; this file keeps the
 * population complete.
 *
 * It pins every `useQueryBuzz(` call (in file order) as `spend` or `display`, and every other
 * balance reader, and fails when a reader is added, removed or reclassified. A new reader that gates
 * a spend on the balance must pass `{ spend: true }` and be listed as `spend`.
 */

const SRC = path.resolve(__dirname, '../../../../src');
const SKIP_DIRS = new Set(['node_modules', '__tests__', '__screenshots__']);
const isTestFile = (name: string) => /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(name);
/** Where the readers are defined, not call sites. */
const DEFINITION = 'components/Buzz/useBuzz.ts';

const EXPECTED_USE_QUERY_BUZZ: Record<string, Array<'spend' | 'display'>> = {
  'components/Account/AccountLayout.tsx': ['display'],
  'components/AppLayout/AppHeader/UserMenu.tsx': ['display'],
  // Disabled only while loading; the spend goes through conditionalPerformTransaction.
  'components/Buzz/BuzzTransactionButton.tsx': ['display'],
  // Join card forecast (display); bank card caps and disables banking (spend).
  'components/Buzz/CreatorProgramV2/CreatorProgramV2.tsx': ['display', 'spend'],
  'components/Buzz/Dashboard/BuzzDashboardOverview.tsx': ['display'],
  'components/Buzz/InteractiveTipBuzzButton.tsx': ['display'],
  // useBuzzTransaction: its gate refetches a reused balance itself (useSpendBalance).
  'components/Buzz/buzz.utils.ts': ['display'],
  // Fee shortfall is a warning only, not part of canSubmit.
  'components/CreatorShop/MysteryPack/MysteryPackComposerModal.tsx': ['display'],
  'components/CreatorShop/Pack/CreatorShopPackModal.tsx': ['display'],
  // canAffordFee disables submit.
  'components/CreatorShop/Submit/useSubmitCreatorShopForm.ts': ['spend'],
  // Seed capped at the balance; fails the step and disables submit.
  'components/Crucible/CrucibleUpsertWizard.tsx': ['spend'],
  // Disables a pay-with option under the price.
  'components/Events/TreeFarm/TreeFarmPlantDialog.tsx': ['spend'],
  // Yellow is offered as a payer only with a yellow balance (spend); the selector's balances (display).
  'components/Generation/footer-parts.tsx': ['spend', 'display'],
  'components/Modals/SendTipModal.tsx': ['display'],
  // clientInsufficientBuzz disables Train.
  'components/Training/Form/TrainingSubmit.tsx': ['spend'],
  'components/User/UserBuzz.tsx': ['display'],
  // "Not enough" text only.
  'components/form-graph/generation/CostPicker.tsx': ['display'],
  // Alternative-type suggestion; insufficientBuzz -> submitBlocked disables Generate.
  'components/form-graph/generation/FormFooter.tsx': ['spend', 'spend'],
};

/** Other balance readers: none of them gates a spend. */
const EXPECTED_OTHER_READERS: Record<string, string[]> = {
  // Decides whether the account deletion warning shows; counts types the domain hides.
  'components/Account/DeleteCard.tsx': ['useBuzzAccountQuery'],
  'components/Alerts/YellowBuzzMigrationNotice.tsx': ['useBuzzAccountQuery'],
  'components/Sticker/StickerPriceBadge.tsx': ['useMainBuzzAccountType'],
};

function walk(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !isTestFile(name)) out.push(full);
  }
  return out;
}

/** The argument text of each `name(` call, parentheses balanced. */
function callArgs(source: string, name: string) {
  const args: string[] = [];
  const re = new RegExp(`\\b${name}\\(`, 'g');
  for (let m = re.exec(source); m; m = re.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')') depth--;
    }
    args.push(source.slice(start, i - 1));
  }
  return args;
}

/** The file without comments, so a doc mention of a reader is not a call. */
function code(full: string) {
  return readFileSync(full, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const files = walk(SRC)
  .map((full) => ({ rel: path.relative(SRC, full).split(path.sep).join('/'), full }))
  .filter(({ rel }) => rel !== DEFINITION);

describe('Buzz balance readers', () => {
  test('every useQueryBuzz call is listed, and the ones that gate a spend pass { spend: true }', () => {
    const found: Record<string, Array<'spend' | 'display'>> = {};
    for (const { rel, full } of files) {
      const calls = callArgs(code(full), 'useQueryBuzz');
      const kinds = calls.map((a) => (/\{\s*spend:\s*true\s*\}/.test(a) ? 'spend' : 'display'));
      if (kinds.length) found[rel] = kinds as Array<'spend' | 'display'>;
    }
    // The scan sees calls at all: a known site is found (positive control for the walker/regex).
    expect(found['components/form-graph/generation/FormFooter.tsx']).toBeDefined();
    expect(found).toEqual(EXPECTED_USE_QUERY_BUZZ);
  });

  test('every other balance reader is listed, and nothing reads getBuzzAccount around the hook', () => {
    const found: Record<string, string[]> = {};
    for (const { rel, full } of files) {
      const source = code(full);
      const names = ['useBuzzAccountQuery', 'useMainBuzzAccountType'].filter(
        (name) => callArgs(source, name).length > 0
      );
      if (/getBuzzAccount\.useQuery\(/.test(source)) names.push('getBuzzAccount.useQuery');
      if (names.length) found[rel] = names;
    }
    expect(found).toEqual(EXPECTED_OTHER_READERS);
  });
});
