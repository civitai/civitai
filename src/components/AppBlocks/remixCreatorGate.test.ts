import { describe, expect, it } from 'vitest';
import {
  buildRemixSubmitConsentCopy,
  parseRemixListing,
  remixCreatorRefusal,
  validateRemixDraft,
} from '~/components/AppBlocks/remixCreatorGate';
import { DEFAULT_ENGINE } from '~/shared/constants/remix-apps.constants';
import type { RemixDeclarativeSpec } from '~/shared/remix-apps/row.schema';
import { SEED_REMIX_APPS } from '~/shared/remix-apps/seed';
import { remixSpecToSource } from '~/shared/remix-apps/spec-source';

const SPEC: RemixDeclarativeSpec = {
  icon: 'pencil',
  engine: DEFAULT_ENGINE,
  asks: [
    { id: 'note', kind: 'text', prompt: 'Anything to add?', maxLength: 100, optional: true },
    {
      id: 'mood',
      kind: 'choice',
      prompt: 'Which mood?',
      options: [
        { value: 'calm', label: 'Calm', fragments: { tone: 'soft light' } },
        { value: 'bold', label: 'Bold', fragments: { tone: 'hard light' } },
      ],
    },
  ],
  steps: [
    {
      kind: 'image',
      prompt: 'Redraw it in {{tone}}. {{note}}',
      aspectRatio: 'source',
      quantity: 1,
      input: 'source',
    },
    { kind: 'upscale', scale: 2 },
  ],
};

describe('validateRemixDraft', () => {
  it('returns the module a submit sends, and a clean dry run, for a valid spec', async () => {
    const result = await validateRemixDraft(SPEC);
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    expect(result.source).toBe(remixSpecToSource(SPEC));
    expect(result.issues).toEqual([]);
    // Both moods are dry-run: the graph branches on the choice.
    const ask = (node: typeof result.graph): typeof result.graph =>
      node.type === 'ask' && node.spec.kind === 'text' ? ask(node.branches[0].next) : node;
    const choice = ask(result.graph);
    expect(choice.type === 'ask' && choice.branches.map((b) => b.answer)).toEqual(['calm', 'bold']);
  });

  it('accepts every declarative seed app', async () => {
    for (const { spec } of SEED_REMIX_APPS)
      if ('steps' in spec) expect((await validateRemixDraft(spec)).ok).toBe(true);
  });

  it('refuses a key the schema does not know', async () => {
    const result = await validateRemixDraft({ ...SPEC, author: { userId: 1 } });
    expect(result.ok).toBe(false);
  });

  it('refuses a step prompt naming no ask, at that step', async () => {
    const result = await validateRemixDraft({
      ...SPEC,
      steps: [{ ...SPEC.steps[0], prompt: 'Redraw it in {{missing}}' }],
    });
    expect(!result.ok && result.problems.map((p) => p.path)).toEqual([['steps', 0, 'prompt']]);
  });

  it('accepts an image ask a step references, with a clean dry run', async () => {
    const result = await validateRemixDraft({
      ...SPEC,
      asks: [{ id: 'ref', kind: 'image', prompt: 'A reference?' }],
      steps: [{ ...SPEC.steps[0], prompt: 'Redraw it', references: ['ref'] }],
    });
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    expect(result.source).toContain('kind: "image"');
    expect(result.issues).toEqual([]);
  });

  it('refuses a reference to an ask that is not an image ask, at that reference', async () => {
    const result = await validateRemixDraft({
      ...SPEC,
      steps: [{ ...SPEC.steps[0], references: ['note'] }],
    });
    expect(!result.ok && result.problems.map((p) => p.path)).toEqual([
      ['steps', 0, 'references', 0],
    ]);
  });
});

describe('remixCreatorRefusal', () => {
  const base = { appId: 'app_creator', flagOn: true, ready: true, signedIn: true };

  it('lets the creator through with the flag on', () => {
    expect(remixCreatorRefusal({ ...base, creatorAppId: 'app_creator' })).toBeNull();
  });

  it('refuses any other app, even with the flag on', () => {
    expect(remixCreatorRefusal({ ...base, appId: 'app_other', creatorAppId: 'app_creator' })).toBe(
      'not the remix app creator'
    );
  });

  it('refuses the creator before its block is ready, and a signed-out viewer', () => {
    expect(remixCreatorRefusal({ ...base, ready: false, creatorAppId: 'app_creator' })).toBe(
      'block is not ready'
    );
    expect(remixCreatorRefusal({ ...base, signedIn: false, creatorAppId: 'app_creator' })).toBe(
      'sign in to build remix apps'
    );
  });

  it('refuses the creator with the flag off', () => {
    expect(remixCreatorRefusal({ ...base, flagOn: false, creatorAppId: 'app_creator' })).toBe(
      'remix app creator is off'
    );
  });

  it('lets only the approved creator app through, never an ephemeral dev copy of its slug', () => {
    expect(remixCreatorRefusal({ ...base, appId: 'appblk-creator-remix-apps' })).toBeNull();
    expect(remixCreatorRefusal({ ...base, appId: 'ephemeral-creator-remix-apps' })).toBe(
      'not the remix app creator'
    );
    expect(remixCreatorRefusal({ ...base, appId: '' })).toBe('not the remix app creator');
  });

  it('refuses the old remix- id, which submit reserves for system remix apps', () => {
    expect(remixCreatorRefusal({ ...base, appId: 'appblk-remix-app-creator' })).toBe(
      'not the remix app creator'
    );
  });
});

describe('buildRemixSubmitConsentCopy', () => {
  const listing = parseRemixListing({ name: 'moody', title: 'Moody', icon: 'pencil' });
  if (!listing) throw new Error('listing fixture is invalid');

  it('shows every ask prompt, option label and step prompt from the spec', () => {
    const copy = buildRemixSubmitConsentCopy({
      appName: 'Remix App Creator',
      viewerId: 5,
      listing,
      spec: SPEC,
      existingSlugs: [],
    });
    expect(copy.slug).toBe('u5-moody');
    expect(copy.asks).toEqual([
      { prompt: 'Anything to add?', wrap: null, options: [] },
      {
        prompt: 'Which mood?',
        wrap: null,
        options: [
          { label: 'Calm', fragments: [{ key: 'tone', text: 'soft light' }] },
          { label: 'Bold', fragments: [{ key: 'tone', text: 'hard light' }] },
        ],
      },
    ]);
    expect(copy.listing.icon).toBe('pencil');
    expect(copy.stepPrompts).toEqual(['Redraw it in {{tone}}. {{note}}']);
    expect(copy.replaces).toBeNull();
  });

  it('warns when it replaces the viewer’s own app at that slug', () => {
    const copy = buildRemixSubmitConsentCopy({
      appName: 'Remix App Creator',
      viewerId: 5,
      listing,
      spec: SPEC,
      existingSlugs: ['u5-moody'],
    });
    expect(copy.replaces).toMatch(/replaces your app u5-moody/);
  });

  it('refuses a listing name that is not a slug', () => {
    expect(parseRemixListing({ name: 'Not A Slug', title: 'x', icon: 'pencil' })).toBeNull();
  });
});
