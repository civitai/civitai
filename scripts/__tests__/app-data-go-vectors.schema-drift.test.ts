import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// apps/app-data-go's urn test builds a collection-schema URN for every vector in this committed file
// and compares it with what the REAL adapter code answered when the file was generated. This test
// regenerates the file from today's adapter code (src/server/registry-adapter/urn.ts) and fails when
// the committed one differs, so a change to how the adapter names a collection's stream cannot merge
// without the Go side being checked against it. Regenerate:
//
//   pnpm exec tsx --tsconfig tsconfig.json apps/app-data-go/testdata/golden/gen.ts

import {
  APP_DATA_VECTORS_PATH,
  renderVectors,
  type Vector,
} from '../../apps/app-data-go/testdata/golden/gen';
import {
  REGISTRATION_BODY_PATH,
  renderRegistrationBody,
} from '../../apps/app-data-go/testdata/golden/registration-body.gen';

describe('apps/app-data-go testdata/golden/vectors.json', () => {
  const rendered = renderVectors();

  it('is what the adapter code answers today (regenerate with gen.ts, see the file comment)', () => {
    expect(readFileSync(APP_DATA_VECTORS_PATH, 'utf8')).toBe(rendered);
  });

  // Positive control: the generator ran the real builder, so known answers are in it, pinned as
  // literals (a generator that refused everything, or accepted everything, would still write a file).
  it('holds answers the adapter is known to give', () => {
    const { vectors } = JSON.parse(rendered) as { vectors: Vector[] };
    const urnOf = (slug: string, collection: string, major: number) =>
      vectors.find((v) => v.slug === slug && v.collection === collection && v.major === major)?.urn;
    expect(urnOf('todo-app', 'notes', 1)).toBe('urn:schema:apps.civitai.com:todo-app/notes@v1');
    expect(urnOf('0', 'a_1', 10)).toBe('urn:schema:apps.civitai.com:0/a_1@v10');
    // The builder accepts a ten-digit major; the parser does not read it back, so it is refused.
    expect(urnOf('todo-app', 'notes', 1_000_000_000)).toBeNull();
    expect(urnOf('Todo-App', 'notes', 1)).toBeNull();
    expect(vectors.filter((v) => v.urn !== null).length).toBe(4);
  });
});

// apps/app-data-go registers the app data service entity itself (internal/registration), with a body
// its Go test compares byte for byte with this committed file: the adapter's own `appDataEntity` body,
// canonical. Regenerate:
//
//   pnpm exec tsx --tsconfig tsconfig.json apps/app-data-go/testdata/golden/registration-body.gen.ts
describe('apps/app-data-go testdata/golden/registration-body.json', () => {
  const rendered = renderRegistrationBody();

  it("is the adapter's app data entity body today (regenerate with registration-body.gen.ts)", () => {
    expect(readFileSync(REGISTRATION_BODY_PATH, 'utf8')).toBe(rendered);
  });

  // Positive control: the generator ran the real builder (an empty or default body would still write a
  // file), so fields it is known to build are in it, pinned as literals.
  it('holds what the builder is known to build', () => {
    const { urn, endpoint, canonical } = JSON.parse(rendered) as {
      urn: string;
      endpoint: string;
      canonical: string;
    };
    expect(urn).toBe('urn:apps.civitai.com:service/app-data@1');
    expect(endpoint).toBe('https://apps.civitai.com/data/v1');
    const body = JSON.parse(canonical) as Record<string, unknown>;
    expect(body.name).toBe('App data');
    expect(body.endpoint).toBe('https://apps.civitai.com/data/v1');
    expect(body.api).toEqual({ version: 'v1' });
    expect(body.auth).toEqual({ required: true, scheme: 'bearer', tokens: ['app-block', 'oauth'] });
  });
});
