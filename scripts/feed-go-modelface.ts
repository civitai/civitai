/**
 * The tables the Go feed service's model-face port reads (apps/feed-go/internal/modelface): the
 * the neutral model name, the display name `getDisplayName` gives every model type (the neutral
 * file names), and the file metadata values a neutral file name's variant suffix is built from.
 *
 * Writes apps/feed-go/internal/modelface/modelface.json:
 *
 *   pnpm exec tsx scripts/feed-go-modelface.ts
 *
 * `scripts/__tests__/feed-go-modelface.schema-drift.test.ts` fails when the committed file differs
 * from this output.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelType } from '@civitai/db-schema/enums';
import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { constants } from '~/server/common/constants';
import { getDisplayName } from '~/utils/string-helpers';

export const FEED_GO_MODELFACE_PATH = join(
  __dirname,
  '..',
  'apps/feed-go/internal/modelface/modelface.json'
);

export function buildFeedGoModelFace() {
  return {
    neutralModelName: NEUTRAL_MODEL_NAME,
    displayNames: Object.fromEntries(
      Object.values(ModelType)
        .sort()
        .map((type) => [type, getDisplayName(type)])
    ),
    fileSizes: [...constants.modelFileSizes],
    fileFp: [...constants.modelFileFp],
    fileQuantTypes: [...constants.modelFileQuantTypes],
  };
}

export function renderFeedGoModelFace() {
  return JSON.stringify(buildFeedGoModelFace(), null, 2) + '\n';
}

if (process.argv[1]?.endsWith('feed-go-modelface.ts')) {
  writeFileSync(FEED_GO_MODELFACE_PATH, renderFeedGoModelFace());
  console.log(`wrote ${FEED_GO_MODELFACE_PATH}`);
}
