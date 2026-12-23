/**
 * The tables the Go feed service's `GET /api/v1/model-versions/[id]` port reads to build a version's
 * `air` (apps/feed-go/internal/v1models, DESIGN.md §37): `modelVersionToAir`'s ecosystem segment for
 * every base model key and older ecosystem key, its type segment for every model type, and the file
 * types whose generation file overrides that type segment. Built by CALLING `stringifyAIR`, not by
 * reading the tables it consults, so a change to how it decides is caught too.
 *
 * Writes apps/feed-go/internal/v1models/air.json:
 *
 *   pnpm exec tsx scripts/feed-go-air.ts
 *
 * `scripts/__tests__/feed-go-air.schema-drift.test.ts` fails when the committed file differs from this
 * output, so the Go side cannot drift from the functions it mirrors.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelType } from '@civitai/db-schema/enums';
import { baseModelKeys, legacyEcosystemKeys } from '@civitai/shared/basemodel2';
import { constants } from '~/server/common/constants';
import { stringifyAIR } from '~/shared/utils/air';

export const FEED_GO_AIR_PATH = join(__dirname, '..', 'apps/feed-go/internal/v1models/air.json');

/** The `<ecosystem>` segment of `urn:air:<ecosystem>:<type>:<source>:<id>@<version>`. */
function ecosystemSegment(air: string) {
  return air.split(':')[2];
}

/** The `<type>` segment. */
function typeSegment(air: string) {
  return air.split(':')[3];
}

export function buildFeedGoAir() {
  const names = [...new Set([...baseModelKeys, ...legacyEcosystemKeys])].sort();
  const modelTypes = Object.values(ModelType).sort();
  // A type no map holds: its segment is `unknown` unless the file type overrides it.
  const noType = '__feed-go-no-type__' as ModelType;
  const fileTypes: Record<string, string> = {};
  for (const fileType of [...constants.modelFileTypes].sort()) {
    const segment = typeSegment(
      stringifyAIR({ baseModel: names[0], type: noType, modelId: 1, id: 1, fileType })
    );
    if (segment !== 'unknown') fileTypes[fileType] = segment;
  }
  return {
    ecosystems: Object.fromEntries(
      names.map((name) => [
        name,
        ecosystemSegment(
          stringifyAIR({ baseModel: name, type: ModelType.LORA, modelId: 1, id: 1 })
        ),
      ])
    ),
    modelTypes: Object.fromEntries(
      modelTypes.map((type) => [
        type,
        typeSegment(stringifyAIR({ baseModel: names[0], type, modelId: 1, id: 1 })),
      ])
    ),
    fileTypes,
  };
}

export function renderFeedGoAir() {
  return JSON.stringify(buildFeedGoAir(), null, 2) + '\n';
}

if (process.argv[1]?.endsWith('feed-go-air.ts')) {
  writeFileSync(FEED_GO_AIR_PATH, renderFeedGoAir());
  console.log(`wrote ${FEED_GO_AIR_PATH}`);
}
