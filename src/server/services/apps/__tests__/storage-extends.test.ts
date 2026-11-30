import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/**
 * App Storage EXTENSIONS — the checks against stored manifests (`storage-extends.ts`): the author
 * cohort, the source app's current approved manifest, and immutability across approved versions.
 * The parser-level reasons are pinned in `block-storage.constants.test.ts`.
 *
 * The `extensions` feature ships ON. These tests pass it in ON (`extensionsEnabled`); a test that
 * wants it off (the rollback) passes `false`, and a test that pins the shipped value passes
 * nothing, so it reads the real compile-time switch. Only Flipt (a process boundary) is mocked;
 * the source manifests, the cohort and the session lookup are inputs.
 */

const h = vi.hoisted(() => ({
  isFlipt: vi.fn(),
  getSessionUserById: vi.fn(),
  /** `undefined`: use the production switch. */
  extensionsEnabled: true as boolean | undefined,
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: h.isFlipt,
}));

const { assertStorageExtends, isInStorageExtensionsCohort, storageExtendsErrorsOf } = await import(
  '~/server/services/apps/storage-extends'
);

const AUTHOR = 4321;
const EXT = { from: 'notes-app', collection: 'records' };
const READ_IMPORT = { from: 'notes-app', collections: ['records'], access: 'read' };

/** The extending app (B), its `notes` collection declared as given. */
const extender = (notes: Record<string, unknown> | null, more: Record<string, unknown> = {}) => ({
  blockId: 'annotator',
  storage: {
    collections: { ...(notes ? { notes } : {}), plain: { visibility: 'private' }, ...more },
    imports: [READ_IMPORT],
  },
});
const NOTES = {
  visibility: 'private',
  extends: EXT,
  schema: { type: 'object', properties: { rating: { type: 'integer' } } },
};

/** The source app (A)'s approved manifest, `records` declared as given. */
const source = (records: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  blockId: 'notes-app',
  storage: { collections: { records, ...extra } },
});
const RECORDS = {
  visibility: 'private',
  schema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } } },
};

const loadSources = vi.fn();
const inCohort = vi.fn();

const run = (
  manifest: unknown,
  opts: { prev?: unknown; approved?: unknown[]; sources?: Record<string, unknown> } = {}
) => {
  loadSources.mockImplementation(async (froms: string[]) => {
    const all = opts.sources ?? { 'notes-app': source(RECORDS) };
    return new Map(froms.map((f) => [f, all[f] ?? null]));
  });
  return assertStorageExtends({
    manifest,
    actorUserId: AUTHOR,
    prev: opts.prev ?? null,
    approved: opts.approved ?? [],
    loadSources,
    inCohort,
    extensionsEnabled: h.extensionsEnabled,
  });
};

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { problems?: unknown }
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.extensionsEnabled = true;
  inCohort.mockResolvedValue(true);
});

describe('assertStorageExtends', () => {
  it('accepts a private extension of an approved, exportable collection with disjoint properties', async () => {
    await expect(run(extender(NOTES))).resolves.toBeUndefined();
    expect(loadSources).toHaveBeenCalledWith(['notes-app']);
    expect(inCohort).toHaveBeenCalledWith(AUTHOR);
  });

  it('is a no-op for a manifest that declares no extends and never did', async () => {
    await expect(run(extender(null))).resolves.toBeUndefined();
    expect(loadSources).not.toHaveBeenCalled();
    expect(inCohort).not.toHaveBeenCalled();
  });

  it('extends_not_available: refused while the feature is off, before anyone is looked up', async () => {
    h.extensionsEnabled = false; // the rollback: the switch turned back off
    const err = await refusal(run(extender(NOTES)));
    expect(err?.name).toBe('StorageExtendsRefusal');
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_available' }]);
    expect(err?.message).toBe(
      "storage extends: storage.collections.notes.extends is not available yet — extensions of another app's collection arrive in a later phase of App Storage; remove extends for now"
    );
    expect(inCohort).not.toHaveBeenCalled();
    expect(loadSources).not.toHaveBeenCalled();
  });

  it('🔴 under the production switch (on), a new extends is decided by the cohort: outside it, extends_not_in_cohort', async () => {
    h.extensionsEnabled = undefined; // the production switch
    inCohort.mockResolvedValue(false);
    const err = await refusal(run(extender(NOTES)));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_in_cohort' }]);
    expect(inCohort).toHaveBeenCalledWith(AUTHOR);
    expect(loadSources).not.toHaveBeenCalled();
  });

  it('extends_not_in_cohort: a new extends from a submitter outside the cohort', async () => {
    inCohort.mockResolvedValue(false);
    const err = await refusal(run(extender(NOTES)));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_in_cohort' }]);
    expect(err?.message).toBe(
      'storage extends: storage.collections.notes.extends is new or changed since the approved version, and adding or changing an extension is not enabled for this account yet — extensions are in a limited rollout; remove extends'
    );
    expect(loadSources).not.toHaveBeenCalled();
  });

  it('an extends kept exactly as approved skips the cohort (it was gated when introduced)', async () => {
    inCohort.mockResolvedValue(false);
    const approved = extender(NOTES);
    await expect(run(extender(NOTES), { prev: approved, approved: [approved] })).resolves.toBe(
      undefined
    );
    expect(inCohort).not.toHaveBeenCalled();
    // Nor is it re-judged against its source: that was checked when it was introduced.
    expect(loadSources).not.toHaveBeenCalled();
  });

  // 🔴 A change to the SOURCE app after an extension was approved must not lock the extending app
  // out: keeping the extends would hit the source checks, and dropping it hits extends_immutable.
  it.each<[string, Record<string, unknown>]>([
    [
      'the source has since declared a property the extension declares',
      {
        'notes-app': source({
          ...RECORDS,
          schema: { type: 'object', properties: { title: {}, rating: { type: 'number' } } },
        }),
      },
    ],
    ['the source app is no longer approved', {}],
    [
      'the source has since made the collection unexportable',
      { 'notes-app': source({ ...RECORDS, exportable: false }) },
    ],
  ])('🔴 an approved extension kept as is passes when %s', async (_label, sources) => {
    const approved = extender(NOTES);
    await expect(
      run(extender(NOTES), { prev: approved, approved: [approved], sources })
    ).resolves.toBeUndefined();
  });

  it('the source checks still apply to a NEW extension beside an approved one', async () => {
    const approved = extender(NOTES);
    const err = await refusal(
      run(extender(NOTES, { drafts: { visibility: 'private', extends: EXT } }), {
        prev: approved,
        approved: [approved],
        sources: {},
      })
    );
    expect(err?.problems).toEqual([{ collection: 'drafts', reason: 'extends_base_not_found' }]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['the source app has no approved version', {}],
    [
      'the source does not declare the collection',
      { 'notes-app': { blockId: 'notes-app', storage: { collections: { other: RECORDS } } } },
    ],
    [
      'the source manifest does not parse',
      {
        'notes-app': {
          blockId: 'notes-app',
          storage: { collections: { records: { visibility: 'secret' } } },
        },
      },
    ],
  ])('extends_base_not_found: %s', async (_label, sources) => {
    const err = await refusal(run(extender(NOTES), { sources }));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_base_not_found' }]);
    expect(err?.message).toBe(
      'storage extends: storage.collections.notes.extends names "notes-app" collection "records", which no approved version of that app declares — an extension needs its base approved first'
    );
  });

  it('extends_not_exportable: the source declares the collection exportable: false', async () => {
    const err = await refusal(
      run(extender(NOTES), { sources: { 'notes-app': source({ ...RECORDS, exportable: false }) } })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_exportable' }]);
    expect(err?.message).toBe(
      'storage extends: storage.collections.notes.extends names "notes-app" collection "records", which that app declares exportable: false — no other app may reach it'
    );
  });

  it('an explicit exportable: true source is accepted (the default is not what is read)', async () => {
    await expect(
      run(extender(NOTES), { sources: { 'notes-app': source({ ...RECORDS, exportable: true }) } })
    ).resolves.toBeUndefined();
  });

  it('extends_property_collision: both schemas declare a top-level property', async () => {
    const notes = {
      ...NOTES,
      schema: {
        type: 'object',
        properties: { rating: { type: 'integer' }, title: { type: 'string' }, body: {} },
      },
    };
    const err = await refusal(run(extender(notes)));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_property_collision' }]);
    expect(err?.message).toBe(
      'storage extends: storage.collections.notes.extends declares "title", "body" in its schema, which "notes-app" collection "records" also declares — an extension adds only properties its base does not have'
    );
  });

  it('a nested property of the same name is not a collision (the merge is top-level)', async () => {
    const notes = {
      ...NOTES,
      schema: {
        type: 'object',
        properties: { meta: { type: 'object', properties: { title: { type: 'string' } } } },
      },
    };
    await expect(run(extender(notes))).resolves.toBeUndefined();
  });

  it('extends_chain: the source collection itself extends another', async () => {
    const chained = {
      blockId: 'notes-app',
      storage: {
        collections: {
          records: { ...RECORDS, extends: { from: 'root-app', collection: 'items' } },
        },
        imports: [{ from: 'root-app', collections: ['items'], access: 'read' }],
      },
    };
    const err = await refusal(run(extender(NOTES), { sources: { 'notes-app': chained } }));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_chain' }]);
    expect(err?.message).toBe(
      'storage extends: storage.collections.notes.extends names "notes-app" collection "records", which itself extends another collection — extend the collection it extends instead'
    );
  });

  it('reports every problem of one extension at once', async () => {
    const notes = { ...NOTES, schema: { properties: { title: {} } } };
    const err = await refusal(
      run(extender(notes), { sources: { 'notes-app': source({ ...RECORDS, exportable: false }) } })
    );
    expect(err?.problems).toEqual([
      { collection: 'notes', reason: 'extends_not_exportable' },
      { collection: 'notes', reason: 'extends_property_collision' },
    ]);
  });

  it.each<[string, Record<string, unknown> | null, unknown, string]>([
    [
      'added to a collection an approved version declared without it',
      NOTES,
      extender({ visibility: 'private' }),
      'no extends',
    ],
    [
      'changed to another source collection',
      { ...NOTES, extends: { from: 'notes-app', collection: 'drafts' } },
      extender(NOTES),
      'extends notes-app/records',
    ],
    ['removed', { visibility: 'private' }, extender(NOTES), 'extends notes-app/records'],
  ])('extends_immutable: %s', async (_label, notes, approvedVersion, was) => {
    const err = await refusal(
      run(extender(notes), {
        prev: approvedVersion,
        approved: [approvedVersion],
        sources: {
          'notes-app': source(RECORDS, { drafts: { visibility: 'private' } }),
        },
      })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_immutable' }]);
    expect(err?.message).toBe(
      `storage extends: storage.collections.notes: an approved version declared it with ${was}, and extends cannot be added, removed or changed on a collection once approved (it changes what every stored key means) — declare a new collection instead`
    );
  });

  it('extends_immutable: a REMOVAL is refused even while the feature is off', async () => {
    h.extensionsEnabled = undefined; // the production switch: off
    const approved = extender(NOTES);
    const err = await refusal(
      run(extender({ visibility: 'private' }), { prev: approved, approved: [approved] })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_immutable' }]);
  });

  it('extends_immutable: an OLDER approved version counts, not only the previous one', async () => {
    const older = extender({ visibility: 'private' });
    const err = await refusal(run(extender(NOTES), { prev: extender(null), approved: [older] }));
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_immutable' }]);
  });

  it('a collection no approved version declared may be added with extends', async () => {
    const approved = extender(null);
    await expect(run(extender(NOTES), { prev: approved, approved: [approved] })).resolves.toBe(
      undefined
    );
  });

  it('leaves a manifest the parser refuses to the manifest validator', async () => {
    const m = {
      blockId: 'annotator',
      storage: {
        collections: { notes: NOTES },
        imports: [{ ...READ_IMPORT, access: 'readwrite' }],
      },
    };
    await expect(run(m)).resolves.toBeUndefined();
    expect(loadSources).not.toHaveBeenCalled();
  });
});

describe('storageExtendsErrorsOf (what the submit routes return)', () => {
  it('reads a StorageExtendsRefusal, and the list a manifest refusal carries', async () => {
    h.extensionsEnabled = false;
    const err = await refusal(run(extender(NOTES)));
    expect(storageExtendsErrorsOf(err)).toEqual([
      { collection: 'notes', reason: 'extends_not_available' },
    ]);
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    expect(
      storageExtendsErrorsOf(
        new ManifestValidationRefusal(['x'], [{ collection: 'a', reason: 'extends_limit' }])
      )
    ).toEqual([{ collection: 'a', reason: 'extends_limit' }]);
  });

  it('is null for any other error, and for a manifest refusal with no extends problem', async () => {
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    expect(storageExtendsErrorsOf(new ManifestValidationRefusal(['x']))).toBeNull();
    expect(storageExtendsErrorsOf(new Error('boom'))).toBeNull();
    expect(storageExtendsErrorsOf(null)).toBeNull();
  });
});

describe('isInStorageExtensionsCohort', () => {
  beforeEach(() => {
    h.getSessionUserById.mockImplementation(async (id: number) => ({
      id,
      username: `u${id}`,
      isModerator: false,
    }));
  });

  it('evaluates app-blocks-storage-extensions per author', async () => {
    h.isFlipt.mockResolvedValue(true);
    await expect(isInStorageExtensionsCohort(AUTHOR, h.getSessionUserById)).resolves.toBe(true);
    expect(h.isFlipt).toHaveBeenCalledWith(
      'app-blocks-storage-extensions',
      String(AUTHOR),
      expect.objectContaining({ userId: String(AUTHOR) })
    );
  });

  it.each<[string, () => void, number | null]>([
    ['the flag answers false', () => h.isFlipt.mockResolvedValue(false), AUTHOR],
    ['Flipt throws', () => h.isFlipt.mockRejectedValue(new Error('down')), AUTHOR],
    ['the user does not resolve', () => h.getSessionUserById.mockResolvedValue(null), AUTHOR],
    ['there is no actor', () => h.isFlipt.mockResolvedValue(true), null],
  ])('fails closed when %s', async (_label, arrange, userId) => {
    arrange();
    await expect(isInStorageExtensionsCohort(userId, h.getSessionUserById)).resolves.toBe(false);
  });
});
