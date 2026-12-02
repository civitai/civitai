import { describe, expect, it } from 'vitest';
import {
  assertManifestValidAtSubmit,
  ManifestValidationRefusal,
} from '~/server/services/blocks/manifest-submit-validation';

/**
 * The submit-time manifest validation, through the REAL validator and the PRODUCTION feature
 * switch (`extensions` on), carries the parser's `extends` refusals as `storageExtendsErrors`, and
 * refuses no well-formed `extends` (who may add one is decided after it, by the cohort in
 * `storage-extends.ts`). The switch-off refusal (`extends_not_available`) is pinned on the parser
 * with the switch passed in off (`block-storage.constants.test.ts`).
 */

const READ_IMPORT = { from: 'notes-app', collections: ['records'], access: 'read' };
const manifest = (notes: Record<string, unknown>, imports: unknown[] = [READ_IMPORT]) => ({
  blockId: 'annotator',
  version: '1.0.0',
  name: 'Annotator',
  contentRating: 'g',
  scopes: ['apps:storage', 'apps:storage:import'],
  scopeJustifications: { 'apps:storage:import': 'Reads your notes in Notes to annotate them' },
  storage: { collections: { notes }, imports },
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

const EXT = { from: 'notes-app', collection: 'records' };

describe('assertManifestValidAtSubmit — extensions', () => {
  it('🔴 carries the parser’s extends refusal as storageExtendsErrors', async () => {
    const err = await refusal(
      manifest({ visibility: 'private', extends: EXT }, [
        { from: 'other-app', collections: ['records'], access: 'read' },
      ])
    );
    expect(err).toBeInstanceOf(ManifestValidationRefusal);
    const r = err as ManifestValidationRefusal;
    expect(r.storageExtendsErrors).toEqual([
      { collection: 'notes', reason: 'extends_import_missing' },
    ]);
    expect(r.errors).toContain(
      'storage.collections.notes.extends names "notes-app" collection "records", which no entry of storage.imports covers — import it with access "read"'
    );
  });

  it('🔴 under the production switch, a well-formed extends is not refused by the validator', async () => {
    const err = await refusal(manifest({ visibility: 'private', extends: EXT }));
    // Accepted, or refused for something else: never any other throw read as "not refused".
    if (err !== null) expect(err).toBeInstanceOf(ManifestValidationRefusal);
    const r = err as ManifestValidationRefusal | null;
    expect(r?.storageExtendsErrors ?? []).toEqual([]);
    expect((r?.errors ?? []).filter((e) => e.includes('.extends'))).toEqual([]);
  });

  // Control: the same manifest without `extends` carries none, whether or not the validator
  // refuses it for something else.
  it('carries no storageExtendsErrors for a manifest without extends', async () => {
    const err = await refusal(manifest({ visibility: 'private' }));
    const carried = err instanceof ManifestValidationRefusal ? err.storageExtendsErrors : [];
    expect(carried).toEqual([]);
  });
});
