import { describe, expect, it } from 'vitest';
import {
  assertManifestValidAtSubmit,
  ManifestValidationRefusal,
} from '~/server/services/blocks/manifest-submit-validation';

/**
 * The submit-time manifest validation, through the REAL validator and the PRODUCTION feature
 * switch (`extensions` off), carries the parser's `extends` refusals as `storageExtendsErrors`.
 * While the switch is off this is the only place production produces that list, so the submit
 * routes' `storageExtendsErrors` depends on it alone.
 */

const manifest = (notes: Record<string, unknown>) => ({
  blockId: 'annotator',
  version: '1.0.0',
  name: 'Annotator',
  contentRating: 'g',
  scopes: ['apps:storage', 'apps:storage:import'],
  scopeJustifications: { 'apps:storage:import': 'Reads your notes in Notes to annotate them' },
  storage: {
    collections: { notes },
    imports: [{ from: 'notes-app', collections: ['records'], access: 'read' }],
  },
});

const refusal = (m: Record<string, unknown>) =>
  assertManifestValidAtSubmit({
    slug: 'annotator',
    manifest: m,
    trustTier: null,
    existingAllowedOrigins: null,
    appsDomain: 'apps.example',
  }).then(
    () => null,
    (e: unknown) => e
  );

describe('assertManifestValidAtSubmit — extensions', () => {
  it('🔴 carries the parser’s extends_not_available as storageExtendsErrors', async () => {
    const err = await refusal(
      manifest({ visibility: 'private', extends: { from: 'notes-app', collection: 'records' } })
    );
    expect(err).toBeInstanceOf(ManifestValidationRefusal);
    const r = err as ManifestValidationRefusal;
    expect(r.storageExtendsErrors).toEqual([
      { collection: 'notes', reason: 'extends_not_available' },
    ]);
    expect(r.errors).toContain(
      "storage.collections.notes.extends is not available yet — extensions of another app's collection arrive in a later phase of App Storage; remove extends for now"
    );
  });

  // Control: the same manifest without `extends` carries none, whether or not the validator
  // refuses it for something else.
  it('carries no storageExtendsErrors for a manifest without extends', async () => {
    const err = await refusal(manifest({ visibility: 'private' }));
    const carried = err instanceof ManifestValidationRefusal ? err.storageExtendsErrors : [];
    expect(carried).toEqual([]);
  });
});
