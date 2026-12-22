// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appFileUrl, compileForSsr, type SsrComponent } from '../../../../test/svelte-ssr';

/**
 * Which outputs of a request get the moderator's actions panel, server-rendered. A moderator corrects
 * the rating of any output, so served outputs get it too, but only where the blob's record offers
 * its original. The panel, lightbox and zoom are stubbed; the panel stub records what it was given.
 */
const IMPORTS: [RegExp, string][] = [
  [
    /from '@civitai\/shared\/orchestrator-blocked-reason';/,
    `from '${appFileUrl('../../packages/civitai-shared/src/orchestrator-blocked-reason.ts')}';`,
  ],
  [
    /from '@civitai\/shared\/orchestrator-nsfw-level';/,
    `from '${appFileUrl('../../packages/civitai-shared/src/orchestrator-nsfw-level.ts')}';`,
  ],
  [/import Lightbox from '[^']+';/, "import Lightbox from './Stub.js';"],
  [/import ZoomPan from '[^']+';/, "import ZoomPan from './Stub.js';"],
  [/from '\$lib\/generation-original';/, `from '${appFileUrl('src/lib/generation-original.ts')}';`],
  [/import type \{ LightboxItem \} from '[^']+';/, ''],
  [/import type \{ BlobView \} from '[^']+';/, ''],
  [/import type \{ OutputHistoryEntry \} from '[^']+';/, ''],
  [/from '\$lib\/format';/, `from '${appFileUrl('src/lib/format.ts')}';`],
  [/import type \{[^}]*\} from '\$lib\/server\/user-workflows\.service';/, ''],
  [/from '\$lib\/unserved-output';/, `from '${appFileUrl('src/lib/unserved-output.ts')}';`],
  [/import OutputActions from '[^']+';/, "import OutputActions from './OutputActions.js';"],
];

let outputs: SsrComponent;
beforeAll(async () => {
  outputs = await compileForSsr({
    file: 'src/routes/generation/[workflowId]/RequestOutputs.svelte',
    imports: IMPORTS,
    stubs: {
      Stub: `<script>let { children } = $props();</script>{@render children?.()}`,
      OutputActions: `<script>let { blobId, withheld } = $props();</script><div data-actions={blobId} data-withheld={String(withheld)}></div>`,
    },
  });
});
afterAll(() => outputs.dispose());

const view = (status: string) => ({
  status,
  contentType: 'image/png',
  nsfwLevel: 'PG13',
  nsfwCeiling: null,
  blockedReason: null as string | null,
  review: null as string | null,
  ratedBy: null,
});
const media = (id: string) => ({
  id,
  url: `https://blobs/${id}`,
  type: 'image',
  width: null,
  height: null,
  nsfwLevel: 'pg13',
});

function show(
  originals: Record<string, unknown>,
  entries: Record<string, unknown> = {},
  unavailable = false
) {
  document.body.innerHTML = outputs.render({
    history: { entries, unavailable },
    workflowId: '990004821-20261206183012345-k2xq',
    media: [media('served.png'), media('served-unread.png')],
    withheld: [{ id: 'withheld.png', reason: 'MatureContent', nsfwLevel: 'x', unserved: null }],
    originals,
  });
  return [...document.querySelectorAll('[data-actions]')].map(
    (e) => `${e.getAttribute('data-actions')}:${e.getAttribute('data-withheld')}`
  );
}

describe("a request's outputs", () => {
  it("shows a dispute's output numbers on its tiles, and none elsewhere", () => {
    document.body.innerHTML = outputs.render({
      history: { entries: {}, unavailable: false },
      workflowId: '990004821-20261206183012345-k2xq',
      media: [media('served.png')],
      withheld: [{ id: 'withheld.png', reason: 'MatureContent', nsfwLevel: 'x', unserved: null }],
      originals: { 'withheld.png': view('withheld'), 'served.png': view('original') },
      numbers: { 'withheld.png': 1 },
    });
    expect(
      [...document.querySelectorAll('[data-output-number]')].map((e) => e.textContent)
    ).toEqual(['Output #1']);
  });

  it('give a served output the actions panel, as a withheld one has, saying which it is', () => {
    expect(
      show({
        'served.png': view('original'),
        'served-unread.png': view('original'),
        'withheld.png': view('original'),
      })
    ).toEqual(['withheld.png:true', 'served.png:false', 'served-unread.png:false']);
  });

  it('give no panel where the blob offers no original: withheld by the route, gone or unread', () => {
    expect(
      show({
        'served.png': view('withheld'),
        'served-unread.png': view('unreadable'),
        'withheld.png': view('gone'),
      })
    ).toEqual([]);
  });

  it("say on a served output what its blob's own record says: blocked, or reviewed", () => {
    show({
      'served.png': { ...view('withheld'), blockedReason: 'Child Sexual - Anime', review: 'csam' },
    });
    const served = document.querySelector('[data-shown]');
    expect(served?.querySelector('[data-blob-blocked]')?.textContent).toMatch(/Blob blocked/);
    expect(served?.querySelector('[data-blob-review]')?.textContent).toMatch(/csam/);
  });

  it("list an output's history under its panel, newest first, as who changed what to what", () => {
    show(
      { 'served.png': view('original') },
      {
        'served.png': [
          { key: '2', moderator: 'mod-b', from: 'x', to: 'pg13', at: new Date().toISOString() },
          { key: 'rated:served.png', moderator: 'mod-a', from: null, to: 'x', at: null },
        ],
      }
    );
    const lines = [...document.querySelectorAll('[data-shown] [data-output-history] li')].map(
      (li) => li.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(lines).toEqual(['mod-b changed X → PG-13, now', 'mod-a rated X']);
  });

  it('say when the history could not be read, rather than showing none', () => {
    show({ 'served.png': view('original') }, {}, true);
    expect(document.querySelector('[data-history-unavailable]')).not.toBeNull();
    show({ 'served.png': view('original') });
    expect(document.querySelector('[data-history-unavailable]')).toBeNull();
  });
});
