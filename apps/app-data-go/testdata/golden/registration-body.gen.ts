// Generates testdata/golden/registration-body.json: the service@v1 body the registry adapter builds for
// the app data service (`appDataEntity`, src/server/registry-adapter/entities.ts) from its environment,
// as canonical JSON (`sortedKeyJson`, what the entity's `rev` digests), for a public data URL of the
// production shape. app-data-go registers that entity itself (internal/registration), and its body
// must be byte-identical to this one, so replacing the env-built entity with the registered one changes
// nothing on the stream. internal/registration's TestTheBodyIsTheAdaptersBuilderOutput compares them.
// Run from the repo root:
//
//   pnpm exec tsx --tsconfig tsconfig.json apps/app-data-go/testdata/golden/registration-body.gen.ts
//
// scripts/__tests__/app-data-go-vectors.schema-drift.test.ts regenerates it in CI and fails when the
// committed file differs, so a change to the adapter's builder cannot merge without the Go body being
// checked against it.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataEntity, parseAppDataUrl } from '~/server/registry-adapter/entities';
import { sortedKeyJson } from '~/server/registry-adapter/release';

export const REGISTRATION_BODY_PATH = join(__dirname, 'registration-body.json');

/** The public data URL, as REGISTRY_ADAPTER_APP_DATA_URL would set it (the adapter normalizes it). */
export const REGISTRATION_BODY_ENDPOINT = 'https://apps.civitai.com/data/v1';

export function renderRegistrationBody(): string {
  const endpoint = parseAppDataUrl(REGISTRATION_BODY_ENDPOINT);
  if (endpoint === undefined) throw new Error('the endpoint was not parsed');
  const entity = appDataEntity(endpoint);
  return (
    JSON.stringify(
      { urn: entity.urn, endpoint, rev: entity.rev, canonical: sortedKeyJson(entity.body) },
      null,
      2
    ) + '\n'
  );
}

if (process.argv[1]?.endsWith('registration-body.gen.ts')) {
  writeFileSync(REGISTRATION_BODY_PATH, renderRegistrationBody());
  console.log(`wrote ${REGISTRATION_BODY_PATH}`);
}
