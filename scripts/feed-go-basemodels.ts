/**
 * The base-model facts the Go feed service's `model.getAll` port reads (apps/feed-go, DESIGN.md §14),
 * as Node's own functions answer them: which model types each base model (and older ecosystem key)
 * can generate, which base models are model-locked or mature-restricted on model surfaces, which ecosystem
 * keys an older generation gate rule (one without base models) names to reach each base model (the
 * `model.getAssociatedResourcesCardData`
 * port's canGenerate), and the level and version-flag constants. Built by CALLING the functions over every name and model type, not by
 * reading the tables they consult, so a change to how they decide is caught too.
 *
 * Writes apps/feed-go/internal/modelfeed/basemodels.json:
 *
 *   pnpm exec tsx scripts/feed-go-basemodels.ts
 *
 * `scripts/__tests__/feed-go-basemodels.schema-drift.test.ts` fails when the committed file differs
 * from this output, so the Go side cannot drift from the catalogue it mirrors.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelType } from '@civitai/db-schema/enums';
import {
  baseModelKeys,
  isGenerationSwitchedOff,
  isMatureRestricted,
  isModelLocked,
  isSupported,
  legacyEcosystemKeys,
} from '@civitai/shared/basemodel2';
import { minorContentBrowsingLevelsFlag } from '@civitai/shared/minor-content-gate';
import { nonCommercialBaseModels } from '~/server/common/constants';
import { targetBaseModels } from '~/shared/generation/gates';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

export const FEED_GO_BASEMODELS_PATH = join(
  __dirname,
  '..',
  'apps/feed-go/internal/modelfeed/basemodels.json'
);

export function buildFeedGoBaseModels() {
  const modelTypes = Object.values(ModelType).sort();
  const names = [...new Set([...baseModelKeys, ...legacyEcosystemKeys])].sort();
  const generation: Record<string, string[]> = {};
  for (const name of names) {
    const types = modelTypes.filter((type) => isSupported(name, 'generation', type));
    if (types.length) generation[name] = types;
  }
  // targetBaseModels (what getResourceCanGenerate's hidden gate test reads an older rule as), asked
  // for every older ecosystem key: the keys a rule without base models must hold to reach a version
  // on that base model.
  const ecosystemKeys = [...legacyEcosystemKeys].sort();
  const gateEcosystems: Record<string, string[]> = {};
  for (const name of names) {
    const keys = ecosystemKeys.filter((key) =>
      targetBaseModels({ ecosystems: [key] }).includes(name)
    );
    if (keys.length) gateEcosystems[name] = keys;
  }
  return {
    modelTypes,
    generation,
    gateEcosystems,
    modelLocked: names.filter((name) => isModelLocked(name)),
    // getModelsRaw's allowCommercialUse clause: getEffectiveCommercialUse turns these into [None].
    nonCommercial: [...nonCommercialBaseModels].sort(),
    // getResourceCanGenerate's generation off switch (model.getAssociatedResourcesCardData's
    // canGenerate): a disabled base model, or one whose generation row is switched off.
    generationDisabled: names.filter((name) => isGenerationSwitchedOff(name)),
    matureRestrictedModels: [
      ...new Set(
        baseModelKeys
          .filter((name) => isMatureRestricted(name, 'models'))
          .map((name) => name.toLowerCase())
      ),
    ].sort(),
    levels: {
      minorContent: minorContentBrowsingLevelsFlag,
      sfw: sfwBrowsingLevelsFlag,
      nsfw: nsfwBrowsingLevelsFlag,
      public: publicBrowsingLevelsFlag,
      all: allBrowsingLevelsFlag,
    },
    versionFlags: {
      generationDisabled: ModelVersionFlag.GenerationDisabled,
      partnerService: ModelVersionFlag.PartnerService,
      partnerTrains: ModelVersionFlag.PartnerTrains,
    },
  };
}

export function renderFeedGoBaseModels() {
  return JSON.stringify(buildFeedGoBaseModels(), null, 2) + '\n';
}

if (process.argv[1]?.endsWith('feed-go-basemodels.ts')) {
  writeFileSync(FEED_GO_BASEMODELS_PATH, renderFeedGoBaseModels());
  console.log(`wrote ${FEED_GO_BASEMODELS_PATH}`);
}
